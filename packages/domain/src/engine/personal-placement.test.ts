import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  attachments,
  audit,
  harnesses,
  type JobCause,
  messages,
  personalGrants,
  questions,
  runners,
  runs,
  stepRuns,
  subscriptionEnrollments,
  triggers,
  workspaceMembers,
  type RunTrigger,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { checkGrant, GRANT_TTL_MS, onGrantEnd, ownActor, personalSwitch } from "../runners/grants.ts";
import { attachmentPath, GRANT_ENDED, TEXT } from "@dispand/runner-protocol";
import { jobOfToken, jobTokenOf } from "../platform/token.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { endEnrollments, reportedSubscriptions } from "../runners/subscriptions.ts";
import { removeAssignments } from "../workspace/people.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { newId } from "../ids.ts";
import type { MessageRow, StepRow } from "./views.ts";
import { JOB_STEP } from "./job-def.ts";
import { MAY_HAVE_RUN } from "./answers.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

// Personal placement (`runners/grants.ts`): Mia enrolled her Codex subscription on the runner,
// which has no workspace model key.

afterEach(() => void (personalSwitch.on = true));

async function setup(limit = 2) {
  const context = await ownerContext();
  const mia = await personContext(context, "mia", "member");
  const { runnerId } = await runnerWithClis(context);
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "0.169.0", signedIn: true } } })
    .where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: limit }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const enroll = async (id: string) => {
    await context.db
      .insert(subscriptionEnrollments)
      .values({ id, workspaceId: context.workspaceId, runnerId, userId: "mia", harness: "codex", identity: `sha256:${"a".repeat(64)}` });
  };
  await enroll("enr_1");
  const adapter = new FakeAdapter();
  // With the workspace's secrets: its Jobs get their token.
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  /** A Job of `ownerId`, started by hand unless `firing` says otherwise; its run id once it went as far as it could. */
  const job = async (ownerId: string | null, firing: RunTrigger = { type: "manual" }) => {
    const cause = firing.type === "schedule" ? { kind: "schedule" as const, scheduledFor: firing.scheduledFor, depth: 0 } : { kind: "user" as const, depth: 0 };
    const runId = await context.db.transaction((tx) => engine.createJob(tx, { ownerId: ownerId, agentId: agent.id, triggerId: trigger.id, cause, firing }));
    await engine.continueRun(runId);
    return runId;
  };
  const step = async (runId: string) =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)))
    )[0]!;
  const startOf = (runId: string) => adapter.starts.find((s) => s.start.runKey.startsWith(`${runId}-`));
  let seq = 0;
  const finish = (runId: string) => engine.onHarnessEvent(startOf(runId)!.start.sessionId, { type: "result", text: "Done." }, { runnerId, seq: ++seq });
  const paused = async (runId: string) =>
    (
      await context.db
        .select({ details: audit.details })
        .from(audit)
        .where(and(eq(audit.jobId, runId), eq(audit.action, "job.paused")))
    ).map((r) => r.details);
  return { context, mia, runnerId, harness, adapter, engine, job, step, startOf, finish, enroll, paused };
}

test("the subscriber's own Job started by hand gets a grant on her enrollment, with a short ttl, and it ends with the action", async () => {
  const { context, runnerId, job, step, startOf, finish } = await setup();
  const ended: string[] = [];
  onTestFinished(onGrantEnd((_runner, grantId) => ended.push(grantId)));
  const runId = await job("mia");
  const { grant } = startOf(runId)!;
  expect(grant).toEqual({ id: expect.any(String), enrollmentId: "enr_1", ttlMs: GRANT_TTL_MS });
  expect(GRANT_TTL_MS).toBeLessThanOrEqual(10 * 60_000);
  // Never stored with the step: a resume gets a grant of its own.
  expect(await step(runId)).toMatchObject({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: "mia" } });
  expect((await step(runId)).start).not.toHaveProperty("grant");
  expect(
    await context.db.select({ stepRunId: personalGrants.stepRunId, runnerId: personalGrants.runnerId, actorId: personalGrants.actorId }).from(personalGrants),
  ).toEqual([{ stepRunId: (await step(runId)).id, runnerId, actorId: "mia" }]);
  const [issued] = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "job.grantIssued"));
  expect(issued?.details).toEqual({ grantId: grant!.id, enrollmentId: "enr_1", runnerId });
  await finish(runId);
  await vi.waitFor(async () => expect(await context.db.select().from(personalGrants)).toEqual([]));
  expect(ended).toEqual([grant!.id]);
});

test("a private copy of a colleague's agent runs on its maker's own subscription, never on the original owner's", async () => {
  const { context, mia, engine, job, step, startOf } = await setup();
  const [original] = await context.db.select().from(agents);
  const { id } = await call(router.agents.privateCopy, { id: original!.id, name: "Mine" }, { context: mia });
  // On Mia's runner: a runner runs only work its registrant may open (`holdsRun`), and her copy is hers alone.
  await context.db.update(runners).set({ ownerId: "mia" });
  const button = { kind: "manual" as const, placement: "button" as const };
  const { id: triggerId } = await call(router.triggers.create, { agentId: id, name: "Go", instructions: "Sort.", config: button }, { context: mia });
  const own = async () => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: { ...mia, engine } });
    await engine.idle();
    return runId;
  };
  const first = await own();
  expect(startOf(first)!.grant).toMatchObject({ enrollmentId: "enr_1" });
  expect(await step(first)).toMatchObject({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: "mia" } });
  // The original's owner's subscription there now, in place of hers: theirs serves them alone.
  await context.db.update(subscriptionEnrollments).set({ userId: context.ownerId });
  expect(startOf(await job(context.ownerId))!.grant).toMatchObject({ enrollmentId: "enr_1" });
  const second = await own();
  expect(startOf(second)).toBeUndefined();
  expect(await step(second)).toMatchObject({ status: "failed", placement: null });
});

test("a schedule's run from no schedule of hers, a run with a missing actor and a run whose actor lost access never get a grant", async () => {
  const { context, job, step, startOf, finish, paused } = await setup(1);
  // A Job marked as a schedule's, from a trigger that is no schedule of hers, runs on no subscription; with no workspace key it can't run at all.
  const scheduled = await job("mia", { type: "schedule", scheduledFor: "2026-11-11T09:00:00.000Z" });
  expect(startOf(scheduled)).toBeUndefined();
  expect(await step(scheduled)).toMatchObject({ status: "failed", placement: null });
  expect((await step(scheduled)).error).toContain("engine.fail.personalOnly");

  // Placed while queued, then its actor goes missing or loses access: each pauses when handed its slot.
  const first = await job("mia");
  const noActor = await job("mia");
  expect(await step(noActor)).toMatchObject({ status: "pending", placement: { kind: "personal", actorId: "mia" } });
  await context.db.update(runs).set({ ownerId: null }).where(eq(runs.id, noActor));
  await finish(first);
  await vi.waitFor(async () => expect(await paused(noActor)).toEqual([{ reason: "actor" }]));
  expect(startOf(noActor)).toBeUndefined();
  expect(await step(noActor)).toMatchObject({ working: false, pendingAction: { kind: "start" } });

  const blocker = await job("mia");
  const lostAccess = await job("mia");
  expect(await step(lostAccess)).toMatchObject({ status: "pending", placement: { kind: "personal" } });
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "mia"));
  await finish(blocker);
  await vi.waitFor(async () => expect(await paused(lostAccess)).toEqual([{ reason: "access" }]));
  expect(startOf(lostAccess)).toBeUndefined();
  expect(await context.db.select().from(personalGrants)).toEqual([]);
});

test("a queued action after re-enrollment pauses: the new enrollment inherits nothing", async () => {
  const { context, job, step, startOf, finish, enroll, paused } = await setup(1);
  const first = await job("mia");
  const queued = await job("mia");
  expect(await step(queued)).toMatchObject({ status: "pending", placement: { enrollmentId: "enr_1" } });
  await context.db.delete(subscriptionEnrollments);
  await enroll("enr_2");
  await finish(first);
  await vi.waitFor(async () => expect(await paused(queued)).toEqual([{ reason: "enrollment" }]));
  expect(startOf(queued)).toBeUndefined();
  // A Job authorized after the re-enrollment runs on the new one.
  const later = await job("mia");
  expect(startOf(later)?.grant).toMatchObject({ enrollmentId: "enr_2" });
});

test("an expired grant can't be renewed or reopened, and a runner can only check its own", async () => {
  const { context, runnerId, job, startOf } = await setup();
  const { grant } = startOf(await job("mia"))!;
  const before = (await context.db.select({ expiresAt: personalGrants.expiresAt }).from(personalGrants))[0]!.expiresAt;
  expect(await checkGrant(context.db, "run_other", grant!.id)).toBeNull();
  // Renewed only by repeating the checks: a fresh ttl.
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await checkGrant(context.db, runnerId, grant!.id)).toBe(GRANT_TTL_MS);
  expect((await context.db.select({ expiresAt: personalGrants.expiresAt }).from(personalGrants))[0]!.expiresAt.getTime()).toBeGreaterThan(before.getTime());
  await context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
  expect(await checkGrant(context.db, runnerId, grant!.id)).toBeNull();
  expect(await context.db.select().from(personalGrants)).toEqual([]);
  expect(await checkGrant(context.db, runnerId, grant!.id)).toBeNull();
});

test("the per-request check denies after revocation, and the runner is told the grant ended", async () => {
  const { context, mia, runnerId, job, startOf } = await setup();
  const ended: string[] = [];
  onTestFinished(onGrantEnd((_runner, grantId) => ended.push(grantId)));
  const a = startOf(await job("mia"))!.grant!;
  const b = startOf(await job("mia"))!.grant!;
  expect(await checkGrant(context.db, runnerId, a.id)).toBe(GRANT_TTL_MS);
  // Access lost, before any removal path ran: denied at the next request.
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "mia"));
  expect(await checkGrant(context.db, runnerId, a.id)).toBeNull();
  expect(ended).toEqual([a.id]);
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: "mia", role: "member" });
  // The subscriber revokes her enrollment: its grants end at once.
  expect(await checkGrant(context.db, runnerId, b.id)).toBe(GRANT_TTL_MS);
  await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: mia });
  expect(ended).toEqual([a.id, b.id]);
  expect(await checkGrant(context.db, runnerId, b.id)).toBeNull();
});

test("a runner with an enrollment and no workspace key is ready for its subscriber's own run, and not for anyone else's or a schedule's that isn't hers", async () => {
  const { context, runnerId, job, step, startOf } = await setup();
  expect(startOf(await job("mia"))?.grant).toBeDefined();
  for (const runId of [await job(context.ownerId), await job("mia", { type: "schedule", scheduledFor: "2026-11-11T09:00:00.000Z" })]) {
    expect(startOf(runId)).toBeUndefined();
    expect((await step(runId)).error).toContain("engine.fail.personalOnly");
  }
  // With a workspace key, everyone else's runs go on it, never on her subscription.
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "0.169.0", signedIn: true }, modelKeys: ["openai"] } })
    .where(eq(runners.id, runnerId));
  const owner = await job(context.ownerId);
  expect(startOf(owner)).toMatchObject({ grant: undefined });
  expect(await step(owner)).toMatchObject({ status: "running", placement: { kind: "workspace" } });
});

test("a personal chat's turn end retires its worker without failing it, and the next message resumes it on a grant of its own", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  const { runId, chat } = await startTalk({ context, mia, engine });
  await vi.waitFor(async () => expect((await chat())?.placement).toMatchObject({ kind: "personal", actorId: "mia" }));
  const sessionId = (await chat()).sessionId;
  const first = adapter.starts.find((s) => s.start.sessionId === sessionId)!;
  expect(first.grant).toBeDefined();
  let seq = 0;
  const on = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await on(first.start.sessionId, { type: "text", delta: "How can I help?" });
  await on(first.start.sessionId, { type: "turn-end" });
  // What the runner sends when the grant ends between turns: its session retired, its worker gone, no error.
  await on(first.start.sessionId, { type: "session-ended" });
  expect(await chat()).toMatchObject({ status: "running", error: null });
  expect(await context.db.select().from(personalGrants)).toEqual([]);
  // Her next message never goes to the retired session: it starts a fresh worker, on a new grant.
  const starts = adapter.starts.length;
  await call(router.runs.sendChat, { runId, text: "And the rest?" }, { context: { ...mia, engine } });
  await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
  expect(adapter.sent).toEqual([]);
  const next = adapter.starts.at(-1)!;
  expect(next.grant).toBeDefined();
  expect(next.grant!.id).not.toBe(first.grant!.id);
  expect(next.start.prompt).toContain("And the rest?");
  expect(
    await context.db
      .select({ reason: audit.details })
      .from(audit)
      .where(and(eq(audit.jobId, runId), eq(audit.action, "job.paused"))),
  ).toEqual([]);
});

test("a personal chat whose subscription needs a new sign-in pauses at once, keeps her message, and goes on once she signs in again", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true });
  const { runId, chat } = await startTalk({ context, mia, engine });
  // Nothing would serve it: no grant, no start, and why it waits.
  await vi.waitFor(async () => expect(await chat()).toMatchObject({ working: false, pendingAction: { paused: "signin" } }));
  expect(adapter.starts).toEqual([]);
  expect(await context.db.select().from(personalGrants)).toEqual([]);
  expect(
    (
      await context.db
        .select({ details: audit.details })
        .from(audit)
        .where(and(eq(audit.jobId, runId), eq(audit.action, "job.paused")))
    ).map((r) => r.details),
  ).toEqual([{ reason: "signin" }]);
  // Her runner says it serves again: it goes on by itself, every check run again.
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: false });
  const views: (string | null)[] = [];
  const events = (engine as unknown as { events: { publish: (runId: string, e: { type: string; step?: { paused?: string } }) => void } }).events;
  const publish = events.publish.bind(events);
  events.publish = (r, e) => {
    if (r === runId && e.type === "step") views.push(e.step?.paused ?? null);
    publish(r, e);
  };
  await engine.subscribed(runnerId);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  expect(adapter.starts[0]!.grant).toBeDefined();
  expect(adapter.starts[0]!.start.prompt).toContain("Help.");
  await engine.idle();
  // Its watchers no longer see it paused.
  expect(views.at(-1)).toBeNull();
});

test("a personal turn cut because its subscription needs a new sign-in pauses for that, never failing with the CLI's words", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  const { chat } = await startTalk({ context, mia, engine });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  const sessionId = adapter.starts[0]!.start.sessionId;
  let seq = 0;
  const on = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await on({ type: "turn-start", turnId: "t1", interruptible: true });
  // The runner reports the sign-in needed, and its relay ends the grant: the session stops with `GRANT_ENDED`.
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true });
  await on({ type: "error", message: GRANT_ENDED });
  await on({ type: "session-ended" });
  await vi.waitFor(async () => expect(await chat()).toMatchObject({ status: "running", error: null, pendingAction: { paused: "signin" } }));
  expect(adapter.starts).toHaveLength(1);
});

/** Her chat paused because her subscription needs a new sign-in, before anything started. */
async function pausedForSignIn() {
  const s = await setup();
  await s.context.db.update(subscriptionEnrollments).set({ signInNeeded: true });
  const talk = await startTalk(s);
  await vi.waitFor(async () => expect(await talk.chat()).toMatchObject({ pendingAction: { paused: "signin" } }));
  const enrolled = (id: string, userId = "mia", runnerId = s.runnerId) =>
    s.context.db
      .insert(subscriptionEnrollments)
      .values({ id, workspaceId: s.context.workspaceId, runnerId, userId, harness: "codex", identity: `sha256:${"b".repeat(64)}` });
  const moves = async () =>
    (
      await s.context.db
        .select({ actor: audit.actor, details: audit.details })
        .from(audit)
        .where(and(eq(audit.jobId, talk.runId), eq(audit.action, "job.subscriptionMoved")))
    ).map((r) => ({ actor: r.actor, ...r.details }));
  return { ...s, ...talk, enrolled, moves };
}

test("her new sign-in ends her enrollment; once she enrolls again, her paused chat moves to the new one and goes on by itself", async () => {
  const { context, runnerId, engine, adapter, chat, runId, enrolled, moves } = await pausedForSignIn();
  // The runner reports another sign-in: the enrollment ends, and nothing starts yet.
  await reportedSubscriptions(context.db, runnerId, [{ harness: "codex", identity: `sha256:${"b".repeat(64)}`, signInNeeded: false }]);
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
  await enrolled("enr_2");
  await engine.subscribed(runnerId);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  expect(adapter.starts[0]!.start.prompt).toContain("Help.");
  expect((await chat()).placement).toEqual({ kind: "personal", enrollmentId: "enr_2", actorId: "mia" });
  const [grant] = await context.db.select().from(personalGrants);
  expect(grant?.enrollmentId).toBe("enr_2");
  expect(await moves()).toEqual([{ actor: { type: "job", runId }, enrollmentId: "enr_2", runnerId }]);
});

test("after she stops using her subscription, enrolling again moves nothing until she continues it herself", async () => {
  const { mia, runnerId, engine, adapter, chat, runId, enrolled, moves } = await pausedForSignIn();
  await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: mia });
  await enrolled("enr_2");
  await engine.subscribed(runnerId);
  await vi.waitFor(async () => expect(await chat()).toMatchObject({ pendingAction: { paused: "enrollment" } }));
  await engine.idle();
  expect(adapter.starts).toEqual([]);
  expect((await chat()).placement).toEqual({ kind: "personal", enrollmentId: "enr_1", actorId: "mia" });
  // Her word: it moves to her new enrollment and goes on.
  await call(router.jobs.continueOnSubscription, { runId }, { context: { ...mia, engine } });
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
  expect((await chat()).placement).toEqual({ kind: "personal", enrollmentId: "enr_2", actorId: "mia" });
  expect(await moves()).toEqual([{ actor: { type: "user", userId: "mia" }, enrollmentId: "enr_2", runnerId }]);
});

test("a paused personal chat never moves to another person's enrollment, another runner's, nor the workspace's credential", async () => {
  const { context, mia, runnerId, engine, adapter, chat, runId, enrolled, moves } = await pausedForSignIn();
  await personContext(context, "noah", "member");
  const other = await runnerWithClis(context, "Laptop");
  await reportedSubscriptions(context.db, runnerId, [{ harness: "codex", identity: `sha256:${"b".repeat(64)}`, signInNeeded: false }]);
  // Noah enrolls on her runner, and she enrolls on another one.
  await enrolled("enr_noah", "noah");
  await enrolled("enr_other", "mia", other.runnerId);
  await engine.subscribed(runnerId);
  await engine.subscribed(other.runnerId);
  await expect(call(router.jobs.continueOnSubscription, { runId }, { context: { ...mia, engine } })).rejects.toMatchObject({ code: "CONFLICT" });
  await engine.idle();
  expect(adapter.starts).toEqual([]);
  expect((await chat()).placement).toMatchObject({ kind: "personal", enrollmentId: "enr_1", actorId: "mia" });
  expect(await context.db.select().from(personalGrants)).toEqual([]);
  expect(await moves()).toEqual([]);
});

test("two paths deciding one personal start at once issue one grant, the one its written start carries", async () => {
  const { context, runnerId, adapter, engine, job, step } = await setup();
  const handOver = (engine as unknown as { handOver(stepId: string): Promise<void> }).handOver.bind(engine);
  // Its runner away: its start is never written, and it is handed a slot to go again.
  adapter.online = false;
  const runId = await job("mia");
  const { id } = await step(runId);
  await context.db
    .update(stepRuns)
    .set({ working: true, pendingAction: { kind: "start" } })
    .where(eq(stepRuns.id, id));
  const issued = async () =>
    (
      await context.db
        .select()
        .from(audit)
        .where(and(eq(audit.jobId, runId), eq(audit.action, "job.grantIssued")))
    ).length;
  const before = await issued();
  // Back: its reconcile writes the start, and the hand-over decides on it while that write is under way.
  adapter.online = true;
  let write!: () => void;
  adapter.hold = new Promise<void>((resolve) => (write = resolve));
  const reconciled = engine.reconcile(runnerId, []);
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
  const handed = handOver(id);
  await vi.waitFor(async () => expect((await step(runId)).pendingAction).toBeNull());
  write();
  await reconciled;
  await handed;
  await engine.idle();
  expect(adapter.starts).toHaveLength(2);
  expect(await issued()).toBe(before + 1);
  expect(await context.db.select({ id: personalGrants.id }).from(personalGrants)).toEqual([{ id: adapter.starts[1]!.grant!.id }]);
});

test("a message she queued during a personal turn goes to a fresh worker after it, never the retiring one", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  const { runId, chat } = await startTalk({ context, mia, engine });
  await vi.waitFor(async () => expect((await chat())?.sessionId).toBeTruthy());
  const sessionId = (await chat()).sessionId!;
  let seq = 0;
  const on = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await on({ type: "turn-start", turnId: "t1", interruptible: true });
  await call(router.runs.sendChat, { runId, text: "Queued meanwhile" }, { context: { ...mia, engine } });
  const starts = adapter.starts.length;
  await on({ type: "turn-end", turnId: "t1" });
  await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
  expect(adapter.starts.at(-1)!.start.prompt).toContain("Queued meanwhile");
  expect(adapter.starts.at(-1)!.grant).toBeDefined();
  expect(adapter.sent).toEqual([]);
});

test("a message sent as her chat starts, that its first turn didn't take, goes to a fresh worker after that turn", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  const talk = await call(
    router.triggers.create,
    {
      agentId: (await context.db.select({ id: agents.id }).from(agents))[0]!.id,
      name: "Talk",
      instructions: "Help.",
      config: { kind: "manual", placement: "chat" },
    },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: talk.id }, { context: { ...mia, engine } });
  await call(router.runs.sendChat, { runId, text: "Sent at once" }, { context: { ...mia, engine } });
  const chat = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((r) => r.start?.interactive)!;
  await vi.waitFor(async () => expect((await chat())?.startDeliveredAt).toBeTruthy());
  const sessionId = (await chat()).sessionId!;
  let seq = 0;
  const on = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  // The first turn answers the start's own prompt, and ends without taking the message.
  await on({ type: "turn-start", turnId: "t1", interruptible: true });
  const starts = adapter.starts.length;
  const sent = adapter.sent.length;
  await on({ type: "turn-end", turnId: "t1" });
  await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
  expect(adapter.starts.at(-1)!.start.prompt).toContain("Sent at once");
  expect(adapter.starts.at(-1)!.grant).toBeDefined();
  expect(adapter.sent.length).toBe(sent);
});

/** Her personal chat on `kind`, started and its start delivered; `event` reports an event of its current worker. */
async function personalChat(kind: "codex" | "claude-code") {
  const s = await setup();
  if (kind === "claude-code") {
    await s.context.db.update(harnesses).set({ kind }).where(eq(harnesses.id, s.harness.id));
    await s.context.db.update(subscriptionEnrollments).set({ harness: kind });
  }
  const talk = await call(
    router.triggers.create,
    {
      agentId: (await s.context.db.select({ id: agents.id }).from(agents))[0]!.id,
      name: "Talk",
      instructions: "Help.",
      config: { kind: "manual", placement: "chat" },
    },
    { context: s.context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: talk.id }, { context: { ...s.mia, engine: s.engine } });
  const chat = async () => (await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((r) => r.start?.interactive)!;
  await vi.waitFor(async () => expect((await chat())?.startDeliveredAt).toBeTruthy());
  let seq = 0;
  const event = async (e: Parameters<Engine["onHarnessEvent"]>[1]) =>
    s.engine.onHarnessEvent((await chat()).sessionId!, e, { runnerId: s.runnerId, seq: ++seq });
  return { ...s, runId, chat, event };
}

test("a model change on a personal chat cannot switch to the workspace key after revocation", async () => {
  const { context, mia, runnerId, harness, engine, adapter, runId, event, chat } = await personalChat("codex");
  await event({ type: "turn-start", turnId: "first", interruptible: true });
  await event({ type: "text", delta: "First answer" });
  await event({ type: "turn-end", turnId: "first" });
  const first = await chat();
  await engine.setChatSelection(runId, { harnessId: harness.id, model: "another", effort: "high" }, mia.ownerId);
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "0.169.0", signedIn: true }, modelKeys: ["openai"] } })
    .where(eq(runners.id, runnerId));
  await context.db.transaction((tx) => endEnrollments(tx, eq(subscriptionEnrollments.id, "enr_1"), "replaced", "mia"));
  await engine.sendChat(runId, "Continue");
  expect((await context.db.select().from(stepRuns).where(eq(stepRuns.id, first.id)))[0]?.placement).toEqual(first.placement);
  expect(adapter.starts).toHaveLength(1);
});

test.each(["codex", "claude-code"] as const)(
  "a message owed to her %s chat isn't written to the worker whose one turn ended: the next worker's start carries it",
  async (kind) => {
    const { context, mia, engine, adapter, runId, chat, event } = await personalChat(kind);
    const sent = adapter.sent.length;
    const sessionId = (await chat()).sessionId!;
    await event({ type: "turn-start", turnId: "t1", interruptible: true });
    // Owed while that turn runs, and asked for by no pass but the stale one below.
    await context.db
      .insert(messages)
      .values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: (await chat()).id, role: "user", text: "Sent at once" });
    const starts = adapter.starts.length;
    // A pass already in the session's write turn when that turn ends (the start's own follow-up, late under real
    // concurrency): it writes once the turn's end gave the slot back and `wake` took one for the owed message.
    const internals = (
      engine as unknown as {
        delivery: {
          inTurn(sessionId: string, write: () => Promise<unknown>): Promise<unknown>;
          writeMessage(step: StepRow, message: MessageRow): Promise<boolean>;
        };
      }
    ).delivery;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const stale = internals.inTurn(sessionId, async () => {
      await released;
      const step = await chat();
      const [message] = await context.db
        .select()
        .from(messages)
        .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user")));
      return internals.writeMessage(step, message!);
    });
    // Not awaited yet: its fresh worker's resume waits in the write turn behind the stale pass.
    const ended = event({ type: "turn-end", turnId: "t1" });
    await vi.waitFor(async () => expect(await chat()).toMatchObject({ working: true, turnStatus: "idle" }));
    release();
    await stale;
    await ended;
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    expect(adapter.starts.at(-1)!.start.prompt).toContain("Sent at once");
    expect(adapter.starts.at(-1)!.grant).toBeDefined();
    expect(adapter.sent.length).toBe(sent);
  },
);

test.each([
  ["codex", "an attachment"],
  ["claude-code", "an attachment"],
  ["codex", "more text than a start holds"],
  ["claude-code", "more text than a start holds"],
] as const)(
  "%s: a personal chat's message with %s reaches a fresh worker, its start carrying what it holds, and no worker starts once nothing is owed",
  async (kind, what) => {
    const { context, mia, engine, adapter, runId, chat, event } = await personalChat(kind);
    const turn = async (turnId: string) => {
      await event({ type: "turn-start", turnId, interruptible: true });
      await event({ type: "turn-end", turnId });
      await engine.idle();
    };
    // Its first worker's turn ended with its grant: the chat is idle.
    await turn("t1");
    const step = await chat();
    const startsBefore = adapter.starts.length;
    const sentBefore = adapter.sent.length;
    if (what === "an attachment") {
      await context.db
        .insert(attachments)
        .values({ id: "att_1", workspaceId: context.workspaceId, ownerId: mia.ownerId, name: "a.png", mime: "image/png", size: 10, image: true });
      await call(router.runs.sendChat, { runId, text: "Look at this", attachmentIds: ["att_1"] }, { context: { ...mia, engine } });
    } else {
      // Two long messages owed together, then a short one: the start holds the first only.
      for (const text of ["a".repeat(100_000), "b".repeat(100_000)])
        await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: step.id, role: "user", text });
      await call(router.runs.sendChat, { runId, text: "Look at this" }, { context: { ...mia, engine } });
    }
    await engine.idle();
    const owed = async () =>
      (
        await context.db
          .select({ deliveredAt: messages.deliveredAt })
          .from(messages)
          .where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user")))
      ).filter((m) => !m.deliveredAt);
    if (what === "an attachment") {
      // Its fresh worker's start carries it (protocol 44): its words name the file's path, its file goes with them, nothing follows.
      expect(adapter.starts).toHaveLength(startsBefore + 1);
      expect(adapter.starts.at(-1)!.start.files).toEqual([{ attachmentId: "att_1", path: attachmentPath("att_1", "a.png") }]);
      expect(adapter.starts.at(-1)!.start.prompt).toContain(`The owner wrote: Look at this\n\nFiles attached to this message`);
      expect(adapter.starts.at(-1)!.start.prompt).toContain(`- ${attachmentPath("att_1", "a.png")} (attached as “a.png”)`);
      expect(adapter.sent).toHaveLength(sentBefore);
      expect(await owed()).toEqual([]);
    }
    // Each fresh worker, on a grant of its own, takes something owed (what its start couldn't carry follows it before
    // its turn; a Codex worker takes one input): everything is delivered within as many workers as messages.
    for (let i = 0; i < 3 && (await owed()).length; i++) await turn(`w${i}`);
    expect(await owed()).toEqual([]);
    expect(adapter.starts.slice(1).every((s) => s.grant)).toBe(true);
    expect(adapter.starts.length - 1).toBeLessThanOrEqual(what === "an attachment" ? 1 : 3);
    // Nothing owed: no turn's end starts another worker.
    const starts = adapter.starts.length;
    const sent = adapter.sent.length;
    for (const t of ["x1", "x2"]) await turn(t);
    expect(adapter.starts).toHaveLength(starts);
    expect(adapter.sent).toHaveLength(sent);
  },
);

/** Her chat Job, "Talk" (on her subscription, as her harness's Jobs are): its run, and its chat step as it is now. */
async function startTalk({ context, mia, engine }: Pick<Awaited<ReturnType<typeof setup>>, "context" | "mia" | "engine">) {
  const talk = await call(
    router.triggers.create,
    {
      agentId: (await context.db.select({ id: agents.id }).from(agents))[0]!.id,
      name: "Talk",
      instructions: "Help.",
      config: { kind: "manual", placement: "chat" },
    },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: talk.id }, { context: { ...mia, engine } });
  const chat = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((r) => r.start?.interactive)!;
  return { runId, chat };
}

/**
 * Her chat whose first worker's turn has ended (idle, its grant gone). From then on, each worker's turn starts as soon
 * as its start is handed over, the worst case: its CLI takes its prompt before anything can follow it.
 */
async function eagerChat(kind: "codex" | "claude-code", limit = 2) {
  const s = await setup(limit);
  const { context, mia, runnerId, engine, adapter, harness } = s;
  if (kind === "claude-code") {
    await context.db.update(harnesses).set({ kind }).where(eq(harnesses.id, harness.id));
    await context.db.update(subscriptionEnrollments).set({ harness: kind });
  }
  const { runId, chat } = await startTalk({ context, mia, engine });
  await vi.waitFor(async () => expect((await chat())?.startDeliveredAt).toBeTruthy());
  const sessionId = (await chat()).sessionId!;
  let seq = 0;
  const on = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await on(sessionId, { type: "turn-start", turnId: "t0", interruptible: true });
  await on(sessionId, { type: "turn-end", turnId: "t0" });
  await engine.idle();
  const turns: string[] = [];
  const start = adapter.start;
  adapter.start = async (...args) => {
    const written = await start(...args);
    const turnId = `w${turns.length}`;
    if (args[1].sessionId === sessionId) turns.push(turnId);
    await on(args[1].sessionId, { type: "turn-start", turnId, interruptible: true });
    return written;
  };
  /** Her chat's last worker's turn ends. */
  const end = async () => {
    await on(sessionId, { type: "turn-end", turnId: turns.at(-1)! });
    await engine.idle();
  };
  /** The last event again, as a runner replays one it saw no ack for. */
  const replay = () => engine.onHarnessEvent(sessionId, { type: "turn-end", turnId: turns.at(-1)! }, { runnerId, seq });
  return { ...s, runId, chat, on, end, replay };
}

test.each(["codex", "claude-code"] as const)(
  "%s: an attachment owed to her chat rides its fresh worker's start, even when that worker's turn starts at once: one worker, the file delivered",
  async (kind) => {
    const { context, mia, engine, adapter, runId, chat, end } = await eagerChat(kind);
    await context.db
      .insert(attachments)
      .values({ id: "att_1", workspaceId: context.workspaceId, ownerId: mia.ownerId, name: "a.png", mime: "image/png", size: 10, image: true });
    const starts = adapter.starts.length;
    const sent = adapter.sent.length;
    await call(router.runs.sendChat, { runId, text: "Look at this", attachmentIds: ["att_1"] }, { context: { ...mia, engine } });
    await engine.idle();
    // Before a start could carry a file, each of these turns' ends started another worker, and the file never went.
    for (let i = 0; i < 3; i++) await end();
    expect(adapter.starts.length - starts).toBe(1);
    expect(adapter.starts.at(-1)!.start.files).toEqual([{ attachmentId: "att_1", path: attachmentPath("att_1", "a.png") }]);
    expect(adapter.sent).toHaveLength(sent);
    const [message] = await context.db
      .select({ deliveredAt: messages.deliveredAt })
      .from(messages)
      .where(and(eq(messages.stepRunId, (await chat()).id), eq(messages.role, "user")));
    expect(message!.deliveredAt).not.toBeNull();
  },
);

test("a worker whose turn left owed the input it was started for is followed by no other for it, holding no slot, until she sends again", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const held = async () => (await t.metrics()).filter((m) => m.name === "dispand.personal.workers_held");
  const { context, mia, engine, adapter, runId, chat, on, end, replay, job, startOf } = await eagerChat("codex", 1);
  const handOver = (engine as unknown as { handOver(stepId: string): Promise<void> }).handOver.bind(engine);
  const { id } = await chat();
  // An input no start holds, as a stand-in for any input a start can't carry: it follows its fresh worker's start,
  // and that worker's turn starts first.
  await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: id, role: "user", text: "a".repeat(TEXT) });
  const starts = adapter.starts.length;
  await engine.deliver(id);
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts + 1);
  expect(await held()).toEqual([]);
  // Its turn's end starts no other worker for it, and gives its slot back.
  await end();
  expect(adapter.starts).toHaveLength(starts + 1);
  expect(await chat()).toMatchObject({ working: false, queuedAt: null });
  expect(await held()).toEqual([{ name: "dispand.personal.workers_held", attributes: {} }]);
  // Another Job takes the harness's one slot: asked again, or its event replayed, the chat neither starts nor queues.
  const other = await job("mia");
  await engine.idle();
  await engine.deliver(id);
  await replay();
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts + 2);
  expect(await chat()).toMatchObject({ working: false, queuedAt: null, pendingAction: null });
  // A slot handed to it (a queue's hand-over) goes back, and starts nothing.
  await on(startOf(other)!.start.sessionId, { type: "result", text: "Done." });
  await engine.idle();
  await context.db
    .update(stepRuns)
    .set({ working: true, pendingAction: { kind: "deliver" } })
    .where(eq(stepRuns.id, id));
  await handOver(id);
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts + 2);
  expect(await chat()).toMatchObject({ working: false, pendingAction: null });
  // Her new message starts one worker again.
  await call(router.runs.sendChat, { runId, text: "And now?" }, { context: { ...mia, engine } });
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts + 3);
  expect(adapter.starts.at(-1)!.start.sessionId).toBe((await chat()).sessionId);
});

test("a reconnect whose runner no longer lists a worker spent on the input it left owed starts no other for it", async () => {
  const { context, mia, engine, adapter, runId, runnerId, chat, end } = await eagerChat("codex");
  const { id } = await chat();
  // As above: an input its fresh worker's start can't carry, owed once that worker's turn has ended.
  await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: id, role: "user", text: "a".repeat(TEXT) });
  await engine.deliver(id);
  await engine.idle();
  const starts = adapter.starts.length;
  await end();
  // Its runner reconnects, the retired worker no longer listed: recorded lost, it would start another.
  await engine.reconcile(runnerId, []);
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts);
  expect(await chat()).toMatchObject({ turnStatus: "idle", working: false, queuedAt: null });
  // Her new message starts one.
  await call(router.runs.sendChat, { runId, text: "And now?" }, { context: { ...mia, engine } });
  await engine.idle();
  expect(adapter.starts).toHaveLength(starts + 1);
});

test("a message she steers into a worker's turn is new input: once that turn ends, a worker starts again for what it left owed", async () => {
  const { context, mia, engine, adapter, runId, chat, end } = await eagerChat("codex");
  const { id } = await chat();
  await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: id, role: "user", text: "a".repeat(TEXT) });
  await engine.deliver(id);
  await engine.idle();
  expect((await chat()).workerStartedFor).not.toBeNull();
  // Queued during that worker's turn, then sent into it.
  const { queuedId } = await engine.sendChat(runId, "Also this");
  await engine.steerQueued(runId, queuedId!);
  expect((await chat()).workerStartedFor).toBeNull();
  const starts = adapter.starts.length;
  await end();
  expect(adapter.starts).toHaveLength(starts + 1);
});

test.each(["its runner comes back without it", "its grant ends"] as const)(
  "a worker lost mid-turn (%s) resumes on a fresh one, though the input it was started for is still owed",
  async (how) => {
    const { context, mia, engine, adapter, runId, chat, runnerId, on } = await eagerChat("codex");
    const { id, sessionId } = await chat();
    await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: id, role: "user", text: "a".repeat(TEXT) });
    await engine.deliver(id);
    await engine.idle();
    // Its turn under way. Its grant ending stops it (`GRANT_ENDED`), its grant gone: its turn `unknown` is what resumes it.
    const starts = adapter.starts.length;
    if (how === "its runner comes back without it") await engine.reconcile(runnerId, []);
    else {
      await on(sessionId!, { type: "error", message: GRANT_ENDED });
      await on(sessionId!, { type: "session-ended" });
    }
    await engine.idle();
    expect(adapter.starts).toHaveLength(starts + 1);
  },
);

test("a worker whose start is written, its turn not begun, isn't held while it holds its grant: the input it was started for still follows it", async () => {
  const { context, mia, engine, adapter, runId, chat, runnerId, event } = await personalChat("claude-code");
  await event({ type: "turn-start", turnId: "t1", interruptible: true });
  await event({ type: "turn-end", turnId: "t1" });
  await engine.idle();
  const { id, sessionId } = await chat();
  const text = "a".repeat(TEXT);
  await context.db.insert(messages).values({ id: newId("msg"), ownerId: mia.ownerId, runId, stepRunId: id, role: "user", text });
  // Her message starts a fresh worker, whose start can't hold the first: both follow that start, which its runner
  // doesn't take at first.
  const send = adapter.send;
  adapter.send = async () => false;
  await call(router.runs.sendChat, { runId, text: "And this" }, { context: { ...mia, engine } });
  await engine.idle();
  expect(await chat()).toMatchObject({ turnStatus: "idle", working: true });
  adapter.send = send;
  // The chat's last event again, as a runner replays one it saw no ack for: what is owed goes to that worker.
  await engine.onHarnessEvent(sessionId!, { type: "turn-end", turnId: "t1" }, { runnerId, seq: (await chat()).eventSeq });
  await engine.idle();
  expect(adapter.sent).toEqual([
    [sessionId, text],
    [sessionId, "And this"],
  ]);
});

test("an answer her worker took in a finished turn stays settled, even when its worker is lost unannounced: the next message isn't paused", async () => {
  const { context, mia, runnerId, engine, adapter } = await setup();
  const { runId, chat } = await startTalk({ context, mia, engine });
  await vi.waitFor(async () => expect((await chat())?.sessionId).toBeTruthy());
  const sessionId = (await chat()).sessionId!;
  let seq = 0;
  const on = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await on({
    type: "question",
    questionId: "rq_done",
    payload: { kind: "choice", questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }] }] },
  });
  const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
  await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: { ...mia, engine } });
  await vi.waitFor(() => expect(adapter.answers.map(([, id]) => id)).toEqual(["rq_done"]));
  await on({ type: "turn-end" });
  const starts = adapter.starts.length;
  await call(router.runs.sendChat, { runId, text: "Next" }, { context: { ...mia, engine } });
  await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
  expect(adapter.starts.at(-1)!.grant).toBeDefined();
  expect(adapter.starts.at(-1)!.start.prompt).toContain("Next");
  expect(
    await context.db
      .select()
      .from(audit)
      .where(and(eq(audit.jobId, runId), eq(audit.action, "job.paused"))),
  ).toEqual([]);
});

test("a Claude Code subscription places its subscriber's own Job started by hand personally, as Codex's does", async () => {
  const { context, harness, job, step, startOf } = await setup();
  await context.db.update(harnesses).set({ kind: "claude-code" }).where(eq(harnesses.id, harness.id));
  await context.db.update(subscriptionEnrollments).set({ harness: "claude-code" });
  const runId = await job("mia");
  expect(startOf(runId)!.grant).toEqual({ id: expect.any(String), enrollmentId: "enr_1", ttlMs: GRANT_TTL_MS });
  expect(await step(runId)).toMatchObject({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: "mia" } });
  expect(await context.db.select({ actorId: personalGrants.actorId }).from(personalGrants)).toEqual([{ actorId: "mia" }]);
});

test("with the switch off, nothing is placed personally", async () => {
  personalSwitch.on = false;
  const { context, runnerId, job, step, startOf } = await setup();
  const runId = await job("mia");
  expect(startOf(runId)).toMatchObject({ grant: undefined });
  expect(await step(runId)).toMatchObject({ status: "running", placement: { kind: "workspace" } });
  expect(await context.db.select().from(personalGrants)).toEqual([]);
  // A step placed while it was on can't spend anything once it is off.
  await context.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "enr_1", actorId: "mia" } })
    .where(eq(stepRuns.runId, runId));
  await context.db.insert(personalGrants).values({
    id: "grant_x",
    workspaceId: context.workspaceId,
    stepRunId: (await step(runId)).id,
    runnerId,
    enrollmentId: "enr_1",
    actorId: "mia",
    expiresAt: new Date(Date.now() + 60_000),
  });
  expect(await checkGrant(context.db, runnerId, "grant_x")).toBeNull();
});

test("another person's answer doesn't continue the subscriber's action: it pauses, delivered or carried by a resume", async () => {
  const { context, runnerId, adapter, engine, job, step, startOf, paused } = await setup();
  const { answers } = adapter;
  const choice = {
    kind: "choice" as const,
    questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }] }],
  };
  let seq = 100;
  const ask = async (runId: string, rq: string) => {
    await engine.onHarnessEvent(startOf(runId)!.start.sessionId, { type: "question", questionId: rq, payload: choice }, { runnerId, seq: ++seq });
    return (await context.db.select().from(questions).where(eq(questions.runId, runId)))[0]!;
  };
  // Her own answer goes.
  const own = await job("mia");
  await engine.answer((await ask(own, "rq_1")).id, { kind: "choice", answers: { Which: "A" } }, { type: "user", userId: "mia" });
  await vi.waitFor(() => expect(answers.map(([, id]) => id)).toEqual(["rq_1"]));
  // An answer recorded from another person (as a manager may give one) and not delivered yet: the
  // lost session's resume would carry it in its prompt, so it pauses instead.
  const other = await job("mia");
  const q = await ask(other, "rq_2");
  await context.db
    .update(questions)
    .set({
      status: "answered",
      answer: { kind: "choice", answers: { Which: "A" } },
      answeredAt: new Date(),
      answeredBy: { type: "user", userId: context.ownerId },
    })
    .where(eq(questions.id, q.id));
  const starts = adapter.starts.length;
  await engine.onHarnessEvent(startOf(other)!.start.sessionId, { type: "error", kind: "not-running", message: "gone" }, { runnerId, seq: ++seq });
  await vi.waitFor(async () => expect(await paused(other)).toEqual([{ reason: "actor" }]));
  await engine.idle();
  expect(answers.map(([, id]) => id)).toEqual(["rq_1"]);
  expect(adapter.starts).toHaveLength(starts);
  expect(await step(other)).toMatchObject({ working: false, pendingAction: { kind: "resume" } });
  expect(
    await context.db
      .select()
      .from(personalGrants)
      .where(eq(personalGrants.stepRunId, (await step(other)).id)),
  ).toEqual([]);
});

describe("a grant that ends mid-turn", () => {
  // What the runner sends once a grant ended while its turn runs: its CLI stopped with these words (`GRANT_ENDED`),
  // then, its worker gone, `session-ended`.
  let seq = 500;
  const on = (s: Awaited<ReturnType<typeof setup>>, runId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) =>
    s.engine.onHarnessEvent(s.startOf(runId)!.start.sessionId, event, { runnerId: s.runnerId, seq: ++seq });
  const stopped = (s: Awaited<ReturnType<typeof setup>>, runId: string, kind?: "cannot-resume") =>
    on(s, runId, { type: "error", message: GRANT_ENDED, ...(kind ? { kind } : {}) });
  const gone = (s: Awaited<ReturnType<typeof setup>>, runId: string) => on(s, runId, { type: "session-ended" });

  test.each([
    [
      "the subscriber ends her enrollment",
      (s: Awaited<ReturnType<typeof setup>>) => call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: s.mia }),
    ],
    [
      "her enrollment is replaced by a new one",
      async (s: Awaited<ReturnType<typeof setup>>) => {
        await s.context.db.transaction((tx) => endEnrollments(tx, eq(subscriptionEnrollments.id, "enr_1"), "replaced", "mia"));
        await s.enroll("enr_2");
      },
    ],
    [
      "she loses her access to the workspace",
      (s: Awaited<ReturnType<typeof setup>>) =>
        s.context.db.transaction((tx) => removeAssignments(tx, s.context.organizationId, [s.context.workspaceId], "mia", { by: s.context.ownerId, out: [] })),
    ],
  ])("%s: her action pauses, holding no slot, instead of failing, and moves to no other credential", async (_, end) => {
    const s = await setup();
    const runId = await s.job("mia");
    expect(await s.step(runId)).toMatchObject({ status: "running", working: true });
    const starts = s.adapter.starts.length;
    await end(s);
    expect(await s.context.db.select().from(personalGrants)).toEqual([]);
    // A resumed CLI's stop is marked as one that couldn't take its transcript: its words still say why.
    await stopped(s, runId, "cannot-resume");
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }]));
    expect(await s.step(runId)).toMatchObject({ status: "running", error: null, working: false, pendingAction: { kind: "resume", paused: "enrollment" } });
    expect((await s.context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]).toEqual({ status: "running" });
    // Its worker gone, it stays paused: no start goes out for it, on any credential.
    await gone(s, runId);
    expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }]);
    expect(s.adapter.starts).toHaveLength(starts);
    expect(await s.context.db.select().from(personalGrants)).toEqual([]);
  });

  test("each reconnect of its runner checks a paused action again, and its pause is audited once", async () => {
    const s = await setup();
    const runId = await s.job("mia");
    const starts = s.adapter.starts.length;
    await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: s.mia });
    await stopped(s, runId);
    await gone(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }]));
    for (let i = 0; i < 3; i++) await s.engine.reconcile(s.runnerId, []);
    expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }]);
    expect(await s.step(runId)).toMatchObject({ working: false, pendingAction: { kind: "resume", paused: "enrollment" } });
    expect(s.adapter.starts).toHaveLength(starts);
    // Paused for another reason now: that one is told.
    await s.context.db.update(runs).set({ ownerId: null }).where(eq(runs.id, runId));
    await s.engine.reconcile(s.runnerId, []);
    expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }, { reason: "actor" }]);
    expect(await s.step(runId)).toMatchObject({ working: false, pendingAction: { kind: "resume", paused: "actor" } });
  });

  test("a paused action that queues on a reconnect, its harness full, is still paused once handed a slot: audited once", async () => {
    const s = await setup(1);
    const runId = await s.job("mia");
    const other = await s.job("mia");
    expect(await s.step(other)).toMatchObject({ status: "pending", working: false });
    // Its run loses its person: it pauses, and its slot goes to the other.
    await s.context.db.update(runs).set({ ownerId: null }).where(eq(runs.id, runId));
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "actor" }]));
    await gone(s, runId);
    await vi.waitFor(() => expect(s.startOf(other)).toBeDefined());
    await s.engine.reconcile(s.runnerId, [s.startOf(other)!.start.sessionId]);
    expect(await s.step(runId)).toMatchObject({ working: false, queuedAt: expect.any(Date), pendingAction: { kind: "resume" } });
    const starts = s.adapter.starts.length;
    await s.finish(other);
    // Handed the slot, it is checked again and pauses, for the same reason.
    await vi.waitFor(async () =>
      expect(await s.step(runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: { kind: "resume", paused: "actor" } }),
    );
    expect(await s.paused(runId)).toEqual([{ reason: "actor" }]);
    expect(s.adapter.starts).toHaveLength(starts);
  });

  test("a chat reopened after its pause is a new action: its own pause is told, for the same reason too", async () => {
    const s = await setup(1);
    const as = { context: { ...s.mia, engine: s.engine } };
    const agentId = (await s.context.db.select({ id: agents.id }).from(agents))[0]!.id;
    const talk = await call(
      router.triggers.create,
      { agentId, name: "Talk", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
      { context: s.context },
    );
    const { runId } = await call(router.jobs.start, { triggerId: talk.id }, as);
    await vi.waitFor(() => expect(s.startOf(runId)?.grant).toBeDefined());
    await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: s.mia });
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }]));
    await call(router.runs.stop, { runId }, as);
    // She enrolls again and reopens it while another Job of hers holds the slot; that enrollment ends before it gets one.
    await s.enroll("enr_2");
    const blocker = await s.job("mia");
    await vi.waitFor(() => expect(s.startOf(blocker)).toBeDefined());
    await s.engine.sendChat(runId, "Again.", undefined, [], true);
    // Its former worker gone, it resumes: it queues for the slot.
    await gone(s, runId);
    const chat = async () => (await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((r) => r.start?.interactive)!;
    await vi.waitFor(async () => expect(await chat()).toMatchObject({ placement: { enrollmentId: "enr_2" }, queuedAt: expect.any(Date) }));
    await call(router.runners.endSubscription, { enrollmentId: "enr_2" }, { context: s.mia });
    await s.finish(blocker);
    await vi.waitFor(async () => expect(await chat()).toMatchObject({ working: false, queuedAt: null, pendingAction: { paused: "enrollment" } }));
    expect(await s.paused(runId)).toEqual([{ reason: "enrollment" }, { reason: "enrollment" }]);
  });

  test("a grant whose deadline passed (Dispand unreachable meanwhile) pauses its action until its worker is gone, then it goes on on a fresh grant", async () => {
    const s = await setup();
    const runId = await s.job("mia");
    const first = s.startOf(runId)!;
    await s.context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
    const starts = s.adapter.starts.length;
    await stopped(s, runId);
    // Its checks still pass: it waits for its worker to be gone, holding no slot.
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "grant" }]));
    expect(await s.step(runId)).toMatchObject({ status: "running", error: null, working: false, pendingAction: { kind: "resume", paused: "grant" } });
    // Its runner reconnects still tearing it down: nothing starts beside it.
    await s.engine.reconcile(s.runnerId, [first.start.sessionId]);
    expect(s.adapter.starts).toHaveLength(starts);
    // Gone: it resumes, on a grant of its own.
    await gone(s, runId);
    await vi.waitFor(() => expect(s.adapter.starts).toHaveLength(starts + 1));
    const next = s.adapter.starts.at(-1)!;
    expect(next.start.sessionId).toBe(first.start.sessionId);
    expect(next.grant).toMatchObject({ enrollmentId: "enr_1" });
    expect(next.grant!.id).not.toBe(first.grant!.id);
    expect(await s.step(runId)).toMatchObject({ status: "running", error: null, working: true });
    expect((await call(router.runs.get, { runId }, { context: s.mia })).steps.find((x) => x.nodeId === JOB_STEP)).not.toHaveProperty("paused");
    // Its fresh grant's deadline passing too pauses it again, for the same reason: a pause of its own, told.
    await s.context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "grant" }, { reason: "grant" }]));
    await gone(s, runId);
    await vi.waitFor(() => expect(s.adapter.starts).toHaveLength(starts + 2));
    // That grant ending in turn pauses it again, for its own reason.
    await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: s.mia });
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "grant" }, { reason: "grant" }, { reason: "enrollment" }]));
    expect(await s.step(runId)).toMatchObject({ status: "running", working: false, pendingAction: { kind: "resume", paused: "enrollment" } });
  });

  test("a grant whose deadline passed, its worker's end never heard: its runner's next report without it resumes it", async () => {
    const s = await setup();
    const runId = await s.job("mia");
    const first = s.startOf(runId)!;
    await s.context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "grant" }]));
    const starts = s.adapter.starts.length;
    await s.engine.reconcile(s.runnerId, []);
    await vi.waitFor(() => expect(s.adapter.starts).toHaveLength(starts + 1));
    expect(s.adapter.starts.at(-1)!.grant!.id).not.toBe(first.grant!.id);
  });

  test("a grant that lapses on a turn her message started: once its worker is gone, a fresh worker takes that message", async () => {
    const { context, mia, runnerId, engine, adapter, paused } = await setup();
    const { runId, chat } = await startTalk({ context, mia, engine });
    await vi.waitFor(async () => expect((await chat())?.sessionId).toBeTruthy());
    const sessionId = (await chat()).sessionId!;
    let n = 0;
    const event = (e: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, e, { runnerId, seq: ++n });
    await event({ type: "turn-start", turnId: "t1", interruptible: true });
    await event({ type: "turn-end", turnId: "t1" });
    await event({ type: "session-ended" });
    // Her message starts a fresh worker, whose turn the grant's deadline cuts.
    await call(router.runs.sendChat, { runId, text: "Sort the rest" }, { context: { ...mia, engine } });
    await vi.waitFor(() => expect(adapter.starts.at(-1)!.start.prompt).toContain("Sort the rest"));
    const cut = adapter.starts.at(-1)!;
    await event({ type: "turn-start", turnId: "t2", interruptible: true });
    await context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
    await event({ type: "error", message: GRANT_ENDED });
    await vi.waitFor(async () => expect(await paused(runId)).toEqual([{ reason: "grant" }]));
    const starts = adapter.starts.length;
    await event({ type: "session-ended" });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    const next = adapter.starts.at(-1)!;
    expect(next.grant!.id).not.toBe(cut.grant!.id);
    expect(next.start.prompt).toContain("Sort the rest");
    expect(await chat()).toMatchObject({ status: "running", error: null });
    // Her next message waits for that turn, then goes to a fresh worker; the one that turn ends with retires, as any.
    await call(router.runs.sendChat, { runId, text: "And then?" }, { context: { ...mia, engine } });
    await event({ type: "turn-start", turnId: "t3", interruptible: true });
    await event({ type: "turn-end", turnId: "t3" });
    await vi.waitFor(() => expect(adapter.starts.at(-1)!.start.prompt).toContain("And then?"));
    const after = adapter.starts.length;
    await event({ type: "session-ended" });
    await engine.idle();
    expect(adapter.starts).toHaveLength(after);
  });

  test("a chat's next message, its fresh worker starting, pauses too when its grant ends", async () => {
    const { context, mia, runnerId, engine, adapter, paused } = await setup();
    const { runId, chat } = await startTalk({ context, mia, engine });
    await vi.waitFor(async () => expect((await chat())?.sessionId).toBeTruthy());
    const sessionId = (await chat()).sessionId!;
    let n = 0;
    const event = (e: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, e, { runnerId, seq: ++n });
    await event({ type: "turn-end" });
    await event({ type: "session-ended" });
    const starts = adapter.starts.length;
    await call(router.runs.sendChat, { runId, text: "And the rest?" }, { context: { ...mia, engine } });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    // Still idle until its turn starts, but at work: its enrollment ends.
    expect(await chat()).toMatchObject({ turnStatus: "idle", working: true });
    await call(router.runners.endSubscription, { enrollmentId: "enr_1" }, { context: mia });
    await event({ type: "error", message: GRANT_ENDED });
    await vi.waitFor(async () => expect(await paused(runId)).toEqual([{ reason: "enrollment" }]));
    expect(await chat()).toMatchObject({ status: "running", error: null, working: false });
  });

  test("the Job's token its stopped worker held dies with the pause; a resume's start gets a new one", async () => {
    const s = await setup();
    const runId = await s.job("mia");
    const tokenOf = async () => jobTokenOf(s.context.secrets, (await s.context.db.select().from(runs).where(eq(runs.id, runId)))[0]!);
    const held = (await tokenOf())!;
    expect(await jobOfToken(s.context.db, held)).toMatchObject({ runId });
    await s.context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
    await stopped(s, runId);
    await vi.waitFor(async () => expect(await s.paused(runId)).toEqual([{ reason: "grant" }]));
    expect(await jobOfToken(s.context.db, held)).toBeNull();
    const next = (await tokenOf())!;
    expect(next).not.toBe(held);
    expect(await jobOfToken(s.context.db, next)).toMatchObject({ runId });
  });

  test("a worker's own failure fails the action, its grant in force or past its deadline", async () => {
    const s = await setup();
    for (const lapsed of [false, true]) {
      const runId = await s.job("mia");
      if (lapsed) await s.context.db.update(personalGrants).set({ expiresAt: new Date(Date.now() - 1) });
      await on(s, runId, { type: "error", message: "Codex stopped with an error: the runner's log says why" });
      expect(await s.step(runId)).toMatchObject({ status: "failed" });
      expect(await s.paused(runId)).toEqual([]);
    }
  });
});

describe("personal-approvals", () => {
  const choice = {
    kind: "choice" as const,
    questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }] }],
  };

  /** Setup, plus a manager who may answer the Approvals the subscriber's Jobs ask (here, addressed to them). */
  async function approvals() {
    const s = await setup();
    // Every procedure call goes to the engine under test.
    const max = { ...(await personContext(s.context, "max", "manager")), engine: s.engine };
    const mia = { ...s.mia, engine: s.engine };
    const context = { ...s.context, engine: s.engine };
    let seq = 100;
    /** Her Job asks `rq`; the question is addressed to the manager, who answers it through the Inbox. */
    const answeredByManager = async (rq: string) => {
      const runId = await s.job("mia");
      await s.engine.onHarnessEvent(
        s.startOf(runId)!.start.sessionId,
        { type: "question", questionId: rq, payload: choice },
        { runnerId: s.runnerId, seq: ++seq },
      );
      const [q] = await s.context.db.update(questions).set({ ownerId: "max", addresseeId: "max", route: null }).where(eq(questions.runId, runId)).returning();
      await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: max });
      await vi.waitFor(async () =>
        expect((await s.context.db.select({ consent: questions.consent }).from(questions).where(eq(questions.id, q!.id)))[0]?.consent).toEqual({
          state: "awaiting",
          enrollmentId: "enr_1",
        }),
      );
      return { runId, questionId: q!.id };
    };
    const consent = (questionId: string, as = mia) => call(router.questions.consent, { questionId }, { context: as });
    return { ...s, context, max, answeredByManager, consent };
  }

  test("a manager's answer waits for the subscriber's consent, keeping the worker that asked; her consent delivers it, once", async () => {
    const { context, adapter, answeredByManager, consent, paused, step } = await approvals();
    const { runId, questionId } = await answeredByManager("rq_1");
    // Recorded as the manager's, not delivered, not paused: the worker and its grant stay.
    expect(
      (await context.db.select({ answeredBy: questions.answeredBy, grantId: questions.grantId }).from(questions).where(eq(questions.id, questionId)))[0],
    ).toEqual({ answeredBy: { type: "user", userId: "max" }, grantId: adapter.starts[0]!.grant!.id });
    expect(adapter.answers).toEqual([]);
    expect(await paused(runId)).toEqual([]);
    expect(
      await context.db
        .select()
        .from(personalGrants)
        .where(eq(personalGrants.stepRunId, (await step(runId)).id)),
    ).toHaveLength(1);
    // Its worker keeps its slot; the wait is audited.
    expect(await step(runId)).toMatchObject({ working: true, status: "running" });
    expect(
      await context.db
        .select({ resourceType: audit.resourceType, resourceId: audit.resourceId, details: audit.details })
        .from(audit)
        .where(eq(audit.action, "question.awaitingConsent")),
    ).toEqual([{ resourceType: "question", resourceId: questionId, details: { enrollmentId: "enr_1" } }]);
    await consent(questionId);
    await vi.waitFor(() => expect(adapter.answers.map(([, id]) => id)).toEqual(["rq_1"]));
    const [audited] = await context.db
      .select({ actor: audit.actor, resourceType: audit.resourceType, resourceId: audit.resourceId, details: audit.details })
      .from(audit)
      .where(eq(audit.action, "question.consented"));
    expect(audited).toEqual({ actor: { type: "user", userId: "mia" }, resourceType: "question", resourceId: questionId, details: { enrollmentId: "enr_1" } });
    // Single use: nothing is left to consent to.
    await expect(consent(questionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(adapter.answers.map(([, id]) => id)).toEqual(["rq_1"]);
  });

  test("the subscriber finds the answers awaiting her consent in her Inbox and on the Job; nobody else is told they are theirs", async () => {
    const { context, max, mia, answeredByManager, consent } = await approvals();
    const ava = { ...(await personContext(context, "ava", "member")), engine: context.engine };
    const { runId, questionId } = await answeredByManager("rq_1");
    const inbox = (as: typeof mia, status: "pending" | "all" = "pending") => call(router.questions.list, { status }, { context: as });
    const own = await inbox(mia);
    expect(own).toMatchObject([{ id: questionId, status: "answered", consent: "awaiting", yoursToConsent: true }]);
    // The manager who answered sees it done, as anyone else would: not theirs to consent to.
    for (const other of [max, context, ava]) for (const q of await inbox(other, "all")) expect(q).not.toHaveProperty("yoursToConsent");
    expect(await inbox(ava, "all")).toEqual([]);
    const job = await call(router.runs.get, { runId }, { context: mia });
    expect(job.questions).toMatchObject([{ id: questionId, yoursToConsent: true }]);
    expect(job.steps.find((x) => x.nodeId === JOB_STEP)).toMatchObject({ credential: "personal" });
    const owners = await call(router.runs.get, { runId }, { context });
    expect(owners.questions[0]).not.toHaveProperty("yoursToConsent");
    // No view names the enrollment, its subscriber's digest or her placement.
    for (const view of [own, job, owners, await inbox(max, "all")]) {
      const json = JSON.stringify(view);
      for (const secret of ["enr_1", "a".repeat(64), "actorId", "enrollmentId"]) expect(json).not.toContain(secret);
    }
    // Done items of no step and no consent stay in the manager's history.
    expect((await inbox(max, "all")).map((q) => q.id)).toContain(questionId);
    // Stopped, her Job's answer is no longer hers to consent to.
    const [stepRow] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
    await context.db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.id, stepRow!.id));
    expect(await inbox(mia)).toEqual([]);
    await context.db.update(stepRuns).set({ status: stepRow!.status }).where(eq(stepRuns.id, stepRow!.id));
    // Given: nothing is left for her to consent to, and it leaves her Inbox.
    await consent(questionId);
    expect(await inbox(mia)).toEqual([]);
    for (const q of await inbox(mia, "all")) expect(q).not.toHaveProperty("yoursToConsent");
    // A done item of no step and no consent (as a checkpoint's Approval) stays in its addressee's history.
    await context.db.update(questions).set({ stepRunId: null, consent: null, deliveredAt: null }).where(eq(questions.id, questionId));
    expect((await inbox(max, "all")).map((q) => q.id)).toContain(questionId);
  });

  test("her Inbox count counts the answers awaiting her consent; once her Job stops, it drops, and everyone reads that it ended", async () => {
    const { context, max, engine, answeredByManager, ...s } = await approvals();
    // Her procedures hear the engine under test.
    const mia = { ...s.mia, engine };
    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    const stream = await call(router.questions.stream, undefined, { context: mia, signal: abort.signal });
    expect((await stream.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
    const { runId, questionId } = await answeredByManager("rq_1");
    await vi.waitFor(async () => expect((await stream.next()).value).toEqual({ count: 1, permissions: expect.any(Array) }));
    const count = (as: typeof mia) => call(router.questions.count, undefined, { context: as });
    expect(await count(mia)).toEqual({ count: 1 });
    // Nobody else counts it: the manager answered it, the owner never had it.
    expect(await count(max)).toEqual({ count: 0 });
    expect(await count(context)).toEqual({ count: 0 });
    const consentOf = (questions: { id: string; consent?: string }[]) => questions.find((q) => q.id === questionId)?.consent;
    expect(consentOf(await call(router.questions.list, { status: "all" }, { context: max }))).toBe("awaiting");
    // Her Job stops before she consents: the answer is told again, ended, so her count drops as it happens
    // and nobody reads it as waiting any more.
    const told: unknown[] = [];
    onTestFinished(engine.events.subscribe(runId, (e) => told.push(e)));
    await engine.stopRun(runId);
    expect(told).toContainEqual({ type: "question", question: expect.objectContaining({ id: questionId, consent: "ended" }) });
    await vi.waitFor(async () => expect((await stream.next()).value).toEqual({ count: 0, permissions: expect.any(Array) }));
    expect(await count(mia)).toEqual({ count: 0 });
    expect(consentOf(await call(router.questions.list, { status: "all" }, { context: max }))).toBe("ended");
    for (const as of [mia, context]) {
      const job = await call(router.runs.get, { runId }, { context: as });
      expect(job.questions).toMatchObject([{ id: questionId, consent: "ended" }]);
      expect(job.questions[0]).not.toHaveProperty("yoursToConsent");
      expect((await call(router.jobs.get, { id: runId }, { context: as })).questions).toMatchObject([{ id: questionId, consent: "ended" }]);
    }
  });

  test("a paused action shows why, and the answer it couldn't take waits for its recovery", async () => {
    const { context, mia, answeredByManager, consent, step } = await approvals();
    const jobStep = async (runId: string) => (await call(router.runs.get, { runId }, { context: mia })).steps.find((x) => x.nodeId === JOB_STEP);
    const expired = await answeredByManager("rq_1");
    expect(await jobStep(expired.runId)).not.toHaveProperty("paused");
    await context.db
      .update(personalGrants)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(personalGrants.stepRunId, (await step(expired.runId)).id));
    await consent(expired.questionId);
    await vi.waitFor(async () => expect(await jobStep(expired.runId)).toMatchObject({ credential: "personal", paused: "worker" }));
    const job = await call(router.runs.get, { runId: expired.runId }, { context: mia });
    expect(job.questions).toMatchObject([{ id: expired.questionId, status: "answered", recovery: true }]);
    expect(job.questions[0]).not.toHaveProperty("yoursToConsent");
    // Stopped, it is no longer paused, and its answer waits for nothing.
    const [stepRow] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, expired.runId), eq(stepRuns.nodeId, JOB_STEP)));
    await context.db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.id, stepRow!.id));
    const stopped = await call(router.runs.get, { runId: expired.runId }, { context: mia });
    expect(stopped.steps.find((x) => x.nodeId === JOB_STEP)).not.toHaveProperty("paused");
    expect(stopped.questions[0]).not.toHaveProperty("recovery");
    await context.db.update(stepRuns).set({ status: stepRow!.status }).where(eq(stepRuns.id, stepRow!.id));
    // Handed a slot again, it shows no reason while it holds one.
    await context.db.update(stepRuns).set({ working: true }).where(eq(stepRuns.runId, expired.runId));
    expect(await jobStep(expired.runId)).not.toHaveProperty("paused");
  });

  test("consent from someone else, or for another answer, does nothing", async () => {
    const { context, adapter, max, answeredByManager, consent } = await approvals();
    const a = await answeredByManager("rq_a");
    const b = await answeredByManager("rq_b");
    // The manager who answered, and the workspace's owner, can't consent in her place.
    for (const other of [max, context]) await expect(consent(a.questionId, other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await context.db.select().from(audit).where(eq(audit.action, "question.consented"))).toEqual([]);
    // Her consent to one answer continues that one only.
    await consent(a.questionId);
    await vi.waitFor(() => expect(adapter.answers.map(([, id]) => id)).toEqual(["rq_a"]));
    expect(
      (await context.db.select({ consent: questions.consent, deliveredAt: questions.deliveredAt }).from(questions).where(eq(questions.id, b.questionId)))[0],
    ).toEqual({ consent: { state: "awaiting", enrollmentId: "enr_1" }, deliveredAt: null });
  });

  test("an answer whose pending request isn't restored stays paused: the worker that asked is gone", async () => {
    const { context, runnerId, adapter, engine, answeredByManager, consent, paused, startOf, step } = await approvals();
    // Its grant ended (a newer worker's, or past its deadline): the request lives in no worker.
    const expired = await answeredByManager("rq_1");
    await context.db
      .update(personalGrants)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(personalGrants.stepRunId, (await step(expired.runId)).id));
    await consent(expired.questionId);
    await vi.waitFor(async () => expect(await paused(expired.runId)).toEqual([{ reason: "worker" }]));
    expect(await step(expired.runId)).toMatchObject({ working: false, pendingAction: { kind: "deliver" } });
    // Its session lost: the resume would carry the answer into a replacement, so it pauses, and consent doesn't change that.
    const lost = await answeredByManager("rq_2");
    const starts = adapter.starts.length;
    await engine.onHarnessEvent(startOf(lost.runId)!.start.sessionId, { type: "error", kind: "not-running", message: "gone" }, { runnerId, seq: 999 });
    await vi.waitFor(async () => expect(await paused(lost.runId)).toEqual([{ reason: "actor" }]));
    await consent(lost.questionId);
    await engine.idle();
    expect(adapter.starts).toHaveLength(starts);
    expect(adapter.answers).toEqual([]);
    // The pause ended the first worker's grant mid-turn: what that stopped worker reports leaves the step paused, not failed.
    const sessionId = startOf(expired.runId)!.start.sessionId;
    await engine.onHarnessEvent(sessionId, { type: "error", message: "this action's personal grant ended" }, { runnerId, seq: 990 });
    const [now] = await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    expect(now).toMatchObject({ status: "running", error: null, pendingAction: { paused: "worker" } });
    // A worker started on its recovery holds a grant of its own: its errors count again.
    await context.db.insert(personalGrants).values({
      id: "grant_next",
      workspaceId: context.workspaceId,
      stepRunId: now!.id,
      runnerId,
      enrollmentId: "enr_1",
      actorId: "mia",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await engine.onHarnessEvent(sessionId, { type: "error", message: "the CLI failed" }, { runnerId, seq: 991 });
    expect((await context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]).toMatchObject({ status: "failed" });
  });

  test("the subscriber's own answer to a request in a lost worker goes into the replacement, told it may already have run", async () => {
    const { context, mia, runnerId, adapter, engine, job, startOf, paused } = await approvals();
    const runId = await job("mia");
    const sessionId = startOf(runId)!.start.sessionId;
    await engine.onHarnessEvent(sessionId, { type: "question", questionId: "rq_own", payload: choice }, { runnerId, seq: 500 });
    const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
    await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: { ...mia, engine } });
    await vi.waitFor(() => expect(adapter.answers.map(([, id]) => id)).toEqual(["rq_own"]));
    // The worker that asked is lost before it confirmed the answer: it may have acted on it.
    const starts = adapter.starts.length;
    await engine.onHarnessEvent(sessionId, { type: "error", kind: "not-running", message: "gone" }, { runnerId, seq: 501 });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    expect(await paused(runId)).toEqual([]);
    const prompt = adapter.starts.at(-1)!.start.prompt;
    expect(prompt).toContain("The owner answered: “Which?”: A.");
    expect(prompt).toContain(`The owner answered: “Which?”: A.\n\n${MAY_HAVE_RUN}`);
    // One Dispand line, shown in the transcript as Dispand's, never twice for the same answer.
    const lines = await context.db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, runId), sql`${messages.result}->>'event' = 'answer-may-have-run'`));
    expect(lines).toMatchObject([{ role: "user", ownerId: null, result: { kind: "event", event: "answer-may-have-run", questionId: q!.id } }]);
    // The transcript's line, never sent as itself: its words go with the answer.
    expect(adapter.sent.map(([, text]) => text)).not.toContain(MAY_HAVE_RUN);
  });

  test("the subscriber's own answer, given after her lost worker was replaced, goes to the replacement as words", async () => {
    const { context, mia, runnerId, adapter, engine, job, startOf, paused } = await approvals();
    const runId = await job("mia");
    const sessionId = startOf(runId)!.start.sessionId;
    await engine.onHarnessEvent(sessionId, { type: "question", questionId: "rq_late", payload: choice }, { runnerId, seq: 600 });
    // Lost while the request waits: a replacement starts, without it.
    const starts = adapter.starts.length;
    await engine.onHarnessEvent(sessionId, { type: "error", kind: "not-running", message: "gone" }, { runnerId, seq: 601 });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
    await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: { ...mia, engine } });
    await vi.waitFor(() => expect(adapter.sent.map(([, text]) => text)).toContain("The owner answered: “Which?”: A."));
    expect(adapter.answers).toEqual([]);
    expect(await paused(runId)).toEqual([]);
    // Never written to the lost worker: nothing to warn about.
    expect(
      await context.db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, runId), sql`${messages.result}->>'event' = 'answer-may-have-run'`)),
    ).toEqual([]);
  });

  test("a Job an earlier version paused for its lost worker resumes at boot, carrying her answer", async () => {
    const { context, mia, runnerId, adapter, engine, job, startOf, paused } = await approvals();
    const runId = await job("mia");
    const sessionId = startOf(runId)!.start.sessionId;
    await engine.onHarnessEvent(sessionId, { type: "question", questionId: "rq_old", payload: choice }, { runnerId, seq: 700 });
    const starts = adapter.starts.length;
    await engine.onHarnessEvent(sessionId, { type: "error", kind: "not-running", message: "gone" }, { runnerId, seq: 701 });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    // As that version left it: her answer recorded, the step paused "worker", its replacement's grant gone.
    const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
    await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: mia });
    const [held] = await context.db
      .update(stepRuns)
      .set({ pendingAction: { kind: "deliver", paused: "worker" }, working: false })
      .where(eq(stepRuns.sessionId, sessionId))
      .returning();
    await context.db.delete(personalGrants).where(eq(personalGrants.stepRunId, held!.id));
    const resumed = adapter.starts.length;
    await engine.recover();
    await vi.waitFor(() => expect(adapter.starts.length).toBe(resumed + 1));
    expect(adapter.starts.at(-1)!.start.prompt).toContain("The owner answered: “Which?”: A.");
    expect((await context.db.select().from(stepRuns).where(eq(stepRuns.id, held!.id)))[0]!.pendingAction?.paused).toBeUndefined();
    expect(await paused(runId)).toEqual([]);
  });

  test("a chat an earlier version paused for its lost worker goes on with her next message, carrying her answer", async () => {
    const { context, mia, runnerId, adapter, engine } = await approvals();
    const { runId, chat } = await startTalk({ context, mia, engine });
    await vi.waitFor(async () => expect((await chat())?.startDeliveredAt).toBeTruthy());
    const sessionId = (await chat()).sessionId!;
    await engine.onHarnessEvent(sessionId, { type: "question", questionId: "rq_chat", payload: choice }, { runnerId, seq: 800 });
    const [q] = await context.db.select().from(questions).where(eq(questions.runId, runId));
    // As that version left it: her answer recorded, its worker gone, the chat paused "worker".
    await call(router.questions.answer, { questionId: q!.id, answer: { kind: "choice", answers: { "Which?": "A" } } }, { context: mia });
    await context.db.delete(personalGrants).where(eq(personalGrants.stepRunId, (await chat()).id));
    await context.db
      .update(stepRuns)
      .set({ pendingAction: { kind: "resume", paused: "worker" }, working: false })
      .where(eq(stepRuns.id, (await chat()).id));
    const starts = adapter.starts.length;
    await call(router.runs.sendChat, { runId, text: "Next" }, { context: { ...mia, engine } });
    await vi.waitFor(() => expect(adapter.starts.length).toBe(starts + 1));
    const prompt = adapter.starts.at(-1)!.start.prompt;
    expect(prompt).toContain("The owner answered: “Which?”: A.");
    expect(prompt).toContain("Next");
    expect((await chat()).pendingAction?.paused).toBeUndefined();
  });

  test("a consent under a replaced enrollment continues nothing, nor one whose answerer may no longer answer", async () => {
    const { context, adapter, answeredByManager, consent, enroll, paused } = await approvals();
    const replaced = await answeredByManager("rq_1");
    const lostRight = await answeredByManager("rq_2");
    await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "max"));
    await consent(lostRight.questionId);
    await vi.waitFor(async () => expect(await paused(lostRight.runId)).toEqual([{ reason: "approver" }]));
    await context.db.delete(subscriptionEnrollments);
    await enroll("enr_2");
    await consent(replaced.questionId);
    await vi.waitFor(async () => expect(await paused(replaced.runId)).toEqual([{ reason: "enrollment" }]));
    expect(adapter.answers).toEqual([]);
  });
});

test("a workspace-credential step says so, and pauses nothing", async () => {
  personalSwitch.on = false;
  const { context, job } = await setup();
  const runId = await job("mia");
  const view = (await call(router.runs.get, { runId }, { context })).steps.find((x) => x.nodeId === JOB_STEP);
  expect(view).toMatchObject({ credential: "workspace" });
  expect(view).not.toHaveProperty("paused");
});

/**
 * Every kind of origin of her work, on each CLI: where its step is placed. Personal: it starts on a grant of her
 * enrollment. Anything else asks for the workspace's credential, which this runner doesn't have: the step fails.
 */
async function origins(kind: "codex" | "claude-code") {
  const s = await setup(20);
  const { context, mia, engine } = s;
  if (kind === "claude-code") {
    await context.db.update(harnesses).set({ kind }).where(eq(harnesses.id, s.harness.id));
    await context.db.update(subscriptionEnrollments).set({ harness: kind });
  }
  const [agent] = await context.db.select({ id: agents.id }).from(agents);
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent!.id, prompt: "Write a note." }],
    edges: [{ from: "n_go", to: "n_note" }],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def as never }, { context });
  const [trigger] = await context.db.select({ id: triggers.id }).from(triggers);
  const created = async (input: Parameters<Engine["createJob"]>[1]) => {
    const runId = await context.db.transaction((tx) => engine.createJob(tx, input));
    await engine.continueRun(runId);
    return runId;
  };
  const rootOf = async (runId: string) => (await context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId)))[0]!.rootId!;
  /** A Job of `agent` consulted by `asker`, for `ownerId`, as `openConsult` makes it. */
  const consult = async (asker: string, ownerId = "mia") =>
    created({
      ownerId,
      agentId: agent!.id,
      cause: { kind: "consult", questionId: newId("q"), jobId: asker, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
      rootId: await rootOf(asker),
    });
  const asJob = (runId: string) => ({ ...mia, engine, job: { runId, ownerId: "mia", workspaceId: context.workspaceId, agentId: agent!.id } });
  const start = async (extra: object = {}) => (await call(router.runs.start, { workflowId: workflow.id }, { context: { ...mia, engine, ...extra } })).runId;
  const pick = (cause: JobCause, firing: RunTrigger) => created({ ownerId: "mia", agentId: agent!.id, triggerId: trigger!.id, cause, firing });
  /** Its one step on the harness, once it went as far as it could. */
  const placed = async (runId: string) => {
    await engine.idle();
    const [row] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)));
    if (row?.placement?.kind === "personal" && row.placement.actorId === "mia" && s.startOf(runId)?.grant) return "personal";
    return row?.error?.includes("engine.fail.personalOnly") ? "workspace" : `unexpected: ${row?.status} ${row?.error}`;
  };
  const at = "2026-11-11T09:00:00.000Z";
  /** A schedule of the agent saved by `by` (her, unless said). */
  const schedule = async (by: typeof context = mia) =>
    call(
      router.triggers.create,
      { agentId: agent!.id, name: "Daily", instructions: "Sort.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } },
      { context: by },
    );
  /** A Job its schedule fired, for the schedule's owner, as the scheduler makes it. */
  const fired = async (triggerId: string) => {
    const [t] = await context.db.select({ ownerId: triggers.ownerId }).from(triggers).where(eq(triggers.id, triggerId));
    return created({
      ownerId: t!.ownerId,
      agentId: agent!.id,
      triggerId,
      cause: { kind: "schedule", scheduledFor: at, depth: 0 },
      firing: { type: "schedule", scheduledFor: at },
    });
  };
  /** Her workflow on a schedule, with one step of the agent: its id, and a run its schedule fires. */
  const scheduled = await call(router.workflows.create, { name: "Nightly" }, { context: mia });
  const nightly = {
    trigger: { type: "schedule", field: { id: "n_at", key: "at", type: "schedule", label: "At", cron: "0 2 * * *", timezone: "UTC" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent!.id, prompt: "Write a note." }],
    edges: [{ from: "n_at", to: "n_note" }],
  };
  await call(router.workflows.update, { id: scheduled.id, name: "Nightly", def: nightly as never }, { context: mia });
  const nightlyRun = async () => {
    const runId = await context.db.transaction((tx) => engine.createRun(tx, scheduled.id, { type: "schedule", scheduledFor: at }));
    await engine.continueRun(runId);
    return runId;
  };
  /** A trigger of `kind` owned by `ownerId` (her, unless said), as its save makes it: what fires it needs no tool here. */
  const owned = async (kind: "primitive" | "poll" | "webhook", ownerId = "mia", workspaceKey = false) => {
    const [row] = await context.db.select().from(triggers).where(eq(triggers.id, trigger!.id));
    const id = newId("trg");
    await context.db.insert(triggers).values({ ...row!, id, kind, ownerId, workspaceKey, name: `${kind} ${id}` });
    return id;
  };
  /** A Job its trigger fired, for the trigger's owner, as the scheduler, the poller or the webhook makes it. */
  const firedBy = async (triggerId: string, cause: JobCause, firing: RunTrigger) => {
    const [t] = await context.db.select({ ownerId: triggers.ownerId }).from(triggers).where(eq(triggers.id, triggerId));
    return created({ ownerId: t!.ownerId, agentId: agent!.id, triggerId, cause, firing });
  };
  return {
    ...s,
    workflow,
    trigger: trigger!,
    agent: agent!,
    created,
    consult,
    asJob,
    start,
    pick,
    placed,
    schedule,
    fired,
    scheduled,
    nightly,
    nightlyRun,
    owned,
    firedBy,
  };
}

describe.each(["codex", "claude-code"] as const)("%s: whose own work runs on her subscription", (kind) => {
  test("each origin is placed by whose work it is and who started it", async () => {
    const o = await origins(kind);
    const hers = await o.job("mia");
    const somebody = await o.job(o.context.ownerId);
    const schedule = await o.fired((await o.schedule()).id);
    const page = await o.pick({ kind: "page", pageId: "page_x", depth: 0 }, { type: "manual" });
    // Whoever or whatever sets off her trigger: a colleague's table change, another Job's write, a poll item, a webhook.
    const eventOf = (triggerId: string, jobId?: string) =>
      o.firedBy(
        triggerId,
        { kind: "event", eventId: "ev_1", ...(jobId ? { jobId, rootJobId: jobId } : {}), depth: jobId ? 1 : 0 },
        { type: "event", eventId: "ev_1", outputs: { table_id: "job" } },
      );
    const onTable = await o.owned("primitive");
    const colleagues = await eventOf(onTable);
    const anotherJobs = await eventOf(onTable, somebody);
    const pollTrigger = await o.owned("poll");
    const poll = await o.firedBy(
      pollTrigger,
      { kind: "poll", triggerId: pollTrigger, itemId: "m1", depth: 0 },
      { type: "poll", triggerId: pollTrigger, itemId: "m1", toolId: "t", action: "a", outputs: {} },
    );
    const webhookOf = async (triggerId: string) =>
      o.firedBy(triggerId, { kind: "webhook", triggerId, itemId: "d1", depth: 0 }, { type: "webhook", triggerId, itemId: "d1", outputs: {} });
    const webhook = await webhookOf(await o.owned("webhook"));
    const table: [string, string, string][] = [
      ["her Job started by hand", hers, "personal"],
      ["a workflow run she started", await o.start(), "personal"],
      ["a workflow run she started from a page", await o.start({ fromPage: "page_x" }), "personal"],
      ["a workflow run her Job started", await o.start({ job: o.asJob(hers).job }), "personal"],
      ["a workflow run her schedule's Job started", await o.start({ job: o.asJob(schedule).job }), "personal"],
      ["a workflow run someone else's Job started for her", await o.start({ job: o.asJob(somebody).job }), "workspace"],
      ["her consult under her Job", await o.consult(hers), "personal"],
      ["her consult two levels under her Job", await o.consult(await o.consult(hers)), "personal"],
      ["her consult under her schedule's Job", await o.consult(schedule), "personal"],
      ["her consult under her page's Job", await o.consult(page), "personal"],
      ["her consult under her event's Job", await o.consult(colleagues), "personal"],
      ["her consult under someone else's Job", await o.consult(somebody), "workspace"],
      ["someone else's consult under her Job", await o.consult(hers, o.context.ownerId), "workspace"],
      ["her schedule's Job", schedule, "personal"],
      ["her workflow schedule's run", await o.nightlyRun(), "personal"],
      ["someone else's schedule's Job", await o.fired((await o.schedule(o.context)).id), "workspace"],
      ["a manual trigger's Job marked as a schedule's", await o.job("mia", { type: "schedule", scheduledFor: "2026-11-11T09:00:00.000Z" }), "workspace"],
      [
        "a manual trigger's Job marked as an event's",
        await o.pick({ kind: "event", eventId: "ev_2", depth: 0 }, { type: "event", eventId: "ev_2", outputs: {} }),
        "workspace",
      ],
      ["her table trigger's Job, set off by a colleague's change", colleagues, "personal"],
      ["her table trigger's Job, set off by someone else's Job", anotherJobs, "personal"],
      ["her webhook trigger's Job", webhook, "personal"],
      ["her table trigger's Job, kept on the workspace key", await eventOf(await o.owned("primitive", "mia", true)), "workspace"],
      ["someone else's webhook trigger's Job", await webhookOf(await o.owned("webhook", o.context.ownerId)), "workspace"],
      ["her page's Job", page, "personal"],
      ["someone else's Job", somebody, "workspace"],
    ];
    const seen = [];
    for (const [origin, runId] of table) seen.push([origin, runId, await o.placed(runId)]);
    expect(seen).toEqual(table);
    // A poll's item needs a tool this setup hasn't: its Job and its consults are read where they are placed (`ownActor`).
    const facts = async (runId: string) => (await o.context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
    for (const runId of [poll, await o.consult(poll)]) expect(await ownActor(o.context.db, await facts(runId), kind)).toBe("mia");
    // Taken over, her trigger stops spending her subscription at once, its Jobs already made and what they consult included.
    const takenConsult = await o.consult(poll);
    await o.context.db.update(triggers).set({ ownerId: o.context.ownerId }).where(eq(triggers.id, pollTrigger));
    for (const runId of [poll, takenConsult]) expect(await ownActor(o.context.db, await facts(runId), kind)).toBeNull();
  });

  test("a workflow run made before its start was recorded stays on the workspace credential", async () => {
    const o = await origins(kind);
    const runId = await o.context.db.transaction((tx) => o.engine.createRun(tx, o.workflow.id, { type: "manual" }, "mia"));
    await o.engine.continueRun(runId);
    expect(await o.placed(runId)).toBe("workspace");
  });
});

test("whoever edits her schedule, its agent or its workflow's steps, it stays hers and on her subscription", async () => {
  const o = await origins("codex");
  const { context, agent } = o;
  const daily = await o.schedule();
  // Someone else changes the agent, the schedule and the workflow's steps, telling her nothing.
  await call(router.agents.update, { id: agent.id, name: "Clerk", harnessId: o.harness.id, systemPrompt: "Be long." }, { context });
  await call(router.triggers.update, { id: daily.id, instructions: "Sort it all." }, { context });
  const longer = { ...o.nightly, steps: [{ ...o.nightly.steps[0]!, prompt: "Write a long note." }] };
  const saved = await call(router.workflows.update, { id: o.scheduled.id, name: "Nightly", def: longer as never }, { context });
  const job = await o.fired(daily.id);
  expect((await context.db.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, job)))[0]!.ownerId).toBe("mia");
  expect(await o.placed(job)).toBe("personal");
  expect(await o.placed(await o.nightlyRun())).toBe("personal");
  // She sees who changed them.
  const seen = await call(router.triggers.get, { id: daily.id }, { context: o.mia });
  expect(seen).toMatchObject({ owner: { you: true }, workspaceKey: false, changedBy: { name: expect.any(String) } });
  expect(saved.schedule).toMatchObject({ owner: { you: false }, workspaceKey: false, changedBy: { name: expect.any(String) } });
});

test("anyone who edits it may keep her schedule on the workspace key; only she takes it off, or someone takes it over", async () => {
  const o = await origins("codex");
  const { context, mia } = o;
  const daily = await o.schedule();
  const key = (workspaceKey: boolean, by: typeof context) => call(router.triggers.update, { id: daily.id, workspaceKey }, { context: by });
  await key(true, context);
  expect(await o.placed(await o.fired(daily.id))).toBe("workspace");
  await expect(key(false, context)).rejects.toThrow(/Only the person themselves/);
  await key(false, mia);
  expect(await o.placed(await o.fired(daily.id))).toBe("personal");
  // Taking it over makes it theirs: its Jobs, and their subscription (none here), never hers again unless she takes it back.
  await call(router.triggers.update, { id: daily.id, takeOver: true }, { context });
  const theirs = await o.fired(daily.id);
  expect((await context.db.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, theirs)))[0]!.ownerId).toBe(context.ownerId);
  expect(await o.placed(theirs)).toBe("workspace");
  await call(router.triggers.update, { id: daily.id, takeOver: true }, { context: mia });
  expect(await o.placed(await o.fired(daily.id))).toBe("personal");

  // A workflow's schedule alike.
  const save = (extra: object, by: typeof context) =>
    call(router.workflows.update, { id: o.scheduled.id, name: "Nightly", def: o.nightly as never, ...extra }, { context: by });
  await save({ workspaceKey: true }, context);
  expect(await o.placed(await o.nightlyRun())).toBe("workspace");
  await expect(save({ workspaceKey: false }, context)).rejects.toThrow(/Only the person themselves/);
  await save({ workspaceKey: false }, mia);
  expect(await o.placed(await o.nightlyRun())).toBe("personal");
  await save({ takeOver: true }, context);
  expect(await o.placed(await o.nightlyRun())).toBe("workspace");
  const rows = await context.db
    .select({ details: audit.details, ownerId: audit.ownerId })
    .from(audit)
    .where(eq(audit.action, "trigger.workflowSchedule"))
    .orderBy(audit.id);
  expect(rows).toEqual([
    { details: { workspaceKey: "on" }, ownerId: context.ownerId },
    { details: { workspaceKey: "off" }, ownerId: "mia" },
    { details: { owner: "changed" }, ownerId: context.ownerId },
  ]);
  await save({ takeOver: true }, mia);
  expect(await o.placed(await o.nightlyRun())).toBe("personal");
});

test("a Job sets whose a schedule is, or its key, only as the person themselves approved it; a revoked enrollment still ends it", async () => {
  const o = await origins("codex");
  const { context, mia, agent } = o;
  const { job } = o.asJob(await o.job("mia"));
  /** Her Job's call, as an item `approvedBy` approved (none: its own call). */
  const asJob = (approvedBy?: string) => ({ ...mia, job, ...(approvedBy ? { approvedBy } : {}) }) as never;
  const make = (by: never, extra: object = {}) =>
    call(
      router.triggers.create,
      { agentId: agent.id, name: "Weekly", instructions: "Sort.", enabled: true, config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }, ...extra },
      { context: by },
    );
  // Its own call: hers to run, but on the workspace key, and it may set neither.
  const unattended = await make(asJob());
  expect(await o.placed(await o.fired(unattended.id))).toBe("workspace");
  await expect(make(asJob(), { workspaceKey: false })).rejects.toThrow(/Only the person themselves/);
  await expect(call(router.triggers.update, { id: unattended.id, workspaceKey: false }, { context: asJob() })).rejects.toThrow(/Only the person themselves/);
  await expect(call(router.triggers.update, { id: unattended.id, takeOver: true }, { context: asJob() })).rejects.toThrow(/Only the person themselves/);
  // Another's approval can't take it off her key; hers can.
  await expect(call(router.triggers.update, { id: unattended.id, workspaceKey: false }, { context: asJob(context.ownerId) })).rejects.toThrow(
    /Only the person themselves/,
  );
  await call(router.triggers.update, { id: unattended.id, workspaceKey: false }, { context: asJob("mia") });
  expect(await o.placed(await o.fired(unattended.id))).toBe("personal");
  // One she approves is hers; one another approves is theirs; an approved edit of hers leaves it hers.
  const approved = await make(asJob("mia"));
  expect(await o.placed(await o.fired(approved.id))).toBe("personal");
  const another = await make(asJob(context.ownerId));
  expect((await context.db.select({ ownerId: triggers.ownerId }).from(triggers).where(eq(triggers.id, another.id)))[0]!.ownerId).toBe(context.ownerId);
  await call(router.triggers.update, { id: approved.id, instructions: "Sort less." }, { context: asJob(context.ownerId) });
  expect(await o.placed(await o.fired(approved.id))).toBe("personal");
  // The same for a workflow's schedule.
  const save = (extra: object, by: never) =>
    call(router.workflows.update, { id: o.scheduled.id, name: "Nightly", def: o.nightly as never, ...extra }, { context: by });
  await expect(save({ takeOver: true }, asJob())).rejects.toThrow(/Only the person themselves/);
  await save({ workspaceKey: true }, asJob(context.ownerId));
  await expect(save({ workspaceKey: false }, asJob(context.ownerId))).rejects.toThrow(/Only the person themselves/);
  await save({ workspaceKey: false }, asJob("mia"));
  expect(await o.placed(await o.nightlyRun())).toBe("personal");
  // Her enrollment gone: her schedule's next Job uses the workspace key, as before.
  await context.db.delete(subscriptionEnrollments);
  const after = await o.fired(approved.id);
  await o.engine.idle();
  const [step] = await context.db
    .select({ placement: stepRuns.placement })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, after), isNotNull(stepRuns.harnessId)));
  expect(step?.placement?.kind ?? "workspace").toBe("workspace");
});

test("a consult's grant is denied at the next request once its chain is no longer all hers", async () => {
  const o = await origins("codex");
  const hers = await o.job("mia");
  const asked = await o.consult(hers);
  const { grant } = o.startOf(asked)!;
  expect(await checkGrant(o.context.db, o.runnerId, grant!.id)).toBe(GRANT_TTL_MS);
  // Her Job, the chain's first, is no longer hers (its person deleted): read live, the consult's next request is denied.
  await o.context.db.update(runs).set({ ownerId: null }).where(eq(runs.id, hers));
  expect(await checkGrant(o.context.db, o.runnerId, grant!.id)).toBeNull();
});
