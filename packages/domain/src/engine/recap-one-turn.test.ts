import { type HarnessEvent, TEXT } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { messages } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis } from "../runners/test-support.ts";
import { type Numbered, type ScriptedRunner, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { earlierConversation, RESUME_PROMPT, resumePrompt } from "./answers.ts";

// A fresh session told the conversation again answers the person's message, in the same turn: sent alone, the
// conversation would get an answer of its own first. Over a real WebSocket, with each CLI's numbering rules.

const GOES_ON = "New since then, to answer now:";
type Start = Extract<Numbered, { type: "session.start" }>;
type Kind = "claude-code" | "codex";

/** An idle chat of one answered turn on a runner; `switched` gives its next message another harness of `kind` there. */
async function answeredChat(kind: Kind, personal = false) {
  const s = await startedJob({ kind, chat: true, personal });
  const { context, runId } = s;
  const message = async (text: string) =>
    (
      await context.db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.text, text)))
    )[0]!;
  const turn = async (sessionId: string, turnId: string, text: string) => {
    for (const event of [
      { type: "turn-start", turnId, interruptible: true },
      { type: "text", delta: text, newMessage: true },
      { type: "turn-end", turnId },
    ] satisfies HarnessEvent[])
      s.runner().emit(sessionId, event);
    await waitFor(async () => {
      expect(await message(text)).toBeDefined();
      expect(await s.row()).toMatchObject({ turnStatus: "idle" });
    });
  };
  await turn(s.sessionId, "t0", "The first answer.");
  const starts = () => s.machine.took.filter((m): m is Start => m.type === "session.start");
  const sends = (sessionId: string) => s.machine.took.flatMap((m) => (m.type === "session.send" && m.sessionId === sessionId ? [m.text] : []));
  const switched = async () => {
    const { id: harnessId } = await call(router.harnesses.create, { name: "Other", kind, runnerId: s.runnerId, permissionMode: "default" }, { context });
    await context.engine.setChatSelection(runId, { harnessId, model: null, effort: null }, context.ownerId);
  };
  return { ...s, turn, starts, sends, switched, message };
}

test.each(["claude-code", "codex"] as const)("a fresh %s session is told the conversation and asked the message in one turn, its start", async (kind) => {
  const c = await answeredChat(kind);
  await c.switched();
  await c.context.engine.sendChat(c.runId, "And now?");
  await waitFor(() => expect(c.starts()).toHaveLength(2));
  const { n, start } = c.starts()[1]!;
  expect(n).toBe(1);
  expect(start).not.toHaveProperty("resumeCliSessionId");
  expect(start.prompt).toContain("You answered: The first answer.");
  expect(start.prompt.endsWith(`${GOES_ON}\n\nThe owner wrote: And now?`)).toBe(true);
  // Received with the start that carries it: nothing follows.
  await waitFor(async () => expect((await c.message("And now?")).deliveredAt).not.toBeNull());
  expect(await c.message("And now?")).toMatchObject({ input: null, carriedIn: 1 });
  await c.turn(start.sessionId, "t1", "The second answer.");
  expect(c.sends(start.sessionId)).toEqual([]);
  // The chat goes on: the next message is one of its own.
  await c.context.engine.sendChat(c.runId, "Thanks");
  await waitFor(() => expect(c.sends(start.sessionId)).toEqual(["Thanks"]));
});

test.each(["claude-code", "codex"] as const)(
  "a fresh %s session's start cut on the wire goes again under its number, with the message it carried",
  async (kind) => {
    const c = await answeredChat(kind);
    await c.switched();
    const runner: ScriptedRunner = c.runner();
    runner.cut = { type: "session.start", at: "before" };
    await c.context.engine.sendChat(c.runId, "And now?");
    await runner.closed;
    expect((await c.message("And now?")).deliveredAt).toBeNull();
    // Written while the runner is away: it isn't in the start that goes again, and follows it.
    await c.context.engine.sendChat(c.runId, "One more");
    await c.reconnect([{ id: c.sessionId, received: 1 }]);
    await waitFor(() => expect(c.starts()).toHaveLength(2));
    const frames = c.machine.seen.filter((f): f is Start => f.type === "session.start").slice(1);
    expect(frames.map((f) => f.n)).toEqual([1, 1]);
    expect(frames[1]!.start.prompt.endsWith("The owner wrote: And now?")).toBe(true);
    expect(frames[1]!.start.prompt).toContain(GOES_ON);
    const { sessionId } = frames[1]!.start;
    // Codex takes one input a turn: the next waits for this one's end.
    if (kind === "codex") {
      expect(c.sends(sessionId)).toEqual([]);
      await c.turn(sessionId, "t1", "The second answer.");
    }
    await waitFor(() => expect(c.sends(sessionId)).toEqual(["One more"]));
  },
);

test.each(["claude-code", "codex"] as const)(
  "a fresh %s session whose runner is away gets its message with its start once the runner is back",
  async (kind) => {
    const c = await answeredChat(kind);
    await c.switched();
    c.runner().ws.terminate();
    await waitFor(() => expect(c.context.hub.isOnline(c.runnerId)).toBe(false));
    await c.context.engine.sendChat(c.runId, "And now?");
    await c.reconnect([]);
    await waitFor(() => expect(c.starts()).toHaveLength(2));
    const { start } = c.starts()[1]!;
    expect(start.prompt.endsWith(`${GOES_ON}\n\nThe owner wrote: And now?`)).toBe(true);
    await c.turn(start.sessionId, "t1", "The second answer.");
    expect(c.sends(start.sessionId)).toEqual([]);
  },
);

test("a fresh Codex session's start carries the oldest message owed only: the next one is its next turn", async () => {
  const c = await answeredChat("codex");
  await c.switched();
  c.runner().ws.terminate();
  await waitFor(() => expect(c.context.hub.isOnline(c.runnerId)).toBe(false));
  await c.context.engine.sendChat(c.runId, "First");
  await c.context.engine.sendChat(c.runId, "Second");
  await c.reconnect([]);
  await waitFor(() => expect(c.starts()).toHaveLength(2));
  const { start } = c.starts()[1]!;
  expect(start.prompt.endsWith("The owner wrote: First")).toBe(true);
  expect(await c.row()).toMatchObject({ codexInputId: (await c.message("First")).id });
  await c.turn(start.sessionId, "t1", "One.");
  await waitFor(() => expect(c.sends(start.sessionId)).toEqual(["Second"]));
});

test("a long conversation told again keeps room for the message it is asked", async () => {
  const c = await answeredChat("claude-code");
  // Past what one prompt holds, several times over.
  for (const i of [1, 2, 3, 4]) await c.turn(c.sessionId, `long${i}`, `${i}${"x".repeat(TEXT / 2 - 100)}`);
  await c.switched();
  const asked = `And now? ${"y".repeat(40_000)}`;
  await c.context.engine.sendChat(c.runId, asked);
  await waitFor(() => expect(c.starts()).toHaveLength(2));
  const { start } = c.starts()[1]!;
  expect(start.prompt.length).toBeLessThanOrEqual(TEXT);
  expect(start.prompt).toContain("You answered: 4xxx");
  expect(start.prompt.endsWith(`The owner wrote: ${asked}`)).toBe(true);
  await waitFor(async () => expect((await c.message(asked)).deliveredAt).not.toBeNull());
  expect(c.sends(start.sessionId)).toEqual([]);
});

test("a personal Codex worker told the conversation again records the message its start carries as the one it was started for", async () => {
  const c = await answeredChat("codex", true);
  await c.context.engine.stopRun(c.runId);
  await c.switched();
  await c.context.engine.sendChat(c.runId, "And now?", undefined, [], true);
  await waitFor(() => expect(c.starts()).toHaveLength(2));
  expect(c.starts()[1]!.start.prompt.endsWith("The owner wrote: And now?")).toBe(true);
  await waitFor(async () => expect(await c.row()).toMatchObject({ workerStartedFor: (await c.message("And now?")).id }));
});

test("a chat lost in the middle of a turn with nothing owed is told to go on, after the conversation", async () => {
  const c = await answeredChat("claude-code");
  const { runnerId: elsewhere } = await runnerWithClis(c.context, "Elsewhere");
  await c.context.engine.sendChat(c.runId, "Count them");
  await waitFor(() => expect(c.sends(c.sessionId)).toEqual(["Count them"]));
  c.runner().emit(c.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  c.runner().emit(c.sessionId, { type: "text", delta: "Counting." });
  await waitFor(async () => expect(await c.row()).toMatchObject({ turnStatus: "running" }));
  const step = await c.row();
  await call(
    router.harnesses.update,
    { id: step.harnessId!, name: "CLI", kind: "claude-code", permissionMode: "default", runnerId: elsewhere },
    { context: c.context },
  );
  await c.reconnect([]);
  // Opened again for the runner its harness names now, which isn't there to take it yet.
  await waitFor(async () => expect(await c.row()).toMatchObject({ runnerId: elsewhere, start: expect.anything() }));
  const { start } = await c.row();
  expect(start!.prompt).toContain("You answered: Counting.");
  expect(start!.prompt.endsWith(`\n\n${RESUME_PROMPT}`)).toBe(true);
  expect(start).not.toHaveProperty("recap");
});

test("a slash command asked of a session told the conversation again stays the first text it sees, the conversation after it", () => {
  const recap = earlierConversation([{ role: "user", text: "Hello" }], TEXT);
  const unsent = [
    { id: "m1", text: "/office:tidy these rows" },
    { id: "m2", text: "Then summarize" },
  ] as Parameters<typeof resumePrompt>[2];
  expect(resumePrompt({ recap }, [], unsent, [], true)).toMatchObject({
    prompt: `/office:tidy these rows\n\n${recap}`,
    messages: [unsent[0]],
    laterMessages: [unsent[1]],
  });
});
