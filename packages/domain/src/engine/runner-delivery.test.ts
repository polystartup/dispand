import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type HarnessEvent, SESSION_NOT_RUNNING, TEXT } from "@dispand/runner-protocol";
import { and, eq, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import {
  attachments,
  messages,
  personalGrants,
  questions,
  roots,
  runners,
  runs,
  skillPackages,
  stepRuns,
  subscriptionLimits,
  subscriptionPlanCaps,
} from "../db/schema.ts";
import { pendingQuestion } from "../runners/test-support.ts";
import { type Numbered, type ScriptedRunner, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { packageForRunner } from "../skills/runner-access.ts";
import { answerText, MAY_HAVE_GOT, MAY_HAVE_RUN, RESUME_PROMPT } from "./answers.ts";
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
  // The lost CLI may have run what it allowed: the resume says so, as Dispand, rather than ask as if nothing ran.
  expect(resumed.start.prompt).toContain(`The owner allowed Bash.\n\n${MAY_HAVE_RUN}`);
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

test("a start sent again under its number never carries a skill that became a community one since: its step fails instead", async () => {
  const s = await startedJob({ skill: true });
  const runner = await s.reconnect([], (r) => (r.cut = { type: "session.start", at: "before" }));
  await runner.closed;
  // Installed through the skill directory meanwhile (`plugins/community.ts`): the start numbered unsteered can't carry it.
  await s.context.db.update(skillPackages).set({ community: true }).where(eq(skillPackages.id, "skillpkg_1"));
  await s.reconnect([]);
  await waitFor(async () => expect(await s.row()).toMatchObject({ status: "failed" }));
  expect(s.machine.took.map((m) => m.type)).toEqual(["session.start"]);
});

test("a package that became a community one after its session's start went unsteered is refused to that session, and served to its steered resume", async () => {
  const s = await startedJob({ skill: true });
  const fetched = () => packageForRunner(s.context.db, s.runnerId, "skillpkg_1", s.sessionId);
  const starts = () => s.machine.took.filter((m): m is Extract<Numbered, { type: "session.start" }> => m.type === "session.start");
  expect(starts()[0]!.start).toMatchObject({ skills: [{ packageId: "skillpkg_1" }] });
  expect(starts()[0]!.start).not.toHaveProperty("steered");
  expect(await fetched()).toMatchObject({ name: "review-code" });
  // A manager's update read it from a repository the skill directory gave (`plugins.update`), before the runner fetched it.
  await s.context.db.update(skillPackages).set({ community: true }).where(eq(skillPackages.id, "skillpkg_1"));
  expect(await fetched()).toBe("unsteered");
  // Its Job steered by something else meanwhile: the session itself still isn't.
  await s.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, s.runId));
  expect(await fetched()).toBe("unsteered");
  await s.context.db.update(runs).set({ steeredAt: null }).where(eq(runs.id, s.runId));
  // Without a session of this runner named, nobody says it may have it.
  for (const other of ["", "ses_other"]) expect(await packageForRunner(s.context.db, s.runnerId, "skillpkg_1", other)).toBeNull();
  // The runner says it has no such session (`Sessions.start`): the Job goes on in a steered start, which gets the package.
  s.runner().emit(s.sessionId, SESSION_NOT_RUNNING);
  await waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[1]!.start).toMatchObject({ steered: true, skills: [{ packageId: "skillpkg_1" }] });
  expect(await fetched()).toMatchObject({ name: "review-code" });
});

test("a resume of its CLI session skips what a finished turn answered; a message sent mid-turn goes again, marked doubtful", async () => {
  const s = await startedJob({ chat: true });
  const message = async (text: string) =>
    (
      await s.context.db
        .select()
        .from(messages)
        .where(and(eq(messages.stepRunId, s.stepId), eq(messages.text, text)))
    )[0]!;
  await s.context.engine.sendChat(s.runId, "First");
  await waitFor(async () => expect(await s.row()).toMatchObject({ inputsReceived: 2 }));
  const allowed = await s.allow();
  await waitFor(async () => expect((await s.question(allowed)).deliveredAt).not.toBeNull());
  // Its turn ended: the start, the message and the answer are in the CLI's transcript.
  s.runner().emit(s.sessionId, { type: "text", delta: "Done with the first" });
  s.runner().emit(s.sessionId, { type: "answered", n: [1, 2, 3] });
  await waitFor(async () => expect((await message("First")).transcriptInput).toBe(2));
  // Sent while the next turn runs, received, and lost before any turn answered it.
  await s.context.engine.sendChat(s.runId, "Second");
  await waitFor(async () => expect(await s.row()).toMatchObject({ inputsReceived: 4 }));
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.start).toMatchObject({ resumeCliSessionId: "cli-1" });
  expect(resumed.start.prompt).not.toContain("First");
  expect(resumed.start.prompt).not.toContain("The owner allowed Bash");
  expect(resumed.start.prompt).toContain(`The owner wrote: Second\n\n${MAY_HAVE_GOT}`);
  // Its transcript turns out missing: the next message starts a fresh session, which is told everything.
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  s.runner().emit(resumed.start.sessionId, { type: "error", kind: "cannot-resume", message: "can't resume" });
  await waitFor(async () => expect((await s.row()).cliSessionId).toBeNull());
  await s.context.engine.sendChat(s.runId, "Third", undefined, [], true);
  // Its process ended: the fresh session no longer waits for it.
  s.runner().emit(resumed.start.sessionId, { type: "session-ended" });
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(3));
  const fresh = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(fresh.start).not.toHaveProperty("resumeCliSessionId");
  expect(fresh.start.prompt).toContain("The owner wrote: First");
  expect(fresh.start.prompt).toContain("The owner wrote: Second");
  expect(fresh.start.prompt).toContain("The owner wrote: Third");
  // The fresh session numbers from 1 again: the old session's marks are gone with its numbers.
  expect((await message("First")).transcriptInput).toBeNull();
});

test("a lost chat's resume carries its message's files in its start (protocol 44), and goes again with them under its number", async () => {
  const s = await startedJob({ chat: true });
  await s.context.db
    .insert(attachments)
    .values({ id: "att_1", workspaceId: s.context.workspaceId, ownerId: s.context.ownerId, name: "a.png", mime: "image/png", size: 10, image: true });
  await s.context.engine.sendChat(s.runId, "Look", undefined, ["att_1"]);
  await waitFor(async () => expect(await s.row()).toMatchObject({ inputsReceived: 2 }));
  const path = ".dispand/attachments/att_1/file.png";
  const file = [{ attachmentId: "att_1", path }];
  expect(s.machine.took.at(-1)).toMatchObject({ type: "session.send", n: 2, files: file });
  // The runner restarted, and the resume's start is cut on the wire: it holds the message, its words and its file.
  const runner = await s.reconnect([], (r) => (r.cut = { type: "session.start", at: "before" }));
  await runner.closed;
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.send", "session.start"]));
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  const frames = s.machine.seen.filter((f): f is Extract<Numbered, { type: "session.start" }> => f.type === "session.start" && f.n === 3);
  // Both the cut frame and the one sent again under its number carry it.
  expect(frames).toHaveLength(2);
  for (const resumed of frames) {
    expect(resumed.start.files).toEqual(file);
    expect(resumed.start.prompt).toContain(`The owner wrote: Look\n\nFiles attached to this message`);
    expect(resumed.start.prompt).toContain(`- ${path} (attached as “a.png”)`);
  }
  // Nothing follows it as a message.
  expect(s.machine.took.filter((m) => m.type === "session.send")).toHaveLength(1);
});

test("a personal Codex worker records the owed input its numbered start carries, never one that follows it", async () => {
  const s = await startedJob({ kind: "codex", chat: true, personal: true });
  expect(await s.row()).toMatchObject({ placement: { kind: "personal" } });
  const event = (e: HarnessEvent) => s.runner().emit(s.sessionId, e);
  const starts = () => s.machine.took.filter((m): m is Extract<Numbered, { type: "session.start" }> => m.type === "session.start");
  const message = async (text: string) =>
    (
      await s.context.db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, s.runId), eq(messages.text, text)))
    )[0]!;
  // Its first worker's turn ends, and its grant with it.
  event({ type: "turn-start", turnId: "t0", interruptible: true });
  event({ type: "turn-end", turnId: "t0" });
  await waitFor(async () => expect(await s.row()).toMatchObject({ turnStatus: "idle", working: false }));
  // Her message starts a fresh worker, whose start carries it: recorded in the transaction that numbers that start.
  await s.context.engine.sendChat(s.runId, "First");
  await waitFor(() => expect(starts()).toHaveLength(2));
  expect(starts()[1]!.start.prompt).toContain("First");
  const first = await message("First");
  await waitFor(async () => expect(await s.row()).toMatchObject({ workerStartedFor: first.id, codexInputId: first.id }));
  // Her next one comes before that worker's turn starts: Codex takes one input, so it stays owed.
  await s.context.engine.sendChat(s.runId, "Second");
  event({ type: "turn-start", turnId: "w1", interruptible: true });
  await waitFor(async () => expect((await message("First")).deliveredAt).not.toBeNull());
  // That worker is lost mid-turn: its resume carries the first again, taken already, and the second with it, in one turn.
  await s.reconnect([]);
  await waitFor(() => expect(starts()).toHaveLength(3));
  expect(starts()[2]!.start.prompt).toContain("First");
  expect(starts()[2]!.start.prompt).toContain("Second");
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  // Started for the owed one it carries, received with it.
  expect(await s.row()).toMatchObject({ workerStartedFor: (await message("Second")).id });
  expect((await message("Second")).deliveredAt).not.toBeNull();
  // Its turn ends with nothing owed: no other worker starts.
  event({ type: "turn-start", turnId: "w2", interruptible: true });
  event({ type: "turn-end", turnId: "w2" });
  await waitFor(async () => expect(await s.row()).toMatchObject({ turnStatus: "idle" }));
  await s.context.engine.idle();
  expect(starts()).toHaveLength(3);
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
  // Written and never confirmed: nothing proves the lost CLI didn't take it, so it may already have run.
  expect(resumed.start.prompt).toContain("may already have been done");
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
  // Not to go at all, rather than not written: nothing asks for it again.
  expect(await cli.start(step.harness as CliHarness, step.start!)).toBeNull();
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

/** The engine's step sender (`Delivery`): its steps are its own, held or watched on it. */
const senderOf = (engine: object) => (engine as unknown as { delivery: object }).delivery;

/** Holds the first call of `name` (one of its own steps) on the engine or one of its parts until `go`; `reached` once it is held there. */
function stallFirst(engine: object, name: string) {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  const steps = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = steps[name]!.bind(engine);
  let first = true;
  vi.spyOn(steps, name).mockImplementation(async (...args: unknown[]) => {
    if (first) {
      first = false;
      reach();
      await gate;
    }
    return original(...args);
  });
  return { reached, go };
}

/** Polls `check` until it holds or `ms` have passed: what one branch does at once and another only after a release. */
async function within(check: () => boolean, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end && !check();) await new Promise((resolve) => setTimeout(resolve, 25));
}

/** A consult's answer whose words fit a frame, not a resume's prompt beside the prompt's own text: a resume owes it as words. */
function owedAsWords() {
  const header = answerText({
    payload: { kind: "consult", agentId: "a", question: "Go ahead?" },
    answer: { kind: "consult", outcome: "answered", text: "" },
    answeredBy: { type: "agent", agentId: "a", runId: "r", name: "Expert" },
  });
  const text = "x".repeat(TEXT - header.length - 1);
  expect(RESUME_PROMPT.length + 2 + header.length + text.length).toBeGreaterThan(TEXT);
  return text;
}

test("an answer a resume owes as words, read by a send before the loss, goes as words, never to a question the resumed session doesn't hold", async () => {
  const s = await startedJob();
  const text = owedAsWords();
  const checking = stallFirst(senderOf(s.context.engine), "checkedAnswer");
  const id = await s.consulted(text, false);
  const delivering = s.context.engine.deliver(s.stepId);
  // The send has read the answer, owed and not orphaned; then the runner restarts.
  await checking.reached;
  const mark = s.machine.took.length;
  await s.reconnect([]);
  await within(() => s.machine.took.slice(mark).some((m) => m.type === "session.start"), 1500);
  checking.go();
  await delivering;
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  await s.context.engine.idle();
  const after = s.machine.took.slice(mark);
  expect(after[0]?.type).toBe("session.start");
  expect(after.filter((m) => m.type === "session.answer")).toEqual([]);
  expect(after.filter((m) => m.type === "session.send" && m.text.includes(text))).toHaveLength(1);
});

test("an answer whose session is found lost while it is being sent never reaches the lost session, and the session resumes once", async () => {
  const s = await startedJob();
  const checking = stallFirst(senderOf(s.context.engine), "checkedAnswer");
  s.runner().emit(s.sessionId, {
    type: "question",
    questionId: "q-1",
    payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false },
  });
  const q = await pendingQuestion(s.context.engine, s.runId);
  const answering = s.context.engine.answer(q.id, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  await checking.reached;
  // The runner restarted: its catch-up finds the session lost, its decision waiting in the session's write turn while
  // the answer's send goes on there.
  const mark = s.machine.seen.length;
  await s.reconnect([], (runner) => (runner.replyNotRunning = true));
  checking.go();
  await within(() => s.machine.seen.slice(mark).some((m) => m.type === "session.answer"), 1500);
  await answering;
  await waitFor(async () => expect((await s.question(q.id)).deliveredAt).not.toBeNull());
  await s.context.engine.idle();
  const after = s.machine.seen.slice(mark);
  expect(after[0]?.type).toBe("session.start");
  expect(after.filter((m) => m.type === "session.start")).toHaveLength(1);
  // Its resume's prompt carries it: never written to the lost session, nor on its own after.
  expect((after[0] as Extract<Numbered, { type: "session.start" }>).start.prompt).toContain("The owner allowed Bash");
  expect(after.filter((m) => m.type !== "session.start")).toEqual([]);
});

test("an answer a send read before a resume of its running session goes once, as an answer, when its receipt comes before the resume reads it", async () => {
  const s = await startedJob();
  const text = owedAsWords();
  const checking = stallFirst(senderOf(s.context.engine), "checkedAnswer");
  const id = await s.consulted(text, false);
  const delivering = s.context.engine.deliver(s.stepId);
  // The send has read the answer, owed and not orphaned; then a slot is handed to resume the session, whose loss
  // nothing recorded: the resume is decided in the session's write turn, after that send.
  await checking.reached;
  await s.context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "resume" } })
    .where(eq(stepRuns.id, s.stepId));
  expect(await s.row()).toMatchObject({ working: true, carryFrom: null });
  const resuming = stallFirst((s.context.engine as unknown as { resumes: object }).resumes, "resumeHere");
  const mark = s.machine.took.length;
  const handing = (s.context.engine as unknown as { handOver(stepId: string): Promise<void> }).handOver(s.stepId);
  await within(() => s.machine.took.length > mark, 300);
  expect(s.machine.took.slice(mark)).toEqual([]);
  checking.go();
  // The send went on as it had decided, as an answer; its receipt comes before the resume reads what it carries.
  await resuming.reached;
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  resuming.go();
  await handing;
  // Only now: the send the gate held is the first to read the answer, which may be another one than this. This
  // one then asks for the session's write turn behind the resume, and ends once the resume is through.
  await delivering;
  await waitFor(() => expect(s.machine.took.slice(mark).map((m) => m.type)).toEqual(["session.answer", "session.start"]));
  await s.context.engine.idle();
  // Nothing follows the resume's start: given time to arrive, no words of it do.
  await within(() => s.machine.seen.some((m) => m.type === "session.send" && m.text.includes(text)), 1000);
  const after = s.machine.took.slice(mark);
  expect(after.map((m) => m.type)).toEqual(["session.answer", "session.start"]);
  expect((after[1] as Extract<Numbered, { type: "session.start" }>).start.prompt).not.toContain(text);
  expect(s.machine.seen.filter((m) => m.type === "session.send" && m.text.includes(text))).toEqual([]);
});

/** Holds the first query matching `match` once it has run, until `release`: `held` once it is held there. */
function holdQueryAfter(db: object, match: RegExp) {
  type Query = (...args: unknown[]) => Promise<unknown>;
  const client = (db as { $client: { query: Query } }).$client;
  const query: Query = client.query.bind(client);
  let reach!: () => void;
  const held = new Promise<void>((resolve) => (reach = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let done = false;
  vi.spyOn(client, "query").mockImplementation(async (...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
    if (done || !match.test(text)) return query(...args);
    done = true;
    const result = await query(...args);
    reach();
    await gate;
    return result;
  });
  return { held, release };
}

test("a chat message sent while the runner's catch-up hasn't decided its session takes no number and goes nowhere until it is decided", async () => {
  const s = await startedJob({ chat: true });
  // The runner restarted: its catch-up has listed its steps, and decided none yet, when the owner writes.
  const listing = holdQueryAfter(s.context.db, /from "step_runs" inner join "runs" .*"step_runs"\."runner_id" = /);
  const mark = s.machine.seen.length;
  await s.reconnect([]);
  await listing.held;
  await s.context.engine.sendChat(s.runId, "Hi");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(s.machine.seen.slice(mark)).toEqual([]);
  const [hi] = (await s.context.db.select().from(messages).where(eq(messages.runId, s.runId))).filter((m) => m.role === "user");
  expect(hi).toMatchObject({ text: "Hi", input: null, deliveredAt: null });
  listing.release();
  // Found lost: the resume's start takes the next number and carries it; nothing goes on its own.
  await waitFor(() => expect(s.machine.seen.slice(mark).map((m) => [m.type, m.n])).toEqual([["session.start", 2]]));
  const resumed = s.machine.seen.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.start.prompt).toContain("The owner wrote: Hi");
  await waitFor(async () => expect((await s.context.db.select().from(messages).where(eq(messages.id, hi!.id)))[0]!.deliveredAt).not.toBeNull());
  await s.context.engine.idle();
  expect(s.machine.seen.slice(mark)).toHaveLength(1);
});

test("an answer a running Codex turn waits for goes past an earlier one owed as words that the turn doesn't take", async () => {
  const s = await startedJob({ kind: "codex", chat: true });
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("running"));
  // Owed as words (a lost session asked it): Codex takes it only as the input of a turn of its own, not while one runs.
  const words = await s.consulted("Yes.", false);
  await s.context.db.update(questions).set({ orphaned: true }).where(eq(questions.id, words));
  await s.context.engine.deliver(s.stepId);
  const id = await s.allow();
  await waitFor(async () => expect((await s.question(id)).deliveredAt).not.toBeNull());
  expect(s.machine.took.filter((m) => m.type === "session.answer")).toHaveLength(1);
  expect((await s.question(words)).deliveredAt).toBeNull();
});

test("a session its runner kept across a reconnect gets its permissions narrowed again before any input", async () => {
  const s = await startedJob();
  s.runner().emit(s.sessionId, {
    type: "question",
    questionId: "q-1",
    payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false },
  });
  const q = await pendingQuestion(s.context.engine, s.runId);
  // The catch-up waits before it reaches the session (its permissions not narrowed again yet), and the owner answers meanwhile.
  const narrowing = stallFirst(senderOf(s.context.engine), "receivedAtHello");
  const mark = s.machine.frames.length;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await narrowing.reached;
  const answering = s.context.engine.answer(q.id, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  await within(() => s.machine.frames.slice(mark).includes("session.answer"), 1000);
  narrowing.go();
  await answering;
  await waitFor(async () => expect((await s.question(q.id)).deliveredAt).not.toBeNull());
  const after = s.machine.frames.slice(mark).filter((type) => type === "session.permissions" || type === "session.answer");
  expect(after).toEqual(["session.permissions", "session.answer"]);
});

test("a start decided in its session's write turn, after a send there, is never written once its Job was stopped meanwhile", async () => {
  const s = await startedJob();
  // A send holds the session's write turn while the runner restarts: the catch-up's decision on the session waits behind it.
  const checking = stallFirst(senderOf(s.context.engine), "checkedAnswer");
  await s.consulted("Yes, go ahead.", false);
  const delivering = s.context.engine.deliver(s.stepId);
  await checking.reached;
  const steps = senderOf(s.context.engine) as Record<string, (...args: unknown[]) => unknown>;
  const inTurn = steps.inTurn!.bind(steps);
  let queued!: () => void;
  const waiting = new Promise<void>((resolve) => (queued = resolve));
  vi.spyOn(steps, "inTurn").mockImplementation((...args: unknown[]) => {
    const turn = inTurn(...args);
    if (args[0] === s.sessionId) queued();
    return turn;
  });
  const mark = s.machine.seen.length;
  await s.reconnect([]);
  await waiting;
  await s.context.engine.stopRun(s.runId);
  checking.go();
  await delivering;
  await s.context.engine.idle();
  // A start written goes over the socket: given time to arrive, none does.
  await within(() => s.machine.seen.slice(mark).some((m) => m.type === "session.start"), 1000);
  expect(s.machine.seen.slice(mark).filter((m) => m.type === "session.start")).toEqual([]);
});

test("a replacement's start numbered and never written goes again under its number on the next connection", async () => {
  const s = await startedJob();
  // The session was held and ended, and its replacement's start numbered (2), but its write was lost: the runner
  // dropped, or the server stopped, before it went.
  await s.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: s.sessionId, ended: true }, inputsNumbered: 2, startInput: 2, startDeliveredAt: null, carryFrom: null })
    .where(eq(stepRuns.id, s.stepId));
  const mark = s.machine.took.length;
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.slice(mark).map((m) => [m.type, m.n])).toEqual([["session.start", 2]]));
  await waitFor(async () => expect(await s.row()).toMatchObject({ resumeAfterSession: null, startInput: 2 }));
  await s.context.engine.idle();
  expect(s.machine.took.slice(mark)).toHaveLength(1);
});

test("a replacement's start numbered and never written waits while its root is paused, then goes under its number", async () => {
  const s = await startedJob();
  await s.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: s.sessionId, ended: true }, inputsNumbered: 2, startInput: 2, startDeliveredAt: null, carryFrom: null })
    .where(eq(stepRuns.id, s.stepId));
  const [run] = await s.context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, s.runId));
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  const mark = s.machine.took.length;
  await s.reconnect([]);
  await s.context.engine.idle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(s.machine.took.slice(mark)).toEqual([]);
  await s.context.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  await (s.context.engine as unknown as { goOn(rootId: string): Promise<void> }).goOn(run!.rootId!);
  await waitFor(() => expect(s.machine.took.slice(mark).map((m) => [m.type, m.n])).toEqual([["session.start", 2]]));
  await waitFor(async () => expect(await s.row()).toMatchObject({ resumeAfterSession: null, pendingAction: null }));
});

test.each([false, true])("a replacement's start numbered and never received goes once on one grant, held at a plan limit first: %s", async (held) => {
  const s = await startedJob({ personal: true });
  const { db, workspaceId, ownerId } = s.context;
  if (held) {
    await db.insert(subscriptionPlanCaps).values({ workspaceId, userId: ownerId, harness: "claude-code", caps: { "300": 80 } });
    const windows = [{ minutes: 300, usedPercent: 95, resetsAt: Date.now() + 3_600_000 }];
    await db
      .insert(subscriptionLimits)
      .values({ enrollmentId: "enr_1", workspaceId, userId: ownerId, limits: { windows, reached: false }, reportedAt: new Date() });
  }
  await db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: s.sessionId, ended: true }, inputsNumbered: 2, startInput: 2, startDeliveredAt: null, carryFrom: null })
    .where(eq(stepRuns.id, s.stepId));
  const mark = s.machine.took.length;
  await s.reconnect([]);
  if (held) {
    await waitFor(async () => expect(await s.row()).toMatchObject({ working: false, pendingAction: { kind: "resume", paused: "planLimit" } }));
    expect(s.machine.took.slice(mark)).toEqual([]);
    await db.delete(subscriptionPlanCaps);
    await s.context.engine.releaseBudgets();
  }
  await waitFor(async () => expect((await s.row()).startDeliveredAt).not.toBeNull());
  await s.context.engine.idle();
  expect(await s.row()).toMatchObject({ working: true, resumeAfterSession: null, pendingAction: null });
  const grants = await db.select({ id: personalGrants.id }).from(personalGrants);
  expect(grants).toHaveLength(1);
  await s.context.engine.deliver(s.stepId);
  await s.context.engine.idle();
  await within(() => s.machine.took.slice(mark).length > 1, 500);
  expect(s.machine.took.slice(mark).map((m) => [m.type, m.n])).toEqual([["session.start", 2]]);
  expect(await db.select({ id: personalGrants.id }).from(personalGrants)).toEqual(grants);
});

// A start never written (its runner was away), decided by the holder's pass while its session's write turn is
// busy: `hold` runs while the start waits for its turn. None of these starts may be written once its turn comes.
async function queuedStart(
  hold: (s: Awaited<ReturnType<typeof startedJob>>, rootId: string) => Promise<void>,
  after: Record<string, unknown> = { pendingAction: { kind: "start" }, working: false },
) {
  const s = await startedJob();
  await s.context.db.update(stepRuns).set({ startDeliveredAt: null, startInput: null }).where(eq(stepRuns.id, s.stepId));
  const [run] = await s.context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, s.runId));
  const steps = senderOf(s.context.engine) as Record<string, (...args: unknown[]) => unknown>;
  const inTurn = steps.inTurn!.bind(steps);
  let free!: () => void;
  void inTurn(s.sessionId, () => new Promise<void>((resolve) => (free = resolve)));
  let queued!: () => void;
  const waiting = new Promise<void>((resolve) => (queued = resolve));
  vi.spyOn(steps, "inTurn").mockImplementationOnce((...args: unknown[]) => (queued(), inTurn(...args)));
  const mark = s.machine.seen.length;
  const delivering = s.context.engine.deliver(s.stepId);
  await waiting;
  await hold(s, run!.rootId!);
  free();
  await delivering;
  await s.context.engine.idle();
  await within(() => s.machine.seen.slice(mark).some((m) => m.type === "session.start"), 1000);
  expect(s.machine.seen.slice(mark).filter((m) => m.type === "session.start")).toEqual([]);
  expect(await s.row()).toMatchObject(after);
}

test("a start waiting for its session's write turn while its runner leaves its run's reach fails its step there, never written", async () => {
  await queuedStart(async (s) => void (await s.context.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, s.runnerId))), {
    status: "failed",
  });
});

test("a start waiting for its session's write turn while its root pauses is held there, never written", async () => {
  await queuedStart(async (s, rootId) => void (await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId))));
});

test("a start waiting for its session's write turn while its step is held is never written", async () => {
  await queuedStart(async (s) => {
    const held = s.context.engine as unknown as { holdNow(stepId: string, action: { kind: "start" }): Promise<void> };
    await held.holdNow(s.stepId, { kind: "start" });
  });
});

test("a runner's start a slot hand-over decides doesn't hold its caller up while its write waits, and goes once the write leaves", async () => {
  const s = await startedJob();
  await s.context.db
    .update(stepRuns)
    .set({ startDeliveredAt: null, startInput: null, pendingAction: { kind: "start" } })
    .where(eq(stepRuns.id, s.stepId));
  // Its runner doesn't read: a write to it waits (until the connection's write deadline).
  const hub = s.context.hub as unknown as { write: (...args: unknown[]) => Promise<void> };
  const write = hub.write.bind(hub);
  let free!: () => void;
  const freed = new Promise<void>((resolve) => (free = resolve));
  vi.spyOn(hub, "write").mockImplementation(async (...args: unknown[]) => {
    await freed;
    return write(...args);
  });
  const mark = s.machine.seen.length;
  const steps = s.context.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await steps.handOver!.call(s.context.engine, s.stepId);
  // Decided and handed to the runner's connection: numbered there, its frame not out yet.
  await waitFor(async () => expect((await s.row()).startInput).not.toBeNull());
  expect(s.machine.seen.slice(mark).filter((m) => m.type === "session.start")).toEqual([]);
  free();
  await waitFor(() => expect(s.machine.seen.slice(mark).filter((m) => m.type === "session.start")).toHaveLength(1));
});

// A replacement's start (a held session's, which ended), and a hold recorded while it is written: once written,
// the resume is over, the hold isn't.
async function heldWhileReplaced(stranded: boolean) {
  const s = await startedJob();
  const replaced = { resumeAfterSession: { sessionId: s.sessionId, ended: true } };
  await s.context.db
    .update(stepRuns)
    .set(stranded ? { ...replaced, inputsNumbered: 2, startInput: 2, startDeliveredAt: null, carryFrom: null } : replaced)
    .where(eq(stepRuns.id, s.stepId));
  const adapter = (s.context.engine as unknown as { adapter: HarnessAdapter }).adapter;
  const start = adapter.start.bind(adapter);
  vi.spyOn(adapter, "start").mockImplementationOnce(async (...args) => {
    await s.context.db
      .update(stepRuns)
      .set({ pendingAction: { kind: "deliver" }, working: false })
      .where(eq(stepRuns.id, s.stepId));
    return start(...args);
  });
  const mark = s.machine.took.length;
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.slice(mark).map((m) => m.type)).toEqual(["session.start"]));
  await waitFor(async () => expect(await s.row()).toMatchObject({ resumeAfterSession: null }));
  await s.context.engine.idle();
  expect((await s.row()).pendingAction).toEqual({ kind: "deliver" });
}

test("a hold recorded while a stranded replacement's start is written stays once the start is", async () => {
  await heldWhileReplaced(true);
});

test("a hold recorded while a resume's start replacing an ended session is written stays once the start is", async () => {
  await heldWhileReplaced(false);
});

/** A chat Job whose first turn has ended: idle, so a chat message goes at once as its session's input 2. */
async function idleChat() {
  const s = await startedJob({ chat: true });
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t0", interruptible: true });
  s.runner().emit(s.sessionId, { type: "turn-end", turnId: "t0" });
  await waitFor(async () => expect((await s.row()).turnStatus).toBe("idle"));
  return s;
}

test("a receipt past what was numbered for its session is ignored, and the session's later receipts still count", async () => {
  const s = await idleChat();
  // Input 99 was never numbered: only the start (1) was.
  s.runner().emit(s.sessionId, { type: "received", n: 99 });
  await s.context.engine.sendChat(s.runId, "Next");
  await waitFor(async () => expect(await s.row()).toMatchObject({ inputsReceived: 2 }));
  expect(s.machine.took.at(-1)).toMatchObject({ type: "session.send", n: 2 });
});

test("a hello listing a session as taken past what was numbered for it counts what was received: an input numbered and never read goes again", async () => {
  const s = await idleChat();
  // Input 2 is numbered and cut on the wire before the runner reads it.
  s.runner().cut = { type: "session.send", at: "before" };
  await s.context.engine.sendChat(s.runId, "Next");
  await s.runner().closed;
  expect(await s.row()).toMatchObject({ inputsNumbered: 2, inputsReceived: 1 });
  await s.reconnect([{ id: s.sessionId, received: 1 }], (runner) => {
    // Its hello says it took input 99; it took 1.
    const said = runner as unknown as { send(msg: { type: string; sessions?: unknown }): void };
    const send = said.send.bind(runner);
    said.send = (msg) => send(msg.type === "hello" ? { ...msg, sessions: [{ id: s.sessionId, received: 99 }] } : msg);
  });
  await waitFor(async () => expect(await s.row()).toMatchObject({ inputsReceived: 2 }));
  expect(s.machine.took.at(-1)).toMatchObject({ type: "session.send", n: 2, text: "Next" });
});
