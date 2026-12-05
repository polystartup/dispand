import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { questions, roots, runs, stepRuns } from "../db/schema.ts";
import { type Numbered, type ScriptedRunner, startedJob, waitFor } from "../runners/test-support-runner.ts";
import type { CliHarness, HarnessAdapter } from "./harness.ts";

// A session's start, chat messages and answers reach a runner numbered, over a real WebSocket, and are
// delivered once the runner says it took them (protocol 43).

test("an answer reaches its session's runner over the socket, and is marked delivered", async () => {
  const s = await startedJob();
  const id = await s.allow();
  await waitFor(() =>
    expect(s.machine.took.filter((m) => m.type === "session.answer")).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, questionId: "q-1", answer: { kind: "permission", decision: "allow" } }),
    ]),
  );
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
});

test("an answer cut on the wire is not delivered, goes again under its number after the reconnect, and is taken once", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer", at: "before" };
  const id = await s.allow();
  // Written into a connection that died before the runner read it: not delivered (on the code before
  // protocol 43, it was marked delivered here, and never sent again).
  await s.runner().closed;
  expect((await s.question(id)).deliveredAt).toBeNull();
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  const answers = s.machine.took.filter((m) => m.type === "session.answer");
  expect(answers).toEqual([expect.objectContaining({ n: 2, questionId: "q-1", answer: { kind: "permission", decision: "allow" } })]);
});

test("an answer taken whose receipt was cut is delivered by the next hello, and not sent again", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer", at: "receipt" };
  const id = await s.allow();
  await s.runner().closed;
  expect((await s.question(id)).deliveredAt).toBeNull();
  await s.reconnect([{ id: s.sessionId, received: 2 }]);
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // Something more the session asks goes as 3: nothing went again in between.
  await s.allow();
  await waitFor(() => expect(s.machine.took.map((m) => m.n)).toEqual([1, 2, 3]));
});

test("a lost session resumes from its CLI session under the next number, carrying the answer it had received", async () => {
  const s = await startedJob();
  const id = await s.allow();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // The runner restarted: it holds nothing.
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.answer", "session.start"]));
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.n).toBe(3);
  expect(resumed.start).toMatchObject({ resumeCliSessionId: "cli-1" });
  // No event proves the CLI's transcript holds it: it rides the resume's prompt again.
  expect(resumed.start.prompt).toContain("The owner allowed Bash");
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  expect(await s.row()).toMatchObject({ startInput: 3, inputsReceived: 3, carryFrom: null });
});

test("a resume's start cut before the runner reads it goes again under its number, as it was", async () => {
  const s = await startedJob();
  const id = await s.allow();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // The resume's start is cut on the wire; the session has a CLI session id and events of the one it replaces.
  const runner = await s.reconnect([], (r) => (r.cut = { type: "session.start", at: "before" }));
  await runner.closed;
  const cutAt = await s.row();
  expect(cutAt).toMatchObject({ startInput: 3, startDeliveredAt: null });
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.answer", "session.start"]));
  const again = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(again.n).toBe(3);
  expect(again.start).toMatchObject({ resumeCliSessionId: "cli-1" });
  expect(again.start.prompt).toContain("The owner allowed Bash");
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
});

test("a session from before protocol 43, with an answered Approval, resumes from its CLI session carrying the answer once its runner restarts", async () => {
  const s = await startedJob();
  const id = await s.allow();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  // Its rows as protocol 42 left them: delivered at the socket write, no number anywhere.
  await s.context.db.update(stepRuns).set({ inputsNumbered: 0, inputsReceived: 0, startInput: null }).where(eq(stepRuns.sessionId, s.sessionId));
  await s.context.db.update(questions).set({ input: null }).where(eq(questions.id, id));
  // The migration that brings numbers in.
  const drizzle = join(import.meta.dirname, "../../drizzle");
  const migration = readFileSync(
    join(
      drizzle,
      readdirSync(drizzle).find((f) => f.endsWith("_input_numbers.sql"))!,
    ),
    "utf8",
  );
  for (const statement of migration.split("--> statement-breakpoint").filter((part) => /^\s*(--[^\n]*\n\s*)*UPDATE/i.test(part)))
    await s.context.db.execute(sql.raw(statement));
  expect(await s.row()).toMatchObject({ startInput: 1, inputsReceived: 1 });
  expect(await s.question(id)).toMatchObject({ carriedIn: 1 });
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.at(-1)?.type === "session.start" && s.machine.took.length).toBe(3));
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.start).toMatchObject({ resumeCliSessionId: "cli-1" });
  expect(resumed.start.prompt).toContain("The owner allowed Bash");
});

test("a gap made on purpose closes the connection, and everything is taken once after the catch-up", async () => {
  const s = await startedJob();
  // The runner forgets it took the start's number: the answer comes past what it holds.
  const runner = await s.reconnect([{ id: s.sessionId, received: 1 }]);
  // After its hello (the hub holds that it took 1; its catch-up has nothing to send): it no longer does.
  runner.inputs.end(s.sessionId);
  runner.inputs.take(s.sessionId, 0, true);
  const id = await s.allow();
  await runner.closed;
  expect((await s.question(id)).deliveredAt).toBeNull();
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  expect(s.machine.took.filter((m) => m.type === "session.answer").map((m) => m.n)).toEqual([2]);
});

test("a session still starting across a reconnect is listed, and isn't resumed", async () => {
  const s = await startedJob();
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  // Listed: nothing goes again, nothing resumes.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(s.machine.took.map((m) => m.type)).toEqual(["session.start"]);
  const [row] = await s.context.db
    .select({ n: stepRuns.startInput })
    .from(stepRuns)
    .where(and(eq(stepRuns.sessionId, s.sessionId)));
  expect(row).toEqual({ n: 1 });
});

test("a consult's answer cut on the wire, then taken back before the reconnect, goes under its number as the refusal, never as the answer", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer", at: "before" };
  const id = await s.consulted();
  await s.runner().closed;
  expect(s.machine.seen.filter((m) => m.type === "session.answer")).toEqual([
    expect.objectContaining({ n: 2, answer: expect.objectContaining({ outcome: "answered" }) }),
  ]);
  await s.revoke();
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  const taken = s.machine.took.filter((m) => m.type === "session.answer");
  expect(taken).toEqual([expect.objectContaining({ n: 2, answer: { kind: "consult", outcome: "failed", text: expect.any(String) } })]);
  expect(JSON.stringify(taken)).not.toContain("Yes, go ahead.");
});

test("an answer written, then refused by a revocation while its receipt is on its way, is neither rewritten nor sent again on that connection", async () => {
  const s = await startedJob();
  s.runner().holding = true;
  const id = await s.consulted();
  await waitFor(() => expect(s.machine.took.map((m) => m.n)).toEqual([1, 2]));
  await s.revoke();
  // Asked for again on the same connection: on its way, nothing is checked, rewritten or written.
  await s.context.engine.deliver(s.stepId);
  expect((await s.question(id)).answer).toMatchObject({ outcome: "answered" });
  s.runner().release();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  expect(s.machine.seen.filter((m) => m.type === "session.answer")).toHaveLength(1);
  expect((await s.question(id)).answer).toMatchObject({ outcome: "answered" });
});

test("a numbered answer whose root pauses before the reconnect waits, with the next one, until the root goes on, then goes on the same connection", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer", at: "before" };
  const first = await s.allow();
  await s.runner().closed;
  const [run] = await s.context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, s.runId));
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  const second = await s.allow();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(s.machine.took.map((m) => m.n)).toEqual([1]);
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  await (s.context.engine as unknown as { goOn(rootId: string): Promise<void> }).goOn(run!.rootId!);
  await waitFor(async () => expect((await s.question(second)).deliveredAt).not.toBeNull());
  expect((await s.question(first)).deliveredAt).not.toBeNull();
  expect(s.machine.took.map((m) => [m.type, m.n])).toEqual([
    ["session.start", 1],
    ["session.answer", 2],
    ["session.answer", 3],
  ]);
});

test("a lost session's numbers it never received are retired: none is ever sent again", async () => {
  const s = await startedJob();
  s.runner().cut = { type: "session.answer", at: "before" };
  await s.allow();
  await s.runner().closed;
  // The runner restarted too: the session is lost, with its answer never received.
  await s.reconnect([]);
  await waitFor(() =>
    expect(s.machine.took.map((m) => [m.type, m.n])).toEqual([
      ["session.start", 1],
      ["session.start", 3],
    ]),
  );
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.start.prompt).toContain("The owner allowed Bash");
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  await s.reconnect([{ id: s.sessionId, received: 3 }]);
  await s.allow();
  await waitFor(() => expect(s.machine.took.map((m) => m.n)).toEqual([1, 3, 4]));
  // 2 went once, before the loss, and never after.
  expect(s.machine.seen.filter((m) => m.n === 2)).toHaveLength(1);
});

test("a Codex input admitted, written and cut on the wire goes again once, and the next one waits behind it", async () => {
  const s = await startedJob({ kind: "codex", chat: true });
  let turn = 0;
  // A CLI: each input it takes runs one turn.
  const turns = (runner: ScriptedRunner) => {
    runner.onTaken = () => {
      const turnId = `t${++turn}`;
      runner.emit(s.sessionId, { type: "turn-start", turnId, interruptible: true });
      runner.emit(s.sessionId, { type: "turn-end", turnId });
    };
  };
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t0", interruptible: true });
  s.runner().emit(s.sessionId, { type: "turn-end", turnId: "t0" });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("idle"));
  s.runner().cut = { type: "session.send", at: "before" };
  await s.context.engine.sendChat(s.runId, "First");
  await s.runner().closed;
  await s.context.engine.sendChat(s.runId, "Second");
  await s.reconnect([{ id: s.sessionId, received: 1 }], turns);
  await waitFor(() => expect(s.machine.took.map((m) => (m.type === "session.send" ? m.text : m.type))).toEqual(["session.start", "First", "Second"]));
  expect(s.machine.took.map((m) => m.n)).toEqual([1, 2, 3]);
});

test("a Codex steer numbered but never written goes again as that steer while its turn runs", async () => {
  const s = await startedJob({ kind: "codex", chat: true });
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("running"));
  const { queuedId } = await s.context.engine.sendChat(s.runId, "Also this");
  // Its write fails once it has its number (no other frame's).
  const hub = s.context.hub as unknown as { write: (ws: unknown, msg: { type: string }) => Promise<void> };
  const write = hub.write.bind(hub);
  let failed = false;
  vi.spyOn(hub, "write").mockImplementation((ws, msg) => {
    if (failed || msg.type !== "session.send") return write(ws, msg);
    failed = true;
    return Promise.reject(new Error("closed"));
  });
  await s.context.engine.steerQueued(s.runId, queuedId!);
  await s.context.engine.idle();
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(() => expect(s.machine.took.map((m) => m.n)).toEqual([1, 2]));
  expect(s.machine.took[1]).toMatchObject({ type: "session.send", text: "Also this", steer: { turnId: "t1", requestId: queuedId } });
});

test("a start received since its retry was decided goes no further, under no new number", async () => {
  const s = await startedJob();
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  const step = await s.row();
  const { cli } = (s.context.engine as unknown as { adapter: { cli: HarnessAdapter<CliHarness> } }).adapter;
  expect(await cli.start(step.harness as CliHarness, step.start!)).toBe(false);
  await s.context.engine.idle();
  expect((await s.row()).startInput).toBe(1);
  expect(s.machine.took.map((m) => [m.type, m.n])).toEqual([["session.start", 1]]);
});

test("a Codex steer cut on the wire goes again as that steer while its turn runs, and the answer its turn waits for follows it", async () => {
  const s = await startedJob({ kind: "codex", chat: true });
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("running"));
  const { queuedId } = await s.context.engine.sendChat(s.runId, "Also this");
  s.runner().cut = { type: "session.send", at: "before" };
  await s.context.engine.steerQueued(s.runId, queuedId!);
  await s.runner().closed;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(() => expect(s.machine.took.map((m) => m.n)).toEqual([1, 2]));
  expect(s.machine.took[1]).toMatchObject({ type: "session.send", text: "Also this", steer: { turnId: "t1", requestId: queuedId } });
  // The turn asks for an approval: its answer goes next, under the next number.
  const id = await s.allow();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  expect(s.machine.took.map((m) => [m.type, m.n])).toEqual([
    ["session.start", 1],
    ["session.send", 2],
    ["session.answer", 3],
  ]);
});
