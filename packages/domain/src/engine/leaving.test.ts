import { call } from "@orpc/server";
import type { HarnessEvent } from "@dispand/runner-protocol";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { withIdentity } from "../auth.ts";
import { REQUEST_APPROVAL } from "../cloud/builtins.ts";
import { forced } from "../db/test-support.ts";
import {
  agentConsults,
  agents,
  audit,
  chatQueue,
  eventFires,
  events,
  organizationMembers,
  proposals,
  questions,
  roots,
  runs,
  stepRuns,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { Engine } from "./engine.ts";
import { STOPPED } from "./errors.ts";
import { newRoot, pause, ROOT_STOPPED } from "./roots.ts";
import { Scheduler } from "./scheduler.ts";
import { FakeAdapter } from "./test-support.ts";
import { purgeArchivedPeople } from "../workspace/purge.ts";

// What someone who may no longer open the workspace leaves there: their conversations end, and nothing waits for them.

/** Bo, a member, and two agents of the owner's: Asker, which people chat with and which may consult Expert. */
async function setup() {
  const context = await ownerContext();
  const { db, workspaceId, organizationId } = context;
  const bo = await personContext(context, "user_bo", "member");
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = (name: string) => call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "" }, { context });
  const asker = await agent("Asker");
  const expert = await agent("Expert");
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, asker.id));
  await db.insert(agentConsults).values({ agentId: asker.id, consultedId: expert.id });
  const manual = (agentId: string, placement: "chat" | "button") =>
    call(router.triggers.create, { agentId, name: placement, instructions: "Go.", config: { kind: "manual", placement } }, { context });
  const chat = await manual(asker.id, "chat");
  const button = await manual(asker.id, "button");
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(db, engine);
  let seq = 0;
  const emit = (sessionId: string, event: HarnessEvent) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const run = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0];
  const stepOf = async (runId: string) =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)))
    )[0]!;
  const sessionOf = (runId: string) =>
    vi.waitFor(async () => {
      const { sessionId } = await stepOf(runId);
      if (!sessionId || !adapter.starts.some((s) => s.start.sessionId === sessionId)) throw new Error("not started");
      return sessionId;
    });
  const start = async (triggerId: string, ownerId: string) => {
    const runId = await engine.startJob(triggerId, ownerId);
    return { runId, sessionId: await sessionOf(runId) };
  };
  let asked = 0;
  const ask = async (sessionId: string, payload: Extract<HarnessEvent, { type: "question" }>["payload"]) => {
    const questionId = `rq${++asked}`;
    await emit(sessionId, { type: "question", questionId, payload });
    return (await db.select().from(questions).where(eq(questions.runnerQuestionId, questionId)))[0]!;
  };
  const question = async (id: string) => (await db.select().from(questions).where(eq(questions.id, id)))[0];
  /** Bo's chat, in the middle of a turn: it consults Expert, whose Job asks approval of a proposal, and a message waits. */
  const inTheMiddle = async () => {
    const asking = await start(chat.id, bo.ownerId);
    const consult = await ask(asking.sessionId, { kind: "consult", agentId: expert.id, question: "Which plan?" });
    const consulted = await vi.waitFor(async () => {
      const id = (await question(consult.id))?.consultRunId;
      if (!id) throw new Error("no consulted Job yet");
      return id;
    });
    await db.insert(proposals).values({ id: "prop_1", runId: consulted, agentId: expert.id, items: [] });
    const approval = await ask(await sessionOf(consulted), {
      kind: "permission",
      toolName: REQUEST_APPROVAL,
      input: { proposal: "prop_1" },
      canAlwaysAllow: false,
    });
    expect(approval).toMatchObject({ status: "pending", addresseeId: bo.ownerId, proposalId: "prop_1" });
    await emit(asking.sessionId, { type: "turn-start", turnId: "turn_1", interruptible: true });
    await engine.sendChat(asking.runId, "And then?");
    expect(await db.select({ state: chatQueue.state }).from(chatQueue)).toEqual([{ state: "pending" }]);
    return { ...asking, consult, consulted, approval };
  };
  /** The organization's owner, in its settings. */
  const orgOwner = { ...context, headers: new Headers([...context.headers, [ORGANIZATION_HEADER, organizationId]]) };
  const archive = () => call(router.organization.archiveMember, { userId: bo.ownerId }, { context: orgOwner });
  const reasons = async () =>
    (await db.select().from(audit).where(eq(audit.action, "job.failed")).orderBy(asc(audit.jobId))).map((r) => [
      r.jobId,
      (r.details as { reason?: string }).reason,
    ]);
  /** A root paused at its checkpoint by `runId`, its Approval asked. */
  const pausedBy = async (runId: string) => {
    const [root] = await db
      .select()
      .from(roots)
      .where(eq(roots.id, (await run(runId))!.rootId!));
    return { rootId: root!.id, approvalId: await db.transaction((tx) => pause(tx, root!, runId)) };
  };
  const pendingOf = (rootId: string) =>
    db
      .select()
      .from(questions)
      .where(and(eq(questions.rootId, rootId), eq(questions.status, "pending")));
  return {
    context,
    orgOwner,
    db,
    workspaceId,
    organizationId,
    bo,
    asker,
    expert,
    chat,
    button,
    harness,
    adapter,
    engine,
    scheduler,
    run,
    start,
    question,
    inTheMiddle,
    archive,
    reasons,
    pausedBy,
    pendingOf,
  };
}

test.each([
  ["archived", (s) => s.archive()],
  [
    "removed from the workspace",
    (s) => call(router.workspace.removePerson, { organizationId: s.organizationId, workspaceId: s.workspaceId, userId: s.bo.ownerId }, { context: s.context }),
  ],
  ["out of the organization", (s) => s.db.delete(organizationMembers).where(eq(organizationMembers.userId, s.bo.ownerId))],
] satisfies [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][])(
  "someone %s: their chat stops in the middle of its turn, with its questions, its queue, whom it consulted and the proposal behind",
  async (_, leave) => {
    const s = await setup();
    const left = await s.inTheMiddle();
    // The workspace's: a Job Bo started by a button, and the owner's chat.
    const job = await s.start(s.button.id, s.bo.ownerId);
    const other = await s.start(s.chat.id, s.context.ownerId);
    await s.scheduler.tick();
    expect(await s.run(left.runId)).toMatchObject({ status: "waiting" });

    await leave(s);
    await s.scheduler.tick();
    expect(await s.run(left.runId)).toMatchObject({ status: "failed", error: STOPPED });
    expect(await s.run(left.consulted)).toMatchObject({ status: "failed", error: STOPPED });
    expect(await s.question(left.consult.id)).toMatchObject({ status: "expired" });
    // Ended, never passed on to anyone else.
    expect(await s.question(left.approval.id)).toMatchObject({ status: "expired", addresseeId: s.bo.ownerId });
    expect(await s.db.select({ status: proposals.status, questionId: proposals.questionId }).from(proposals)).toEqual([{ status: "draft", questionId: null }]);
    expect(await s.db.select({ state: chatQueue.state }).from(chatQueue)).toEqual([{ state: "failed" }]);
    await vi.waitFor(() => expect(s.adapter.stops).toContain(left.sessionId));
    expect((await s.reasons()).sort()).toEqual([left.runId, left.consulted].sort().map((id) => [id, "stopped-left"]));
    expect(await s.run(job.runId)).toMatchObject({ status: "running" });
    expect(await s.run(other.runId)).toMatchObject({ status: "running" });
  },
);

test("someone back from the archive goes on in their chat", async () => {
  const s = await setup();
  const { runId } = await s.start(s.chat.id, s.bo.ownerId);
  await s.archive();
  await s.scheduler.tick();
  expect(await s.run(runId)).toMatchObject({ status: "failed" });
  await call(router.organization.restoreMember, { userId: s.bo.ownerId }, { context: s.orgOwner });
  await s.db.insert(workspaceMembers).values({ workspaceId: s.workspaceId, userId: s.bo.ownerId, role: "member" });
  await s.engine.sendChat(runId, "I'm back", undefined, [], true);
  await s.scheduler.tick();
  expect(await s.run(runId)).toMatchObject({ status: "running", error: null });
});

test("someone back once the pass has listed their chat, before it ends it, keeps it going", async () => {
  const s = await setup();
  const { runId } = await s.start(s.chat.id, s.bo.ownerId);
  // On Better Auth's database, as the product archives: the domain's may be a login that can't change a person.
  const setArchived = (archivedAt: Date | null) =>
    withIdentity(
      s.context,
      async (authTx) => void (await authTx.update(user).set({ archivedAt }).where(eq(user.id, s.bo.ownerId))),
      async () => {},
    );
  await setArchived(new Date());
  const pass = s.engine as unknown as { endConversation(id: string): Promise<void> };
  const end = pass.endConversation.bind(pass);
  const reached = vi.spyOn(pass, "endConversation").mockImplementationOnce(async (id) => {
    await setArchived(null);
    await end(id);
  });
  await s.scheduler.tick();
  expect(reached).toHaveBeenCalledExactlyOnceWith(runId);
  expect(await s.run(runId)).toMatchObject({ status: "running" });
});

test("a conversation someone shared stops too when they leave, and stays readable", async () => {
  const s = await setup();
  const left = await s.inTheMiddle();
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, left.runId));
  await s.archive();
  await s.scheduler.tick();
  expect(await s.question(left.approval.id)).toMatchObject({ status: "expired" });
  for (const runId of [left.runId, left.consulted])
    expect(await call(router.runs.get, { runId }, { context: s.context })).toMatchObject({ run: { status: "failed", error: STOPPED } });
});

test("an Approval with no deadline that waits in a conversation that is over ends too, with its proposal", async () => {
  const s = await setup();
  const left = await s.inTheMiddle();
  await s.db.update(runs).set({ status: "succeeded" }).where(eq(runs.conversationId, left.runId));
  await s.db.update(stepRuns).set({ status: "succeeded" });
  await s.scheduler.tick();
  expect(await s.question(left.approval.id)).toMatchObject({ status: "pending", answerBy: null });
  await s.archive();
  await s.scheduler.tick();
  expect(await s.question(left.approval.id)).toMatchObject({ status: "expired" });
  expect(await s.db.select({ status: proposals.status }).from(proposals)).toEqual([{ status: "draft" }]);
  expect(await s.run(left.runId)).toMatchObject({ status: "succeeded" });
  expect(await s.reasons()).toEqual([]);
});

test("a turn still under way in a conversation that is over is stopped too", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.start(s.chat.id, s.bo.ownerId);
  await s.db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
  await s.scheduler.tick();
  expect(s.adapter.stops).not.toContain(sessionId);
  await s.archive();
  await s.scheduler.tick();
  expect(await s.db.select({ status: stepRuns.status, error: stepRuns.error }).from(stepRuns).where(eq(stepRuns.runId, runId))).toEqual([
    { status: "failed", error: STOPPED },
  ]);
  await vi.waitFor(() => expect(s.adapter.stops).toContain(sessionId));
});

test("two passes at once stop a chat once", async () => {
  const s = await setup();
  const left = await s.inTheMiddle();
  await s.archive();
  const replica = new Engine(s.db, new FakeAdapter());
  onTestFinished(() => replica.stop());
  await Promise.all([s.engine.endLeft(), replica.endLeft()]);
  expect(await s.reasons()).toHaveLength(2);
  expect(
    await s.db
      .select()
      .from(audit)
      .where(and(eq(audit.action, "question.expired"), eq(audit.resourceId, left.approval.id))),
  ).toHaveLength(1);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("a pass waiting for a chat another pass is ending finds nothing left to end", async () => {
  const s = await setup();
  const left = await s.inTheMiddle();
  await s.archive();
  const results = await forced(
    s.db,
    (tx) => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, left.runId)).for("no key update"),
    () => s.engine.endLeft(),
    () => s.engine.endLeft(),
  );
  expect(results.filter((r) => r instanceof Error)).toEqual([]);
  expect(await s.reasons()).toHaveLength(2);
});

/** Bo's chat wrote what started a Job of the workspace: that Job is of the chat's root, which pauses and asks Bo in the chat. */
async function pausedChat(jobs: "with a Job left" | "with none") {
  const s = await setup();
  const { runId } = await s.start(s.chat.id, s.bo.ownerId);
  const rootId = await s.db.transaction((tx) => newRoot(tx, s.bo.ownerId, s.workspaceId, "chat", runId));
  const job = jobs === "with a Job left" ? (await s.start(s.button.id, s.context.ownerId)).runId : null;
  if (job) await s.db.update(runs).set({ rootId, ownerId: null }).where(eq(runs.id, job));
  await s.db.update(runs).set({ rootId }).where(eq(runs.id, runId));
  const { approvalId } = await s.pausedBy(runId);
  expect(await s.question(approvalId)).toMatchObject({ runId, placement: "chat", addresseeId: s.bo.ownerId });
  // A row a Job of the root wrote, which waits for the checkpoint with the Jobs it would start.
  await s.db.insert(events).values({
    id: "evt_held",
    ownerId: null,
    workspaceId: s.workspaceId,
    tableId: "t",
    rowId: "r",
    operation: "updated",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "job", runId },
    rootId,
  });
  await s.db.insert(eventFires).values({ id: "fire_held", eventId: "evt_held", triggerId: s.button.id, status: "deferred", createdAt: new Date() });
  return { ...s, runId, rootId, job, approvalId };
}

test.each(["with a Job left", "with none"] as const)(
  "deleting a person ends their conversations, and their open Approvals with them: a checkpoint whose conversation is already erased, %s, ends, and nobody is asked",
  async (jobs) => {
    const s = await pausedChat(jobs);
    await s.db.delete(user).where(eq(user.id, s.bo.ownerId));
    expect(await s.run(s.runId)).toBeUndefined();
    const replica = new Engine(s.db, new FakeAdapter());
    onTestFinished(() => replica.stop());
    await Promise.all([s.scheduler.tick(), replica.askCheckpointsAgain(), s.engine.askCheckpointsAgain()]);
    await s.scheduler.tick();
    expect(await s.pendingOf(s.rootId)).toEqual([]);
    expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "stopped" }]);
    if (s.job) expect(await s.run(s.job)).toMatchObject({ status: "failed" });
    const [held] = await s.db.select().from(events).where(eq(events.id, "evt_held"));
    expect(held!.processedAt).not.toBeNull();
    expect(await s.db.select({ status: eventFires.status, message: eventFires.message }).from(eventFires)).toEqual([
      { status: "stopped", message: ROOT_STOPPED },
    ]);
    const ended = await s.db.select().from(audit).where(eq(audit.action, "checkpoint.answered"));
    expect(ended).toMatchObject([{ actor: { type: "scheduler" }, resourceId: s.rootId, details: { decision: "withdrawn", jobs: s.job ? 1 : 0 } }]);
  },
);

test.each([
  ["private", null],
  ["open to the workspace", new Date()],
] as const)(
  "deleting a person ends their conversations, and their open Approvals with them: %s, before anything is erased, nobody else is asked and no yes resumes its Job",
  async (_, sharedAt) => {
    const s = await pausedChat("with a Job left");
    await s.db.update(runs).set({ sharedAt }).where(eq(runs.id, s.runId));
    // Past the organization's retention, and no longer in it, as the purge takes them; no pass ended anything yet.
    await s.db
      .update(user)
      .set({ archivedAt: new Date(Date.now() - 100 * 24 * 3600_000), archivedBy: s.organizationId })
      .where(eq(user.id, s.bo.ownerId));
    await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, s.bo.ownerId));
    await s.db.delete(organizationMembers).where(eq(organizationMembers.userId, s.bo.ownerId));
    // Until their conversations ended, and their open Approvals with them, nothing of theirs is erased.
    const ending = vi.spyOn(s.engine, "endLeft").mockResolvedValueOnce();
    expect(await purgeArchivedPeople(s, new Date())).toEqual({ purged: 0 });
    expect(await s.run(s.runId)).toMatchObject({ status: "running" });
    ending.mockRestore();
    expect(await purgeArchivedPeople(s, new Date())).toEqual({ purged: 1 });
    expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "stopped" }]);
    expect(await s.run(s.job!)).toMatchObject({ status: "failed" });
    if (sharedAt) expect(await s.run(s.runId)).toMatchObject({ status: "failed" });
    else expect(await s.run(s.runId)).toBeUndefined();
    const ended = await s.db.select().from(audit).where(eq(audit.action, "checkpoint.answered"));
    expect(ended).toMatchObject([{ resourceId: s.rootId, details: { decision: "withdrawn", jobs: 1 } }]);
    await s.engine.askCheckpointsAgain();
    await s.scheduler.tick();
    expect(await s.pendingOf(s.rootId)).toEqual([]);
  },
);

test.each([
  ["archived", (s) => s.archive()],
  ["removed from the workspace", (s) => s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, s.bo.ownerId))],
  [
    "gone, with the conversation open to the workspace",
    async (s) => (await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, s.runId)), s.archive()),
  ],
] satisfies [string, (s: Awaited<ReturnType<typeof pausedChat>>) => Promise<unknown>][])(
  "a conversation ends when its person leaves, and its open Approvals with it: its checkpoint, %s, goes to nobody else, and what its chain held stops",
  async (_, leave) => {
    const s = await pausedChat("with a Job left");
    await leave(s);
    // Until the pass ends it, nobody else is given it, and nobody else's answer counts.
    await s.engine.sweepEscalations(new Date());
    expect(await s.pendingOf(s.rootId)).toMatchObject([{ id: s.approvalId, addresseeId: s.bo.ownerId }]);
    await expect(s.engine.answer(s.approvalId, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId })).rejects.toThrow();
    expect(await call(router.questions.list, { status: "pending" }, { context: s.context })).toEqual([]);

    await s.scheduler.tick();
    expect(await s.run(s.runId)).toMatchObject({ status: "failed" });
    expect(await s.question(s.approvalId)).toMatchObject({ status: "expired", addresseeId: s.bo.ownerId });
    expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "stopped" }]);
    expect(await s.run(s.job!)).toMatchObject({ status: "failed" });
    expect(await s.db.select({ status: eventFires.status, message: eventFires.message }).from(eventFires)).toEqual([
      { status: "stopped", message: ROOT_STOPPED },
    ]);
    const ended = await s.db.select().from(audit).where(eq(audit.action, "checkpoint.answered"));
    expect(ended).toMatchObject([{ actor: { type: "scheduler" }, resourceId: s.rootId, details: { decision: "withdrawn", jobs: 1 } }]);
    // Nothing asks it again.
    await s.scheduler.tick();
    expect(await s.pendingOf(s.rootId)).toEqual([]);
  },
);

test("a conversation's checkpoint waiting on someone else still goes with its person: their answer is refused too", async () => {
  const s = await pausedChat("with a Job left");
  await s.db.update(questions).set({ ownerId: s.context.ownerId, addresseeId: s.context.ownerId }).where(eq(questions.id, s.approvalId));
  await s.archive();
  await expect(s.engine.answer(s.approvalId, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId })).rejects.toThrow();
  expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "paused" }]);
  await s.scheduler.tick();
  expect(await s.question(s.approvalId)).toMatchObject({ status: "expired" });
  expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "stopped" }]);
});

test("a conversation with Stem ends with its person too, and its checkpoint with it", async () => {
  const s = await pausedChat("with a Job left");
  const stem = await stemOf(s.bo, s.harness.id);
  await s.db.update(runs).set({ agentId: stem.agentId }).where(eq(runs.id, s.runId));
  await s.archive();
  await s.scheduler.tick();
  expect(await s.question(s.approvalId)).toMatchObject({ status: "expired", addresseeId: s.bo.ownerId });
  expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, s.rootId))).toEqual([{ state: "stopped" }]);
});

test("a Job that is no conversation keeps its hand-over: its person gone, its checkpoint is asked of whoever its questions go to now", async () => {
  const s = await setup();
  const { runId } = await s.start(s.button.id, s.bo.ownerId);
  const rootId = await s.db.transaction((tx) => newRoot(tx, s.bo.ownerId, s.workspaceId, "user", runId));
  await s.db.update(runs).set({ rootId }).where(eq(runs.id, runId));
  const { approvalId } = await s.pausedBy(runId);
  expect(await s.question(approvalId)).toMatchObject({ addresseeId: s.bo.ownerId });
  await s.archive();
  await s.scheduler.tick();
  expect(await s.run(runId)).toMatchObject({ status: "running" });
  expect(await s.pendingOf(rootId)).toMatchObject([{ id: approvalId, addresseeId: s.context.ownerId }]);
  await s.engine.answer(approvalId, { kind: "permission", decision: "allow" }, { type: "user", userId: s.context.ownerId });
  expect(await s.db.select({ state: roots.state }).from(roots).where(eq(roots.id, rootId))).toEqual([{ state: "going" }]);
});
