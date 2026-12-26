import { type HarnessEvent, OLDEST_PROTOCOL_VERSION, PROTOCOL_VERSION, SESSION_NOT_RUNNING, STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { conversationReads, messages, questions, runners, runs, skills, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { RESUME_PROMPT } from "./answers.ts";
import type { CliHarness, StartParams } from "./harness.ts";
import { undeliveredMessages } from "./step-rows.ts";
import { STEERED_ON_CLI } from "./errors.ts";
import { FakeAdapter } from "./test-support.ts";
import type { RunEvent } from "./views.ts";

// A chat's next session follows its harness: once the harness names another runner, the chat
// starts fresh there, told the conversation so far, instead of resuming where it ran.

async function chat({ assistant = false } = {}) {
  const context = await ownerContext();
  const { runnerId: oldRunner } = await runnerWithClis(context, "Old");
  const { runnerId: newRunner } = await runnerWithClis(context, "New");
  const fields = { name: "Claude", kind: "claude-code", permissionMode: "acceptEdits", model: "opus" } as const;
  const harness = await call(router.harnesses.create, { ...fields, runnerId: oldRunner }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  let triggerId: string;
  if (assistant) {
    ({ triggerId } = await stemOf(context, harness.id));
  } else {
    const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
    ({ id: triggerId } = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
      { context },
    ));
  }
  const runId = await engine.startJob(triggerId, context.ownerId);
  const old = adapter.starts[0]!.start.sessionId;
  await vi.waitFor(async () => {
    const [row] = await context.db.select({ at: stepRuns.startDeliveredAt }).from(stepRuns).where(eq(stepRuns.sessionId, old));
    expect(row?.at).toBeInstanceOf(Date);
  });
  let seq = 0;
  const emit = (sessionId: string, event: HarnessEvent, runnerId = oldRunner) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const turn = async (id: string, text: string) => {
    await emit(old, { type: "turn-start", turnId: id, interruptible: true });
    await emit(old, { type: "text", delta: text });
    await emit(old, { type: "turn-end", turnId: id });
  };
  // Two turns: the conversation a fresh session is told.
  await emit(old, { type: "cli-session", cliSessionId: "history" });
  await turn("first", "First answer.");
  await engine.sendChat(runId, "Second question");
  await vi.waitFor(() => expect(adapter.sent).toContainEqual([old, "Second question"]));
  await turn("second", "Second answer.");
  const move = (runnerId: string) => call(router.harnesses.update, { ...fields, id: harness.id, runnerId }, { context });
  const chatStep = async () =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  const token = async () => (await context.db.select({ hash: runs.tokenHash }).from(runs).where(eq(runs.id, runId)))[0]!.hash;
  return { context, adapter, engine, runId, old, oldRunner, newRunner, emit, move, chatStep, token };
}

type Chat = Awaited<ReturnType<typeof chat>>;

/** The chat's second session: where it runs and what it starts with. */
async function second(c: Chat) {
  await vi.waitFor(() => expect(c.adapter.starts).toHaveLength(2));
  const { harness, start } = c.adapter.starts[1]!;
  return { runnerId: (harness as CliHarness).runnerId, start };
}

/** The start carries the message itself (`where`), recorded as received with it, and nothing follows. */
async function asksOnce(c: Chat, start: StartParams, where: (prompt: string) => boolean) {
  expect(where(start.prompt), start.prompt.slice(-300)).toBe(true);
  expect(start).not.toHaveProperty("recap");
  await vi.waitFor(async () => expect(await undeliveredMessages(c.context.db, (await c.chatStep()).id)).toEqual([]));
  expect(c.adapter.sent.filter(([id]) => id === start.sessionId)).toEqual([]);
}

/** Told both turns, it has nothing to answer but the command that follows, as itself. */
async function commandAfter(c: Chat, start: StartParams, command: string) {
  expect(start.prompt).not.toContain(command);
  expect(start.prompt.endsWith("reply with only “Ready.”")).toBe(true);
  await vi.waitFor(() => expect(c.adapter.sent.filter(([id]) => id === start.sessionId)).toEqual([[start.sessionId, command]]));
}

/** It started fresh on the new runner, told both turns and asked what came after them, in one turn: nothing else is sent. */
async function freshOnNewRunner(c: Chat, sentAfter: string) {
  const { runnerId, start } = await second(c);
  expect(runnerId).toBe(c.newRunner);
  expect(start).not.toHaveProperty("resumeCliSessionId");
  for (const line of ["You answered: First answer.", "The owner wrote: Second question", "You answered: Second answer."]) expect(start.prompt).toContain(line);
  if (sentAfter.startsWith("/")) await commandAfter(c, start, sentAfter);
  else await asksOnce(c, start, (prompt) => prompt.endsWith(`New since then, to answer now:\n\nThe owner wrote: ${sentAfter}`));
  expect(await c.chatStep()).toMatchObject({ runnerId: c.newRunner, sessionId: start.sessionId });
}

/** The chat ends (its outputs accepted), as a finished chat does, its transcript kept. */
async function finish(c: Chat) {
  await c.emit(c.old, { type: "outputs-accepted", values: {} });
  expect((await c.context.db.select().from(runs).where(eq(runs.id, c.runId)))[0]!.status).toBe("succeeded");
}

test.each([
  ["with continueChat", true],
  ["without continueChat", false],
])("a finished chat whose harness now names another runner, continued %s, starts fresh there, told the conversation", async (_, continueChat) => {
  const c = await chat();
  await finish(c);
  await c.move(c.newRunner);
  await c.engine.sendChat(c.runId, "Third", undefined, [], continueChat);
  await freshOnNewRunner(c, "Third");
});

test("a steered Stem chat never starts a session on a runner that can't start it steered: an older one fails it, told why", async () => {
  const c = await chat({ assistant: true });
  await finish(c);
  // Steered meanwhile (by an answer from the other side of `configure`); its new runner hasn't said it takes steered starts.
  await c.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, c.runId));
  await c.move(c.newRunner);
  await c.engine.sendChat(c.runId, "Third");
  await vi.waitFor(async () => expect(await c.chatStep()).toMatchObject({ status: "failed", error: STEERED_ON_CLI }));
  expect(c.adapter.starts).toHaveLength(1);
});

test("a steered Stem chat starts steered on a runner that takes steered starts (protocol 46), and its step says so", async () => {
  const c = await chat({ assistant: true });
  await finish(c);
  await c.context.db.update(runs).set({ steeredAt: new Date() }).where(eq(runs.id, c.runId));
  await c.context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, c.newRunner));
  await c.move(c.newRunner);
  await c.engine.sendChat(c.runId, "Third");
  await vi.waitFor(() => expect(c.adapter.starts).toHaveLength(2));
  expect(c.adapter.starts[1]!.start).toMatchObject({ steered: true });
  expect((await c.chatStep()).start).toMatchObject({ steered: true });
});

test("an idle chat whose session was lost, its harness moved since, starts fresh on the harness's runner at its next message", async () => {
  const c = await chat();
  // Its runner came back without the session: the chat sleeps until its next message.
  await c.engine.reconcile(c.oldRunner, []);
  await c.move(c.newRunner);
  const before = await c.token();
  await c.engine.sendChat(c.runId, "Third");
  await vi.waitFor(() => expect(c.adapter.sent).toContainEqual([c.old, "Third"]));
  await c.emit(c.old, SESSION_NOT_RUNNING);
  await freshOnNewRunner(c, "Third");
  // The Job's token the old runner was given no longer works.
  expect(await c.token()).not.toBe(before);
});

test("a skill invoked mid-chat, its harness moved since, ends the old session and starts the new one fresh on the harness's runner", async () => {
  const c = await chat({ assistant: true });
  const pkg = await call(
    router.skills.create,
    { name: "tidy", description: "Tidy", instructions: "Tidy.", files: [], requiredToolIds: [] },
    { context: c.context },
  );
  const [skill] = await c.context.db.select().from(skills).where(eq(skills.packageId, pkg.packageId));
  await c.move(c.newRunner);
  const before = await c.token();
  await c.engine.sendChat(c.runId, "/tidy:tidy these rows", skill!.id);
  // Nothing waits for the old session's end: it is told to end, and the new one starts elsewhere.
  expect(c.adapter.stops).toContain(c.old);
  await freshOnNewRunner(c, "/tidy:tidy these rows");
  expect(await c.token()).not.toBe(before);
  const [run] = await c.context.db.select().from(runs).where(eq(runs.id, c.runId));
  expect(run?.snapshot?.invokedSkills).toEqual([pkg.packageId]);
});

test.each([
  ["with continueChat", true],
  ["without continueChat", false],
])("a chat whose old runner was revoked, then fell behind a protocol bump, still continues on its harness's runner (%s)", async (_, continueChat) => {
  const c = await chat();
  await finish(c);
  await c.move(c.newRunner);
  await c.context.db
    .update(runners)
    .set({ revokedAt: new Date(), protocolVersion: OLDEST_PROTOCOL_VERSION - 1 })
    .where(eq(runners.id, c.oldRunner));
  await c.engine.sendChat(c.runId, "Third", undefined, [], continueChat);
  await freshOnNewRunner(c, "Third");
  expect(await machines(c)).toEqual(["New", "Old", "→", "New"]);
});

/** The machines its person is told keep a copy of the conversation, then the one it goes on with. */
const machines = async (c: Chat, runId = c.runId) => {
  const read = await call(router.runs.get, { runId }, { context: c.context });
  return "runners" in read ? [...read.runners!.ranOn.map((r) => r.name), "→", read.runners!.next?.name] : null;
};

test("a chat's person is told every machine it ran on, and the one its next message goes to: from its Audit for one that moved before they were kept", async () => {
  const c = await chat();
  expect(await machines(c)).toEqual(["Old", "→", "Old"]);
  await finish(c);
  await c.move(c.newRunner);
  expect(await machines(c)).toEqual(["Old", "→", "New"]);
  await c.engine.sendChat(c.runId, "Third");
  await freshOnNewRunner(c, "Third");
  expect(await machines(c)).toEqual(["New", "Old", "→", "New"]);
  // What it read of its person's others isn't counted with them.
  expect(await call(router.runs.get, { runId: c.runId }, { context: c.context })).toMatchObject({ privateReads: { conversations: 0 } });
  await c.context.db.delete(conversationReads);
  expect(await machines(c)).toEqual(["New", "Old", "→", "New"]);
  // Where every conversation shares the disk, it says so; one removed runs nothing any more.
  await c.context.db.update(runners).set({ clis: {}, protocolVersion: PROTOCOL_VERSION });
  await c.context.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, c.oldRunner));
  const read = await call(router.runs.get, { runId: c.runId }, { context: c.context });
  expect("runners" in read && read.runners).toEqual({
    ranOn: [
      { id: c.newRunner, name: "New", bare: true },
      { id: c.oldRunner, name: "Old", bare: false },
    ],
    next: { id: c.newRunner, name: "New", bare: true },
  });
});

test("a chat that leaves a runner whose start was never confirmed still names it: the start may have reached it", async () => {
  const c = await chat();
  const unseen = { startDeliveredAt: null, cliSessionId: null, lastActivityAt: null };
  await c.context.db
    .update(stepRuns)
    .set(unseen)
    .where(eq(stepRuns.id, (await c.chatStep()).id));
  await c.move(c.newRunner);
  expect(await c.engine.followMoved(c.oldRunner)).toEqual([c.runId]);
  expect(await c.context.db.select({ source: conversationReads.source }).from(conversationReads)).toEqual([{ source: `ran-on:${c.oldRunner}` }]);
});

test("a finished chat whose stored runner is still its harness's resumes there, as before", async () => {
  const c = await chat();
  await finish(c);
  await c.engine.sendChat(c.runId, "Third");
  await c.emit(c.old, { type: "session-ended" });
  const { runnerId, start } = await second(c);
  expect(runnerId).toBe(c.oldRunner);
  expect(start).toMatchObject({ resumeCliSessionId: "history", prompt: expect.stringContaining("Third") });
});

test("a lost idle chat whose stored runner is still its harness's resumes there, as before", async () => {
  const c = await chat();
  await c.engine.reconcile(c.oldRunner, []);
  await c.engine.sendChat(c.runId, "Third");
  await vi.waitFor(() => expect(c.adapter.sent).toContainEqual([c.old, "Third"]));
  await c.emit(c.old, SESSION_NOT_RUNNING);
  const { runnerId, start } = await second(c);
  expect(runnerId).toBe(c.oldRunner);
  expect(start).toMatchObject({ resumeCliSessionId: "history", prompt: expect.stringContaining("Third") });
});

test("a lost chat whose question is still pending resumes where it ran, though its harness moved: only that transcript can take the answer", async () => {
  const c = await chat();
  await c.emit(c.old, { type: "question", questionId: "rq_1", payload: { kind: "confirm-outputs", values: {} } });
  await c.move(c.newRunner);
  // Its runner came back without the session: waiting on the question, it resumes at once.
  await c.engine.reconcile(c.oldRunner, []);
  const { runnerId, start } = await second(c);
  expect(runnerId).toBe(c.oldRunner);
  expect(start.resumeCliSessionId).toBe("history");
  expect((await c.context.db.select().from(questions).where(eq(questions.runId, c.runId)))[0]).toMatchObject({ status: "pending", orphaned: true });
});

/**
 * A message the old session never answered, though it sits before the agent's last answer: held
 * while that session started (never written), or written once that answer had begun. The harness
 * moves, then the session is lost: the chat starts fresh on the harness's runner.
 */
async function unansweredBeforeTheAnswer(writtenDuringTheAnswer: boolean) {
  const c = await chat();
  const step = await c.chatStep();
  // Inserted while the agent's next answer was on its way: it gets the earlier position.
  await c.context.db
    .insert(messages)
    .values({ id: "msg_held", ownerId: c.context.ownerId, runId: c.runId, stepRunId: step.id, role: "user", text: "Held question" });
  await c.emit(c.old, { type: "turn-start", turnId: "third", interruptible: true });
  await c.emit(c.old, { type: "text", delta: "Third answer." });
  if (writtenDuringTheAnswer) {
    // Written to the old session once the answer had begun (then forgotten with it, when it is lost).
    const at = new Date(Date.now() + 1000);
    await c.context.db.update(messages).set({ deliveredAt: at, writtenAt: at }).where(eq(messages.id, "msg_held"));
  }
  await c.emit(c.old, { type: "turn-end", turnId: "third" });
  // The session took it as its next input and was lost before answering it.
  if (writtenDuringTheAnswer) await c.emit(c.old, { type: "turn-start", turnId: "fourth", interruptible: true });
  await c.move(c.newRunner);
  await c.engine.reconcile(c.oldRunner, []);
  const { runnerId, start } = await second(c);
  expect(runnerId).toBe(c.newRunner);
  // Told the turns it had, and asked the question it didn't: never told it as answered.
  for (const line of ["The owner wrote: Second question", "You answered: Second answer.", "You answered: Third answer."]) expect(start.prompt).toContain(line);
  await asksOnce(c, start, (prompt) => prompt.endsWith("New since then, to answer now:\n\nThe owner wrote: Held question"));
}

test("a message held while the session started sits before the agent's last answer: a fresh session is asked it, never told it as answered", () =>
  unansweredBeforeTheAnswer(false));

test("a message written to the old session once the agent's last answer had begun: a fresh session is asked it, never told it as answered", () =>
  unansweredBeforeTheAnswer(true));

test("a message a resume carried again keeps its first write: a fresh session is told it as answered, not sent it twice", async () => {
  const c = await chat();
  // Lost: the resume on the same runner carries "Second question" again, written anew.
  await c.engine.reconcile(c.oldRunner, []);
  await c.engine.sendChat(c.runId, "Third");
  await vi.waitFor(() => expect(c.adapter.sent).toContainEqual([c.old, "Third"]));
  await c.emit(c.old, SESSION_NOT_RUNNING);
  await vi.waitFor(() => expect(c.adapter.starts).toHaveLength(2));
  await c.move(c.newRunner);
  await c.engine.reconcile(c.oldRunner, []);
  await vi.waitFor(() => expect(c.adapter.starts).toHaveLength(3));
  const { start } = c.adapter.starts[2]!;
  expect((c.adapter.starts[2]!.harness as CliHarness).runnerId).toBe(c.newRunner);
  expect(start.prompt.split("The owner wrote: Second question")).toHaveLength(2);
  await asksOnce(c, start, (prompt) => prompt.endsWith("New since then, to answer now:\n\nThe owner wrote: Third"));
});

/** A chat whose session is lost while it answers, its harness moved: nothing is owed, its turn was cut. */
async function cutMidAnswer(c: Chat) {
  await c.emit(c.old, { type: "turn-start", turnId: "third", interruptible: true });
  await c.emit(c.old, { type: "text", delta: "Counting." });
  await c.move(c.newRunner);
  await c.engine.reconcile(c.oldRunner, []);
  return second(c);
}

test("a chat lost in the middle of a turn, its harness moved, is told to go on after the conversation", async () => {
  const c = await chat();
  const { start } = await cutMidAnswer(c);
  expect(start.prompt).toContain("Counting.");
  expect(start.prompt.endsWith(`\n\n${RESUME_PROMPT}`)).toBe(true);
  expect(start).not.toHaveProperty("recap");
});

test("a message written while a fresh session's runner is away goes with its start, though nothing was owed when it was opened", async () => {
  const c = await chat();
  c.adapter.online = false;
  const { start } = await cutMidAnswer(c);
  await c.engine.sendChat(c.runId, "Third");
  c.adapter.online = true;
  await c.engine.reconcile(c.newRunner, []);
  const again = c.adapter.starts.at(-1)!.start;
  expect(again.sessionId).toBe(start.sessionId);
  await asksOnce(c, again, (prompt) => prompt.endsWith("New since then, to answer now:\n\nThe owner wrote: Third"));
});

test.each([false, true])("switching harness, model and effort keeps the same conversation and transcript (ended=%s)", async (ended) => {
  const c = await chat();
  const context = { ...c.context, engine: c.engine };
  const { id: harnessId } = await call(
    router.harnesses.create,
    { name: "Other Claude", kind: "claude-code", runnerId: c.newRunner, permissionMode: "default" },
    { context },
  );
  const run = (await context.db.select().from(runs).where(eq(runs.id, c.runId)))[0]!;
  const choice = { harnessId, model: "sonnet", effort: "high" } as const;
  if (ended) await finish(c);
  await call(router.runs.setChatSelection, { runId: c.runId, chatSelection: choice }, { context });
  const saved = await call(router.runs.get, { runId: c.runId }, { context });
  expect(saved.steps[0]?.chatSelection).toEqual(choice);
  expect(c.adapter.starts).toHaveLength(1);
  expect((await call(router.agents.get, { id: run.agentId! }, { context })).harnessId).toBe(run.snapshot!.harnessId);
  const oldToken = await c.token();
  await c.engine.sendChat(c.runId, "Third", undefined, [], ended);
  await freshOnNewRunner(c, "Third");
  expect(c.adapter.starts[1]!.harness).toMatchObject({ id: harnessId, model: "sonnet", effort: "high" });
  expect(await c.token()).not.toBe(oldToken);
  const fresh = await call(router.jobs.start, { triggerId: run.triggerId!, chatSelection: { harnessId, model: "opus", effort: "low" } }, { context });
  expect(fresh.runId).not.toBe(c.runId);
  expect(c.adapter.starts.at(-1)?.harness).toMatchObject({ id: harnessId, model: "opus", effort: "low" });
});

test("an unanswered delivery from a retired session allows the conversation to change harness", async () => {
  const c = await chat();
  const step = await c.chatStep();
  await c.context.db.insert(questions).values({
    id: "q_retired",
    runId: c.runId,
    stepRunId: step.id,
    sessionId: "ses_retired",
    runnerQuestionId: "rq_1",
    placement: "notifications",
    kind: "question",
    status: "answered",
    payload: { kind: "confirm-outputs", values: {} },
  });
  const choice = { harnessId: step.harnessId!, model: "sonnet", effort: "high" } as const;
  await c.engine.setChatSelection(c.runId, choice, c.context.ownerId);
  expect((await c.chatStep()).chatSelection).toMatchObject(choice);
});

test("a chat says where its person switched model, between CLIs too: live and on every read, never for an effort alone", async () => {
  const c = await chat();
  const context = { ...c.context, engine: c.engine };
  const step = await c.chatStep();
  const codex = await call(
    router.harnesses.create,
    { name: "Codex", runnerId: c.oldRunner, kind: "codex", permissionMode: "default", model: "gpt-5.2" },
    { context },
  );
  const seen: RunEvent[] = [];
  onTestFinished(c.engine.events.subscribe(c.runId, (e) => seen.push(e)));
  const pick = (chatSelection: { harnessId: string; model: string | null; effort: "high" | "low" | null }) =>
    call(router.runs.setChatSelection, { runId: c.runId, chatSelection }, { context });
  await pick({ harnessId: step.harnessId!, model: "sonnet", effort: null });
  await pick({ harnessId: step.harnessId!, model: "sonnet", effort: "high" });
  await pick({ harnessId: codex.id, model: null, effort: null });
  // Another harness of the same name and model, on another runner: a switch all the same.
  const twin = await call(
    router.harnesses.create,
    { name: "Codex", runnerId: c.newRunner, kind: "codex", permissionMode: "default", model: "gpt-5.2" },
    { context },
  );
  await pick({ harnessId: twin.id, model: null, effort: null });
  const lines = [
    { kind: "switch", from: { harness: "Claude", model: "opus" }, to: { harness: "Claude", model: "sonnet" } },
    { kind: "switch", from: { harness: "Claude", model: "sonnet" }, to: { harness: "Codex", model: "gpt-5.2" } },
    { kind: "switch", from: { harness: "Codex", model: "gpt-5.2" }, to: { harness: "Codex", model: "gpt-5.2" } },
  ];
  const read = await call(router.runs.get, { runId: c.runId }, { context: c.context });
  expect(read.messages.filter((m) => m.role === "tool").map((m) => m.result)).toEqual(lines);
  expect(seen.flatMap((e) => (e.type === "message" && e.message.role === "tool" ? [e.message.result] : []))).toEqual(lines);
  // Never told to the session: only the next message goes, on the new choice.
  expect(c.adapter.sent.flat().join(" ")).not.toContain("switch");
});

test("conversation selection refuses a missing harness and a running turn", async () => {
  const c = await chat();
  const context = { ...c.context, engine: c.engine };
  const change = (harnessId: string) =>
    call(router.runs.setChatSelection, { runId: c.runId, chatSelection: { harnessId, model: "opus", effort: "high" } }, { context });
  const other = await personContext(c.context, "another", "member");
  await expect(
    call(
      router.runs.setChatSelection,
      { runId: c.runId, chatSelection: { harnessId: (await c.chatStep()).harnessId!, model: "sonnet", effort: null } },
      { context: { ...other, engine: c.engine } },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(change("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await c.emit(c.old, { type: "turn-start", turnId: "occupied", interruptible: true });
  await expect(change((await c.chatStep()).harnessId!)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(c.adapter.starts).toHaveLength(1);
});

const movedIn = (c: Chat, context: Awaited<ReturnType<typeof personContext>> = c.context) => call(router.runs.moved, { runId: c.runId }, { context });

test("a chat says its agent moved to another runner: at once when its session is over, after a pause while one goes on, and no longer once a message went there", async () => {
  const c = await chat();
  expect(await movedIn(c)).toBeNull();
  await c.move(c.newRunner);
  expect(await movedIn(c)).toEqual({ agent: "Writer", to: "runner", runner: "New", later: true });
  // Shared, its next message starts a new session, there, though this one is still open.
  await call(router.runs.share, { runId: c.runId, version: 0 }, { context: c.context });
  expect(await movedIn(c)).toEqual({ agent: "Writer", to: "runner", runner: "New", later: false });
  await finish(c);
  expect(await movedIn(c)).toEqual({ agent: "Writer", to: "runner", runner: "New", later: false });
  // Back where it was: nothing moved.
  await c.move(c.oldRunner);
  expect(await movedIn(c)).toBeNull();
  await c.move(c.newRunner);
  await c.engine.sendChat(c.runId, "Third");
  await freshOnNewRunner(c, "Third");
  expect(await movedIn(c)).toBeNull();
});

test("an open chat on its person's own subscription doesn't say it will move: it stays on that runner until they go on with it", async () => {
  const c = await chat();
  const placement = { kind: "personal", enrollmentId: "enr_1", actorId: c.context.ownerId } as const;
  await c.context.db
    .update(stepRuns)
    .set({ placement })
    .where(eq(stepRuns.id, (await c.chatStep()).id));
  await c.move(c.newRunner);
  expect(await movedIn(c)).toBeNull();
  // Shared, it would go on in a new session, there.
  expect(await machines(c)).toEqual(["Old", "→", "New"]);
  await finish(c);
  expect(await movedIn(c)).toEqual({ agent: "Writer", to: "runner", runner: "New", later: false });
  expect(await machines(c)).toEqual(["Old", "→", "New"]);
});

test("a chat whose harness its person picked themselves doesn't say its agent moved, and nobody else may ask", async () => {
  const c = await chat();
  await c.move(c.newRunner);
  await expect(movedIn(c, await personContext(c.context, "another", "manager"))).rejects.toMatchObject({ code: "NOT_FOUND" });
  const other = await call(
    router.harnesses.create,
    { name: "Mine", kind: "claude-code", permissionMode: "acceptEdits", runnerId: c.oldRunner },
    { context: c.context },
  );
  await c.engine.setChatSelection(c.runId, { harnessId: other.id, model: "opus", effort: null }, c.context.ownerId);
  expect(await movedIn(c)).toBeNull();
});

test("a finished workflow chat whose agent was given a harness elsewhere says so, since it goes on with that one", async () => {
  const c = await chat();
  const { context, engine } = c;
  const [{ agentId }] = (await context.db.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, c.runId))) as [{ agentId: string }];
  const flow = await call(router.workflows.create, { name: "Brief" }, { context });
  const field = { id: "n_chat", agentId, type: "chat" as const, label: "Brief", key: "brief", prompt: "" };
  await call(router.workflows.update, { id: flow.id, name: "Brief", def: { trigger: { type: "manual", field }, steps: [], edges: [] } }, { context });
  const runId = await engine.startRun(flow.id);
  const { sessionId } = c.adapter.starts.at(-1)!.start;
  await c.emit(sessionId, { type: "cli-session", cliSessionId: "cli_flow" });
  await c.emit(sessionId, { type: "text", delta: "What shall we build?" });
  await engine.stopRun(runId);
  expect(await movedIn({ ...c, runId })).toBeNull();
  const open = await engine.startRun(flow.id);
  expect(await machines(c, open)).toEqual(["Old", "→", "Old"]);
  const elsewhere = { name: "Other", kind: "claude-code", permissionMode: "default", runnerId: c.newRunner } as const;
  const other = await call(router.harnesses.create, elsewhere, { context });
  await call(router.agents.update, { id: agentId, name: "Writer", harnessId: other.id, systemPrompt: "Be brief." }, { context });
  expect(await movedIn({ ...c, runId })).toEqual({ agent: "Writer", to: "runner", runner: "New", later: false });
  // A Job's chat keeps the harness it was made with.
  expect(await movedIn(c)).toBeNull();
  expect(await machines(c, runId)).toEqual(["Old", "→", "New"]);
  // One still open too: sharing ends its session, and the next one takes its agent's harness.
  expect(await machines(c, open)).toEqual(["Old", "→", "New"]);
  expect(await movedIn({ ...c, runId: open })).toBeNull();
  await call(router.runs.share, { runId: open, version: 0 }, { context });
  expect(await movedIn({ ...c, runId: open })).toEqual({ agent: "Writer", to: "runner", runner: "New", later: false });
  // One whose start waits for a slot keeps the harness it queued on.
  const queued = {
    status: "pending",
    working: false,
    queuedAt: new Date(),
    queueClass: "person",
    pendingAction: { kind: "start" },
    sessionId: null,
    start: null,
  } as const;
  await context.db.update(stepRuns).set(queued).where(eq(stepRuns.runId, open));
  expect(await machines(c, open)).toEqual(["→", "Old"]);
  await context.db.update(stepRuns).set({ working: true, queuedAt: null, queueClass: null }).where(eq(stepRuns.runId, open));
  expect(await machines(c, open)).toEqual(["→", "Old"]);
  // Continued there, its person is told both machines.
  const starts = c.adapter.starts.length;
  await engine.sendChat(runId, "Go on", undefined, [], true);
  await vi.waitFor(() => expect(c.adapter.starts.length).toBeGreaterThan(starts));
  expect(await machines(c, runId)).toEqual(["New", "Old", "→", "New"]);
});

test("a chat on a cloud model says its address changed since its person's last message, or since the agent's own when they wrote none", async () => {
  const c = await chat();
  const { db } = c.context;
  const model = { type: "cloud", name: "Model", kind: "openai-compatible", model: "m", systemPrompt: "" } as const;
  const { id } = await call(router.harnesses.create, { ...model, baseUrl: "https://one.example.test/v1" }, { context: c.context });
  const picked = { harnessId: id, model: "m", effort: null };
  await c.engine.setChatSelection(c.runId, picked, c.context.ownerId);
  expect(await machines(c)).toEqual(["Old", "→", undefined]);
  await db.update(stepRuns).set({ chatSelection: null }).where(eq(stepRuns.runId, c.runId));
  const step = await c.chatStep();
  await db
    .update(stepRuns)
    .set({ harnessId: id, harness: { id, type: "cloud", kind: "openai-compatible" } })
    .where(eq(stepRuns.id, step.id));
  expect(await movedIn(c)).toBeNull();
  await call(router.harnesses.update, { ...model, id, baseUrl: "https://two.example.test/v1" }, { context: c.context });
  expect(await movedIn(c)).toEqual({ agent: "Writer", to: "address" });
  // What the agent writes while its turn goes on doesn't hide it.
  await db.insert(messages).values({ id: "msg_after", runId: c.runId, stepRunId: step.id, role: "assistant", text: "Still at it." });
  expect(await movedIn(c)).toMatchObject({ to: "address" });
  await db.delete(messages).where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user")));
  expect(await movedIn(c)).toBeNull();
  await db.delete(messages).where(eq(messages.id, "msg_after"));
  expect(await movedIn(c)).toMatchObject({ to: "address" });
});
