import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { closeDb, migrateDb, openDb } from "../db/client.ts";
import { migrateTo } from "../db/upgrade-fixture.ts";
import { audit, runs, triggers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { STOPPED } from "../engine/errors.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";

/** The owner's workspace with a shared agent, a manager (Max), two members (Mia, Bob), and an engine the procedures use. */
async function setup() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: base });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: base });
  const adapter = new FakeAdapter();
  const engine = new Engine(base.db, adapter);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const [max, mia, bob] = await Promise.all([
    personContext(context, "user_max", "manager"),
    personContext(context, "user_mia", "member"),
    personContext(context, "user_bob", "member"),
  ]);
  let n = 0;
  /** A finished run stored as `values` say: by default the owner's Job of the shared agent, failed by itself. */
  const run = async (values: Partial<typeof runs.$inferInsert> = {}) => {
    const id = `run_${++n}`;
    await context.db.insert(runs).values({
      id,
      workspaceId: context.workspaceId,
      ownerId: context.ownerId,
      source: "agent",
      agentId: agent.id,
      version: 1,
      status: "failed",
      error: "engine.fail.toolRestarted",
      finishedAt: new Date(Date.now() + n),
      ...values,
    });
    return id;
  };
  const count = (as: typeof context) => call(router.questions.count, undefined, { context: as });
  const failures = async (as: typeof context) => (await call(router.runs.failures, undefined, { context: as })).map((f) => f.id);
  const acknowledge = (as: typeof context, runId: string, earlier?: boolean) => call(router.runs.acknowledge, { runId, earlier }, { context: as });
  /** The shared agent's schedule trigger, of `ownerId`, and how its Jobs are stored: each of its fires is one source's. */
  const schedule = async (ownerId = context.ownerId) => {
    const id = `trigger_${++n}`;
    await context.db
      .insert(triggers)
      .values({ id, ownerId, agentId: agent.id, kind: "schedule", name: "Daily", config: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" } });
    return { ownerId, triggerId: id, trigger: { type: "schedule" as const, scheduledFor: "2026-11-29T08:00:00.000Z" } };
  };
  /** Fails `runId`'s launched step by itself, as a provider error does, and waits for the run to fail. */
  const fail = async (runId: string) => {
    const step = await launchedStep(context.db, runId);
    await vi.waitFor(() => expect(adapter.starts.some((x) => x.start.sessionId === step.sessionId)).toBe(true));
    await engine.onHarnessEvent(step.sessionId, { type: "error", message: "the model is gone" }, { runnerId, seq: 1 });
    await vi.waitFor(async () => expect((await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("failed"));
  };
  /** The owner's chat with the shared agent, failed by itself. */
  const failedChat = async () => {
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Talk", instructions: "Talk.", config: { kind: "manual", placement: "chat" } },
      { context },
    );
    const runId = await engine.startJob(trigger.id, context.ownerId);
    await fail(runId);
    return runId;
  };
  return { context, harness, agent, adapter, runnerId, max, mia, bob, run, count, failures, acknowledge, schedule, fail, failedChat };
}

test("a run that failed by itself needs its person, once, in the bell and the Inbox; a stopped, consulted, finished, acknowledged or someone else's doesn't", async () => {
  const s = await setup();
  // Two workspaces of the owner: each request names its own.
  const { a, b } = await secondWorkspace(s.context);
  const here = { ...s.context, headers: a.headers };
  const failed = await s.run();
  const workflowRun = await s.run({ source: "workflow", agentId: null });
  await s.run({ error: STOPPED });
  await s.run({ cause: { kind: "consult", questionId: "q_x", jobId: "run_x", depth: 1 } });
  await s.run({ status: "succeeded", error: null });
  await s.run({ failureAcknowledgedAt: new Date() });
  await s.run({ ownerId: "user_mia" });
  await s.run({ workspaceId: "ws_b", agentId: null });
  expect(await s.failures(here)).toEqual([workflowRun, failed]);
  expect(await s.count(here)).toEqual({ count: 2 });
  const [item, job] = await call(router.runs.failures, undefined, { context: here });
  expect(item).toMatchObject({ id: workflowRun, source: "workflow", error: "engine.fail.toolRestarted", workflow: null, agent: null });
  expect(job).toMatchObject({ agent: { id: s.agent.id, name: "Clerk" } });
  // Each workspace its own: the other one's failure needs them there.
  expect(await s.count({ ...s.context, headers: b.headers })).toEqual({ count: 1 });
  expect(await s.count(s.mia)).toEqual({ count: 1 });
});

test("its person acknowledges a failure once: it leaves the bell and the Inbox, stays failed, and one Audit row names them", async () => {
  const s = await setup();
  const id = await s.run();
  expect(await s.acknowledge(s.context, id)).toEqual({ acknowledged: true });
  expect(await s.count(s.context)).toEqual({ count: 0 });
  expect(await s.failures(s.context)).toEqual([]);
  const [row] = await s.context.db.select().from(runs).where(eq(runs.id, id));
  expect(row).toMatchObject({ status: "failed", error: "engine.fail.toolRestarted", failureAcknowledgedBy: s.context.ownerId });
  expect(row!.failureAcknowledgedAt).toBeInstanceOf(Date);
  // A second acknowledgement changes nothing.
  expect(await s.acknowledge(s.context, id)).toEqual({ acknowledged: false });
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.failureAcknowledged"), eq(audit.resourceId, id)));
  expect(rows).toMatchObject([{ actor: { type: "user", userId: s.context.ownerId }, jobId: id, resourceType: "job", workspaceId: s.context.workspaceId }]);
  // Nothing to acknowledge on a stopped run: it is left as it is.
  const stopped = await s.run({ error: STOPPED });
  expect(await s.acknowledge(s.context, stopped)).toEqual({ acknowledged: false });
  expect((await s.context.db.select().from(runs).where(eq(runs.id, stopped)))[0]!.failureAcknowledgedAt).toBeNull();
});

test("a manager acknowledges a member's shared Job; no member but its person, and nobody another person's private chat or workflow run", async () => {
  const s = await setup();
  const job = await s.run({ ownerId: "user_mia" });
  await expect(s.acknowledge(s.bob, job)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.acknowledge(s.max, job)).toEqual({ acknowledged: true });
  expect((await s.context.db.select().from(runs).where(eq(runs.id, job)))[0]).toMatchObject({ failureAcknowledgedBy: "user_max" });
  expect(await s.count(s.mia)).toEqual({ count: 0 });

  const { agentId } = await call(router.agents.ensureAssistant, { harnessId: s.harness.id }, { context: s.mia });
  const chat = await s.run({ ownerId: "user_mia", agentId });
  await s.context.db.update(runs).set({ conversationId: chat }).where(eq(runs.id, chat));
  const workflowRun = await s.run({ ownerId: "user_mia", source: "workflow", agentId: null });
  for (const as of [s.max, s.context]) for (const id of [chat, workflowRun]) await expect(s.acknowledge(as, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.count(s.mia)).toEqual({ count: 2 });
  for (const id of [chat, workflowRun]) expect(await s.acknowledge(s.mia, id)).toEqual({ acknowledged: true });
  expect(await s.count(s.mia)).toEqual({ count: 0 });
});

test("a member's private chat's failure is theirs alone to see to: no manager, colleague or organization's owner reads it", async () => {
  const s = await setup();
  const chat = await s.run({ ownerId: "user_mia" });
  await s.context.db.update(runs).set({ conversationId: chat }).where(eq(runs.id, chat));
  for (const as of [s.max, s.bob, s.context]) await expect(s.acknowledge(as, chat)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.count(s.mia)).toEqual({ count: 1 });
  expect(await s.acknowledge(s.mia, chat)).toEqual({ acknowledged: true });
});

test("a failure seen in its chat is acknowledged by its own person only, never by a manager looking on", async () => {
  const s = await setup();
  const job = await s.run({ ownerId: "user_mia" });
  const seen = (as: typeof s.context) => call(router.runs.acknowledge, { runId: job, seen: true }, { context: as });
  // A manager may acknowledge it by hand, yet seeing it leaves it to its person.
  for (const as of [s.max, s.bob]) await expect(seen(as)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.count(s.mia)).toEqual({ count: 1 });
  expect(await seen(s.mia)).toEqual({ acknowledged: true });
  expect(await s.count(s.mia)).toEqual({ count: 0 });
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.failureAcknowledged"), eq(audit.resourceId, job)));
  expect(rows).toMatchObject([{ actor: { type: "user", userId: "user_mia" }, jobId: job }]);
});

test("a Job that fails wakes its person's bell with no question changing, and so does their acknowledgement; another member's hears neither", async () => {
  const s = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const mine = await call(router.questions.stream, undefined, { context: s.context, signal: abort.signal });
  const theirs = await call(router.questions.stream, undefined, { context: s.mia, signal: abort.signal });
  expect((await mine.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  expect((await theirs.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  const heard = theirs.next();
  let theirsHeard = false;
  void heard.then(() => (theirsHeard = true));

  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  await s.fail(runId);
  expect((await mine.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
  await s.acknowledge(s.context, runId);
  expect((await mine.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(theirsHeard).toBe(false);
});

test("a chat that reopens after its failure was acknowledged needs its person again when it fails again", async () => {
  const s = await setup();
  const runId = await s.failedChat();
  await s.acknowledge(s.context, runId);
  await s.context.engine.sendChat(runId, "Try again.", undefined, [], true);
  expect((await s.context.db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({
    status: "running",
    failureAcknowledgedAt: null,
    failureAcknowledgedBy: null,
  });
});

test("reopening a failed chat tells its person's every tab at once: the bell counts it no more", async () => {
  const s = await setup();
  const runId = await s.failedChat();
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const stream = await call(router.questions.stream, undefined, { context: s.context, signal: abort.signal });
  expect((await stream.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
  // Reopened, unacknowledged: no question changes, yet the bell hears it and counts the failure no more.
  await s.context.engine.sendChat(runId, "Try again.", undefined, [], true);
  expect((await stream.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  expect(await s.failures(s.context)).toEqual([]);
});

test("the failures stored before Needs you are acknowledged by nobody on upgrade, so they don't all come at once", async () => {
  const db = await openDb("pglite://memory");
  onTestFinished(() => closeDb(db));
  await migrateTo(db, "0139_invitation_workspaces");
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('space', 'org')`);
  await db.execute(sql`insert into runs (id, workspace_id, version, status, created_at, finished_at) values
    ('failed', 'space', 1, 'failed', '2025-01-01', '2025-01-02'),
    ('done', 'space', 1, 'succeeded', '2025-01-01', '2025-01-02'),
    ('going', 'space', 1, 'running', '2025-01-01', null)`);
  await migrateDb(db);
  expect(await db.select({ id: runs.id, at: runs.failureAcknowledgedAt, by: runs.failureAcknowledgedBy }).from(runs).orderBy(runs.id)).toEqual([
    { id: "done", at: null, by: null },
    { id: "failed", at: new Date("2025-01-02T00:00:00Z"), by: null },
    { id: "going", at: null, by: null },
  ]);
});

test("an aborted bell stream stops hearing at once, even left at a yield", async () => {
  const s = await setup();
  const abort = new AbortController();
  const stream = await call(router.questions.stream, undefined, { context: s.context, signal: abort.signal });
  expect((await stream.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
  expect(s.context.engine.questionChanges.size).toBe(2);
  abort.abort();
  expect(s.context.engine.questionChanges.size).toBe(0);
});

test("a run's page reads who acknowledged its failure, and whether the reader may acknowledge it", async () => {
  const s = await setup();
  const job = await s.run({ ownerId: "user_mia" });
  const access = (as: typeof s.context, runId = job) => call(router.runs.access, { runId }, { context: as });
  expect(await access(s.mia)).toEqual({
    workspaceId: s.context.workspaceId,
    canManage: true,
    canStop: true,
    canContinueWait: true,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: true,
    rerun: { of: null, by: null, can: false },
    conversation: null,
    managersOnly: false,
  });
  expect(await access(s.max)).toMatchObject({ canManage: false, startedBy: "user_mia", acknowledged: null, canAcknowledge: true });
  expect(await access(s.bob)).toMatchObject({ canManage: false, acknowledged: null, canAcknowledge: false });
  await s.acknowledge(s.max, job);
  for (const as of [s.mia, s.max]) expect(await access(as)).toMatchObject({ acknowledged: { at: expect.any(Date), by: "user_max" }, canAcknowledge: false });
  // A member who only reads the Job doesn't see who saw to it.
  expect(await access(s.bob)).toMatchObject({ acknowledged: null, canAcknowledge: false });
  // Acknowledged on upgrade, or by a person deleted since: by nobody.
  const old = await s.run({ failureAcknowledgedAt: new Date("2026-01-01T00:00:00Z") });
  expect(await access(s.context, old)).toEqual({
    workspaceId: s.context.workspaceId,
    canManage: true,
    canStop: true,
    canContinueWait: true,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: { at: new Date("2026-01-01T00:00:00Z"), by: null },
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
    managersOnly: false,
  });
  // Nothing to see to on a run that didn't fail by itself, even one the upgrade marked.
  const stopped = await s.run({ error: STOPPED, failureAcknowledgedAt: new Date("2026-01-01T00:00:00Z") });
  expect(await access(s.context, stopped)).toEqual({
    workspaceId: s.context.workspaceId,
    canManage: true,
    canStop: true,
    canContinueWait: true,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: null,
    managersOnly: false,
  });
  // Seen to in the run's own workspace, whichever one the request names.
  const { a } = await secondWorkspace(s.context, "ws_other");
  const here = { ...s.context, headers: a.headers };
  const elsewhere = await s.run({ workspaceId: "ws_other", agentId: null });
  expect(await access(here, elsewhere)).toMatchObject({ workspaceId: "ws_other", canAcknowledge: true });
  expect(await s.acknowledge(here, elsewhere)).toEqual({ acknowledged: true });
});

test("repeated failures from one source are one item, with how many and the latest's details, counted once; its Acknowledge sees to them all and the next failure starts a new item", async () => {
  const s = await setup();
  const daily = await s.schedule();
  const first = await s.run(daily);
  const second = await s.run({ ...daily, error: "engine.fail.other" });
  const third = await s.run({ ...daily, error: "engine.fail.last" });
  // A Job started by hand is its own item.
  const alone = await s.run();
  const items = () => call(router.runs.failures, undefined, { context: s.context });
  expect(await items()).toMatchObject([
    { id: alone, count: 1 },
    { id: third, count: 3, error: "engine.fail.last", agent: { name: "Clerk" } },
  ]);
  expect(await s.count(s.context)).toEqual({ count: 2 });
  // On its page, one run only: the item counts one less.
  expect(await s.acknowledge(s.context, first)).toEqual({ acknowledged: true });
  expect(await items()).toMatchObject([
    { id: alone, count: 1 },
    { id: third, count: 2 },
  ]);
  // The item's Acknowledge: every failure it stands for, each with its own Audit row, as each run's Audit lists them.
  expect(await s.acknowledge(s.context, third, true)).toEqual({ acknowledged: true });
  expect(await s.failures(s.context)).toEqual([alone]);
  expect(await s.count(s.context)).toEqual({ count: 1 });
  const rows = await s.context.db.select({ jobId: audit.jobId }).from(audit).where(eq(audit.action, "job.failureAcknowledged"));
  expect(rows.map((r) => r.jobId).sort()).toEqual([first, second, third]);
  expect((await s.context.db.select().from(runs).where(eq(runs.id, second)))[0]).toMatchObject({ status: "failed", failureAcknowledgedBy: s.context.ownerId });
  // The same schedule fails again: a new item, of one.
  const fourth = await s.run(daily);
  expect(await items()).toMatchObject([
    { id: fourth, count: 1 },
    { id: alone, count: 1 },
  ]);
  expect(await s.count(s.context)).toEqual({ count: 2 });
});

test("an item's Acknowledge leaves a failure that came after the one it showed last, and sees to the rest even once that one was acknowledged on its page", async () => {
  const s = await setup();
  const daily = await s.schedule();
  await s.run(daily);
  const shown = await s.run(daily);
  // Fails while the Inbox shows `shown` as the item's latest.
  const after = await s.run(daily);
  expect(await s.acknowledge(s.context, shown, true)).toEqual({ acknowledged: true });
  expect(await call(router.runs.failures, undefined, { context: s.context })).toMatchObject([{ id: after, count: 1 }]);
  const latest = await s.run(daily);
  expect(await s.acknowledge(s.context, latest)).toEqual({ acknowledged: true });
  expect(await s.count(s.context)).toEqual({ count: 1 });
  expect(await s.acknowledge(s.context, latest, true)).toEqual({ acknowledged: true });
  expect(await s.count(s.context)).toEqual({ count: 0 });
  expect(await s.acknowledge(s.context, latest, true)).toEqual({ acknowledged: false });
});

test("an item is one person's: a manager sees to a member's from its latest Job, never another person's failures from the same trigger, and a plain member to none", async () => {
  const s = await setup();
  const daily = await s.schedule("user_mia");
  const [, latest] = [await s.run(daily), await s.run(daily)];
  // The owner's Job of the same trigger (say before it changed hands): another person's.
  const owners = await s.run({ ...daily, ownerId: s.context.ownerId });
  expect(await s.count(s.mia)).toEqual({ count: 1 });
  await expect(s.acknowledge(s.bob, latest, true)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.acknowledge(s.max, latest, true)).toEqual({ acknowledged: true });
  expect(await s.count(s.mia)).toEqual({ count: 0 });
  expect(await s.failures(s.context)).toEqual([owners]);
});

test("a workflow run's failure is its person's alone to see to: a manager and the owner, who read the run, neither acknowledge it nor are told who did", async () => {
  const s = await setup();
  const flow = await s.run({ ownerId: "user_mia", source: "workflow", agentId: null });
  for (const as of [s.max, s.context, s.bob]) {
    expect(await call(router.runs.access, { runId: flow }, { context: as })).toEqual({
      workspaceId: s.context.workspaceId,
      canManage: false,
      canStop: false,
      canContinueWait: false,
      takesContext: false,
      canAddContext: false,
      onSubscription: false,
      unreadContext: [],
      startedBy: "user_mia",
      acknowledged: null,
      canAcknowledge: false,
      rerun: { of: null, by: null, can: false },
      conversation: null,
      managersOnly: false,
    });
    for (const earlier of [false, true]) await expect(s.acknowledge(as, flow, earlier)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await s.failures(as)).toEqual([]);
  }
  expect(await s.failures(s.mia)).toEqual([flow]);
  expect(await s.acknowledge(s.mia, flow)).toEqual({ acknowledged: true });
  expect(await call(router.runs.access, { runId: flow }, { context: s.max })).toMatchObject({ acknowledged: null, canAcknowledge: false });
});
