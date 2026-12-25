import { type HarnessEvent, TEXT } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { messages } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { type Numbered, type ScriptedRunner, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { withRecap } from "./answers.ts";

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

/** A fresh Codex session of an answered chat, its runner away while "First" and "Second" were sent: its start carries both. */
async function twoOwed(personal = false) {
  const c = await answeredChat("codex", personal);
  await c.switched();
  c.runner().ws.terminate();
  await waitFor(() => expect(c.context.hub.isOnline(c.runnerId)).toBe(false));
  await c.context.engine.sendChat(c.runId, "First");
  await c.context.engine.sendChat(c.runId, "Second");
  await c.reconnect([]);
  await waitFor(() => expect(c.starts()).toHaveLength(2));
  const { start } = c.starts()[1]!;
  await waitFor(async () => expect((await c.message("Second")).deliveredAt).not.toBeNull());
  return { ...c, start };
}
/** What a start asks to answer now: its prompt past the conversation told again. */
const asked = (prompt: string) => prompt.slice(prompt.lastIndexOf(GOES_ON));

test.each([
  ["", false],
  [" on a personal subscription", true],
])("a fresh Codex session's start%s carries every message owed, in one turn: the next message is its next turn", async (_, personal) => {
  const c = await twoOwed(personal);
  expect(asked(c.start.prompt)).toBe(`${GOES_ON}\n\nThe owner wrote: First\n\nThe owner wrote: Second`);
  // Both received with the start; the first stands for its turn as Codex's admitted input.
  expect(await c.message("First")).toMatchObject({ carriedIn: 1, deliveredAt: expect.any(Date) });
  expect(await c.row()).toMatchObject({ codexInputId: (await c.message("First")).id });
  await c.turn(c.start.sessionId, "t1", "Both answered.");
  expect(c.sends(c.start.sessionId)).toEqual([]);
  await c.context.engine.sendChat(c.runId, "Third");
  // A personal worker's turn ends with its grant: the next message is the next worker's start.
  if (personal) await waitFor(() => expect(asked(c.starts().at(-1)!.start.prompt)).toBe(`${GOES_ON}\n\nThe owner wrote: Third`));
  else await waitFor(() => expect(c.sends(c.start.sessionId)).toEqual(["Third"]));
});

test("a start of several messages stopped mid-turn goes on with the next message alone: none is lost or asked again", async () => {
  const c = await twoOwed();
  const runner = c.runner();
  runner.emit(c.start.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await waitFor(async () => expect(await c.row()).toMatchObject({ turnId: "t1" }));
  // The runner's CLI stops its turn as asked.
  runner.ws.on("message", (data) => {
    const msg = JSON.parse((data as Buffer).toString()) as { type: string; requestId?: string; turnId?: string };
    if (msg.type !== "session.interrupt" || !msg.requestId) return;
    runner.emit(c.start.sessionId, { type: "interrupt-result", turnId: "t1", requestId: msg.requestId, outcome: "requested" });
    runner.emit(c.start.sessionId, { type: "turn-end", turnId: "t1" });
  });
  expect(await c.context.engine.interruptChat(c.runId, "t1")).toEqual({ outcome: "requested" });
  await waitFor(async () => expect(await c.row()).toMatchObject({ turnStatus: "idle", codexInputId: null }));
  await c.context.engine.sendChat(c.runId, "Third");
  await waitFor(() => expect(c.sends(c.start.sessionId)).toEqual(["Third"]));
  expect(c.starts()).toHaveLength(2);
});

test("a start of several messages whose runner is lost mid-turn carries them all again; once answered, none of them", async () => {
  const c = await twoOwed();
  c.runner().emit(c.start.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await waitFor(async () => expect(await c.row()).toMatchObject({ turnId: "t1" }));
  // Back without the session: its turn in flight is lost with both messages.
  await c.reconnect([]);
  await waitFor(() => expect(c.starts()).toHaveLength(3));
  const again = c.starts()[2]!.start;
  expect(asked(again.prompt)).toBe(`${GOES_ON}\n\nThe owner wrote: First\n\nThe owner wrote: Second`);
  await c.turn(again.sessionId, "t2", "Both answered.");
  // Lost once its turn is over: nothing of it goes again.
  await c.reconnect([], (runner) => (runner.replyNotRunning = true));
  await c.context.engine.sendChat(c.runId, "Third");
  await waitFor(() => expect(c.starts().length + c.sends(again.sessionId).length).toBeGreaterThan(3));
  const last = c.starts().length > 3 ? asked(c.starts().at(-1)!.start.prompt) : c.sends(again.sessionId).join("\n");
  expect(last).toContain("Third");
  expect(last).not.toContain("First");
  expect(last).not.toContain("Second");
});

test.each(["claude-code", "codex"] as const)(
  "a lost %s session's resume carries the messages owed up to a slash command, which goes as its own input after it",
  async (kind) => {
    const c = await answeredChat(kind);
    c.runner().ws.terminate();
    await waitFor(() => expect(c.context.hub.isOnline(c.runnerId)).toBe(false));
    await c.context.engine.sendChat(c.runId, "Plain");
    await c.context.engine.sendChat(c.runId, "/office:tidy these rows");
    await c.reconnect([]);
    await waitFor(() => expect(c.starts()).toHaveLength(2));
    const { start } = c.starts()[1]!;
    expect(start.resumeCliSessionId).toBe("cli-1");
    expect(start.prompt).toContain("Plain");
    expect(start.prompt).not.toContain("/office:tidy");
    if (kind === "codex") await c.turn(start.sessionId, "t1", "Done.");
    await waitFor(() => expect(c.sends(start.sessionId)).toEqual(["/office:tidy these rows"]));
  },
);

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

test.each(["claude-code", "codex"] as const)(
  "a slash command asked of a fresh %s session stays an input of its own: the conversation before it asks for nothing",
  async (kind) => {
    const c = await answeredChat(kind);
    await c.switched();
    const runner = c.runner();
    runner.cut = { type: "session.start", at: "before" };
    await c.context.engine.sendChat(c.runId, "/office:tidy these rows");
    await runner.closed;
    await c.reconnect([{ id: c.sessionId, received: 1 }]);
    await waitFor(() => expect(c.starts()).toHaveLength(2));
    // Cut and sent again alike.
    for (const { start } of c.machine.seen.filter((f): f is Start => f.type === "session.start").slice(1)) {
      expect(start.prompt).toContain("You answered: The first answer.");
      expect(start.prompt.endsWith("reply with only “Ready.”")).toBe(true);
      expect(start.prompt).not.toContain("/office:tidy");
    }
    const { sessionId } = c.starts()[1]!.start;
    if (kind === "codex") await c.turn(sessionId, "t1", "Ready.");
    await waitFor(() => expect(c.sends(sessionId)).toEqual(["/office:tidy these rows"]));
  },
);

test("a recap's start carries the messages owed up to a slash command, which runs as itself after them", () => {
  const owed = ["Hello", "And this", "/office:tidy these rows", "Then summarize"].map((text, i) => ({ id: `m${i}`, text })) as Parameters<typeof withRecap>[0];
  expect(withRecap(owed)).toEqual(owed.slice(0, 2));
  expect(withRecap(owed.slice(2))).toEqual([]);
});
