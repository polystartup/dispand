import { givePermissions } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agents,
  eventFires,
  events,
  modelPrices,
  pollItems,
  runners,
  runs,
  spending,
  spendingLimits,
  stepRuns,
  subscriptionEnrollments,
  tools,
  triggers,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { stored } from "../messages/index.ts";
import { waitingAt, waitingCounts } from "../spending/waits.ts";
import { Engine } from "./engine.ts";
import { JOB_STEP } from "./job-def.ts";
import { FakeAdapter } from "./test-support.ts";
import { Scheduler } from "./scheduler.ts";
import { nextFireAfter } from "../workflows/schedule.ts";

const SAVED = new Date("2026-11-05T09:05:00Z");
const PAST = new Date("2026-11-05T08:00:00Z");
/** The next time of `trigger`'s hourly schedule after SAVED. */
const NEXT_HOUR = new Date("2026-11-05T10:00:00Z");
const MONTH = { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") };
/** The workspace's monthly budget, as a waiting item names it. */
const WORKSPACE = { scope: "workspace", period: "month" } as const;

/** This month in UTC (the budget time zone no person set), for what the engine checks on its own clock: its row is found by its start. */
const thisMonth = () => {
  const now = new Date();
  return { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
};

/** A workspace whose $1 budget `month` spent, an agent on a CLI harness, and a scheduler on a clock (set to `month`'s start, or SAVED). */
async function setup(month = MONTH) {
  const context = await ownerContext();
  const { db, ownerId, workspaceId } = context;
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  await db.insert(spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 100 });
  await db.insert(spending).values({ id: "sp", workspaceId, scope: "workspace", periodStart: month.start, periodEnd: month.end, settledMicros: 1_000_000 });
  let now = month === MONTH ? SAVED : new Date();
  const clock = { now: () => now, set: (to: Date) => (now = to) };
  const engine = new Engine(db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(db, engine, { now: clock.now });
  let n = 0;
  const trigger = async (kind: "schedule" | "poll" | "primitive", set: Partial<typeof triggers.$inferInsert> = {}, agentId = agent.id) => {
    const config =
      kind === "schedule"
        ? { kind, cron: "0 * * * *", timezone: "UTC" }
        : kind === "poll"
          ? { kind, toolId: "tool_x", action: "list", arguments: {}, interval: 60, itemsPath: "", idPath: "id" }
          : { kind, tableId: "tbl_x", operations: ["created"] };
    const id = `trigger_${++n}`;
    await db.insert(triggers).values({ id, ownerId, agentId, kind, name: "Watch", config: config as never, enabled: true, ...set });
    return id;
  };
  const jobsOf = async (triggerId: string) => (await db.select({ id: runs.id }).from(runs).where(eq(runs.triggerId, triggerId))).length;
  return { context: { ...context, engine }, db, ownerId, workspaceId, runnerId, agent, engine, scheduler, clock, trigger, jobsOf };
}

test("poll items and table changes wait while a budget holds their trigger, say why, and start once it goes on", async () => {
  const s = await setup();
  const poll = await s.trigger("poll", { nextFireAt: new Date("2026-11-06T00:00:00Z") });
  const primitive = await s.trigger("primitive");
  // The poll's tool, whose read the agent makes without asking, and the table the agent reads.
  await s.db.insert(tools).values({
    id: "tool_x",
    workspaceId: s.workspaceId,
    ownerId: s.ownerId,
    name: "Mail",
    kind: "http",
    url: "https://mcp.example.com",
    actions: [{ name: "list", description: "", readOnly: true }],
  } as never);
  await givePermissions(s.db, s.agent.id, "tool_x", { unasked: ["list"] });
  await s.db
    .update(agents)
    .set({ bundles: ["data"], allTables: true })
    .where(eq(agents.id, s.agent.id));
  await s.db.insert(pollItems).values({ id: "item", ownerId: s.ownerId, triggerId: poll, itemId: "m1", content: "{}", firstSeen: PAST, status: "deferred" });
  await s.db.insert(events).values({
    id: "event",
    workspaceId: s.workspaceId,
    ownerId: s.ownerId,
    tableId: "tbl_x",
    rowId: "row_x",
    operation: "created",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "user", userId: s.ownerId },
    processedAt: PAST,
    createdAt: PAST,
  });
  await s.db.insert(eventFires).values({ id: "fire", ownerId: s.ownerId, triggerId: primitive, eventId: "event", status: "deferred", createdAt: PAST });

  expect(await s.scheduler.claim()).toEqual([]);
  expect(await s.db.select({ status: pollItems.status, heldBy: pollItems.heldBy, message: pollItems.message }).from(pollItems)).toEqual([
    { status: "deferred", heldBy: WORKSPACE, message: waitingAt(WORKSPACE) },
  ]);
  expect(await s.db.select({ status: eventFires.status, heldBy: eventFires.heldBy, message: eventFires.message }).from(eventFires)).toEqual([
    { status: "deferred", heldBy: WORKSPACE, message: waitingAt(WORKSPACE) },
  ]);
  expect(await waitingCounts(s.db, s.workspaceId)).toMatchObject({ pollItems: 1, tableChanges: 1 });

  await s.db.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
  expect(await s.scheduler.claim()).toHaveLength(2);
  expect(await s.db.select({ status: pollItems.status, message: pollItems.message }).from(pollItems)).toEqual([{ status: "started", message: null }]);
  expect(await s.db.select({ status: eventFires.status, message: eventFires.message }).from(eventFires)).toEqual([{ status: "started", message: null }]);
  expect([await s.jobsOf(poll), await s.jobsOf(primitive)]).toEqual([1, 1]);
  expect(await waitingCounts(s.db, s.workspaceId)).toMatchObject({ pollItems: 0, tableChanges: 0 });
});

test("a waiting item names the budget that holds it, the first in lock order, follows it, and a retried one waits too", async () => {
  const s = await setup();
  const poll = await s.trigger("poll", { nextFireAt: new Date("2026-11-06T00:00:00Z") });
  // The workspace's budget raised: only Writer's own, $0 a day, holds the trigger.
  await s.db.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
  await s.db
    .insert(spendingLimits)
    .values({ id: "lim_writer", workspaceId: s.workspaceId, kind: "budget", scope: "agent", agentId: s.agent.id, period: "day", amountCents: 0 });
  await s.db.insert(pollItems).values([
    { id: "item", ownerId: s.ownerId, triggerId: poll, itemId: "m1", content: "{}", firstSeen: PAST, status: "deferred" },
    // Sent back after its Job failed (`poll-retry.ts`): it waits for the budget too.
    {
      id: "retried",
      ownerId: s.ownerId,
      triggerId: poll,
      itemId: "m2",
      content: "{}",
      firstSeen: PAST,
      status: "deferred",
      message: stored("engine.poll.retried"),
    },
  ]);
  const marks = async () =>
    (await s.db.select({ heldBy: pollItems.heldBy, message: pollItems.message }).from(pollItems).orderBy(pollItems.id)).map((r) => [r.heldBy, r.message]);
  const writers = { scope: "agent", id: s.agent.id, period: "day" } as const;
  await s.scheduler.claim();
  expect(await marks()).toEqual([
    [writers, waitingAt(writers)],
    [writers, waitingAt(writers)],
  ]);
  // The workspace's budget, which has room, holds none of them.
  expect(await waitingCounts(s.db, s.workspaceId, WORKSPACE)).toMatchObject({ pollItems: 0 });
  expect(await waitingCounts(s.db, s.workspaceId, writers)).toMatchObject({ pollItems: 2 });
  // The workspace's spent again: first in lock order, it is the one they name now.
  await s.db.update(spendingLimits).set({ amountCents: 100 }).where(eq(spendingLimits.id, "lim"));
  await s.scheduler.claim();
  expect(await marks()).toEqual([
    [WORKSPACE, waitingAt(WORKSPACE)],
    [WORKSPACE, waitingAt(WORKSPACE)],
  ]);
  expect(await waitingCounts(s.db, s.workspaceId, writers)).toMatchObject({ pollItems: 0 });
  // Both let go: none names a budget.
  await s.db.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
  await s.db.delete(spendingLimits).where(eq(spendingLimits.id, "lim_writer"));
  await s.scheduler.claim();
  expect((await marks()).map(([heldBy]) => heldBy)).toEqual([null, null]);
  expect(await waitingCounts(s.db, s.workspaceId)).toMatchObject({ pollItems: 0 });
});

test("Stem's budget names its trigger's waiting items, which only that budget lists and drops", async () => {
  const s = await setup();
  // The workspace's budget raised: only Stem's, $0 a day, holds its trigger.
  await s.db.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
  const stem = await call(router.agents.create, { name: "Stem", harnessId: s.agent.harnessId, systemPrompt: "" }, { context: s.context });
  await s.db.update(agents).set({ builtIn: "assistant", ownerId: s.ownerId }).where(eq(agents.id, stem.id));
  const limit = { id: "lim_stem", workspaceId: s.workspaceId, kind: "budget", scope: "agent", agentId: stem.id } as const;
  await s.db.insert(spendingLimits).values({ ...limit, period: "day", amountCents: 0 });
  const poll = await s.trigger("poll", { nextFireAt: new Date("2026-11-06T00:00:00Z") }, stem.id);
  await s.db.insert(pollItems).values({ id: "item", ownerId: s.ownerId, triggerId: poll, itemId: "m1", content: "{}", firstSeen: PAST, status: "deferred" });
  await s.scheduler.claim();
  const stems = { scope: "agent", id: stem.id, period: "day" } as const;
  const subject = { scope: "agent", agentId: stem.id } as const;
  expect(await s.db.select({ heldBy: pollItems.heldBy, message: pollItems.message }).from(pollItems)).toEqual([{ heldBy: stems, message: waitingAt(stems) }]);
  expect((await call(router.spending.waits, { subject: { scope: "workspace" } }, { context: s.context })).items).toEqual([]);
  expect((await call(router.spending.waits, { subject }, { context: s.context })).items).toMatchObject([{ triggerId: poll, pollItemIds: ["item"] }]);
  const drop = (subject: object) => call(router.spending.dropItems, { subject, pollItemIds: ["item"], tableChangeIds: [] } as never, { context: s.context });
  expect(await drop({ scope: "workspace" })).toEqual({ items: 0 });
  expect(await drop(subject)).toEqual({ items: 1 });
  expect(await s.db.select({ status: pollItems.status }).from(pollItems)).toEqual([{ status: "stopped" }]);
});

test("a held schedule whose next time is after its budget's reset is checked again at the reset", async () => {
  const s = await setup();
  const yearly = await s.trigger("schedule", {
    nextFireAt: PAST,
    lastCheckedAt: new Date("2026-11-05T07:30:00Z"),
    config: { kind: "schedule", cron: "0 8 5 11 *", timezone: "UTC" },
  });
  await s.scheduler.claim();
  expect(await s.db.select({ next: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, yearly))).toEqual([{ next: MONTH.end }]);
});

test("a held schedule starts no Job meanwhile, and fires once at the end of the hold for its latest time", async () => {
  const s = await setup();
  const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") });
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(0);
  expect((await s.db.select({ next: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, schedule)))[0]!.next).toEqual(NEXT_HOUR);
  // A new month, hours after it began: one Job, for the latest hour.
  s.clock.set(new Date("2026-12-01T03:30:00Z"));
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(1);
  // Checked up to now: the hours it missed make no more Jobs.
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(1);
});

test("a spent budget never holds a person's schedule on their own subscription, only one that runs on the workspace's key", async () => {
  const s = await setup(thisMonth());
  const at = { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") };
  await s.db.insert(subscriptionEnrollments).values({
    id: "enr",
    workspaceId: s.workspaceId,
    runnerId: s.runnerId,
    userId: s.ownerId,
    harness: "claude-code",
    identity: `sha256:${"a".repeat(64)}`,
  });
  const own = await s.trigger("schedule", at);
  const onKey = await s.trigger("schedule", { ...at, workspaceKey: true });
  // The runner has the workspace's key for the model, so a rule can match it.
  await s.db
    .update(runners)
    .set({ clis: { claude: "2.1.248", modelKeys: ["anthropic"] } })
    .where(eq(runners.id, s.runnerId));
  // Two "Match tags" agents: one takes the subscription first, the other only the workspace's keys.
  const tagged = async (name: string, billing: ("user" | "workspace")[]) => {
    const agent = await call(router.agents.create, { name, harnessId: s.agent.harnessId, systemPrompt: "" }, { context: s.context });
    await s.db
      .update(agents)
      .set({ modelRule: { v: 1, class: [], provider: ["anthropic"], billing, harness: [], effort: null } })
      .where(eq(agents.id, agent.id));
    return s.trigger("schedule", at, agent.id);
  };
  const matched = await tagged("Matched", []);
  const metered = await tagged("Metered", ["workspace"]);
  const started = await s.scheduler.claim();
  expect(await Promise.all([own, onKey, matched, metered].map(s.jobsOf))).toEqual([1, 0, 1, 0]);
  // Their Jobs start, on the subscription.
  for (const runId of started) await s.engine.continueRun(runId);
  const steps = await s.db
    .select({ status: stepRuns.status, placement: stepRuns.placement })
    .from(stepRuns)
    .where(and(inArray(stepRuns.runId, started), eq(stepRuns.nodeId, JOB_STEP)));
  const placed = { status: "running", placement: { kind: "personal", enrollmentId: "enr", actorId: s.ownerId } };
  expect(steps).toEqual([placed, placed]);
  const listed = await call(router.triggers.list, { agentId: s.agent.id }, { context: s.context });
  expect(Object.fromEntries(listed.map((t) => [t.id, t.waitingForBudget]))).toEqual({ [own]: false, [onKey]: true });
});

test("a spent budget holds a rule's schedule while its owner's subscription needs a new sign-in, and it runs on the workspace's key once the budget goes", async () => {
  const s = await setup(thisMonth());
  await s.db.insert(subscriptionEnrollments).values({
    id: "enr",
    workspaceId: s.workspaceId,
    runnerId: s.runnerId,
    userId: s.ownerId,
    harness: "claude-code",
    identity: `sha256:${"a".repeat(64)}`,
    signInNeeded: true,
  });
  await s.db
    .update(runners)
    .set({ clis: { claude: "2.1.248", modelKeys: ["anthropic"] } })
    .where(eq(runners.id, s.runnerId));
  await s.db
    .update(agents)
    .set({ modelRule: { v: 1, class: [], provider: ["anthropic"], billing: [], harness: [], effort: null } })
    .where(eq(agents.id, s.agent.id));
  const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") });
  expect(await s.scheduler.claim()).toEqual([]);
  expect(await s.jobsOf(schedule)).toBe(0);

  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: s.context });
  // Its schedules come due at that change's instant.
  s.clock.set(new Date());
  const started = await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(1);
  for (const runId of started) await s.engine.continueRun(runId);
  const steps = await s.db
    .select({ matched: stepRuns.matched, placement: stepRuns.placement })
    .from(stepRuns)
    .where(and(inArray(stepRuns.runId, started), eq(stepRuns.nodeId, JOB_STEP)));
  expect(steps).toEqual([{ matched: expect.objectContaining({ billing: "workspace" }), placement: { kind: "workspace" } }]);
});

test("a spent budget doesn't hold a rule's schedule that matches no connection: it fires and says so", async () => {
  const s = await setup(thisMonth());
  await s.db
    .update(agents)
    .set({ modelRule: { v: 1, class: [], provider: ["openai"], billing: [], harness: [], effort: null } })
    .where(eq(agents.id, s.agent.id));
  const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") });
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(1);
});

test.each(["its owner signs in again", "it leaves the workspace's key", "its agent moves to a model that doesn't charge"])(
  "a held schedule goes on at its next time once its work costs nothing: %s",
  async (way) => {
    const s = await setup();
    const signingIn = way === "its owner signs in again";
    await s.db.insert(subscriptionEnrollments).values({
      id: "enr",
      workspaceId: s.workspaceId,
      runnerId: s.runnerId,
      userId: s.ownerId,
      harness: "claude-code",
      identity: `sha256:${"a".repeat(64)}`,
      signInNeeded: signingIn,
    });
    if (signingIn) {
      await s.db
        .update(runners)
        .set({ clis: { claude: "2.1.248", modelKeys: ["anthropic"] } })
        .where(eq(runners.id, s.runnerId));
      await s.db
        .update(agents)
        .set({ modelRule: { v: 1, class: [], provider: ["anthropic"], billing: [], harness: [], effort: null } })
        .where(eq(agents.id, s.agent.id));
    }
    const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z"), workspaceKey: !signingIn });
    await s.scheduler.claim();
    expect(await s.jobsOf(schedule)).toBe(0);

    if (signingIn) await s.db.update(subscriptionEnrollments).set({ signInNeeded: false });
    else if (way === "it leaves the workspace's key") await s.db.update(triggers).set({ workspaceKey: false }).where(eq(triggers.id, schedule));
    else {
      const local = await call(
        router.harnesses.create,
        { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
        { context: s.context },
      );
      await s.db.insert(modelPrices).values({ harnessId: local.id, model: "m", free: true });
      await s.db.update(agents).set({ harnessId: local.id }).where(eq(agents.id, s.agent.id));
    }
    s.clock.set(new Date("2026-11-05T11:05:00Z"));
    await s.scheduler.claim();
    expect(await s.jobsOf(schedule)).toBe(1);
  },
);

test("21 held schedules don't keep another workspace's due one from firing", async () => {
  const s = await setup();
  const { b } = await secondWorkspace(s.context, "ws_b");
  const { harnessId } = await harnessIn(s.db, "ws_b", s.ownerId);
  await s.db.insert(agents).values({ id: "agent_b", workspaceId: "ws_b", ownerId: s.ownerId, name: "Elsewhere", harnessId, systemPrompt: "" });
  const held = await Promise.all(
    Array.from({ length: 21 }, (_, i) => s.trigger("schedule", { nextFireAt: new Date(PAST.getTime() - (i + 1) * 60_000), lastCheckedAt: PAST })),
  );
  const due = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") }, "agent_b");
  expect(b.workspaceId).toBe("ws_b");
  await s.scheduler.claim();
  await s.scheduler.claim();
  expect(await s.jobsOf(due)).toBe(1);
  expect((await s.db.select({ id: runs.id }).from(runs).where(inArray(runs.triggerId, held))).length).toBe(0);
  // Once each was moved to its next time, none comes due again before it.
  expect(new Set((await s.db.select({ next: triggers.nextFireAt }).from(triggers).where(inArray(triggers.id, held))).map((t) => t.next!.getTime()))).toEqual(
    new Set([NEXT_HOUR.getTime()]),
  );
});

test("a raised budget brings a held schedule back at once", async () => {
  const month = thisMonth();
  const s = await setup(month);
  const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") });
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(0);
  expect((await s.db.select({ next: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, schedule)))[0]!.next).toEqual(
    nextFireAfter("0 * * * *", "UTC", s.clock.now()),
  );
  const release = await s.db.transaction(async (tx) => {
    await tx.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
    return s.engine.budgetChanged(tx, s.workspaceId);
  });
  await release();
  s.clock.set(new Date());
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(1);
});

test("a manual start under a reached budget makes a Job, held before its session starts, and counted", async () => {
  const s = await setup(thisMonth());
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: s.agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: s.context });
  await s.engine.idle();
  const steps = await s.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId)));
  expect(steps.some((step) => step.pendingAction?.paused === "budget" && step.sessionId === null)).toBe(true);
  expect((await s.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("running");
  expect(await waitingCounts(s.db, s.workspaceId)).toMatchObject({ jobs: 1, chats: 0 });
});

test("a one-at-a-time trigger's items wait behind its paused Job, and say so only while the budget holds them", async () => {
  const s = await setup();
  const poll = await s.trigger("poll", { nextFireAt: new Date("2026-11-06T00:00:00Z"), concurrency: "one-at-a-time" });
  await s.db.insert(runs).values({
    id: "run_paused",
    workspaceId: s.workspaceId,
    ownerId: s.ownerId,
    source: "agent",
    version: 1,
    agentId: s.agent.id,
    triggerId: poll,
    status: "running",
  });
  await s.db.insert(pollItems).values({ id: "item", ownerId: s.ownerId, triggerId: poll, itemId: "m2", content: "{}", firstSeen: PAST, status: "deferred" });
  await s.scheduler.claim();
  expect(await s.db.select({ status: pollItems.status, message: pollItems.message }).from(pollItems)).toEqual([
    { status: "deferred", message: waitingAt(WORKSPACE) },
  ]);
  // The budget lets it go: it still waits, behind its trigger's Job, and no longer for the budget.
  await s.db.update(spendingLimits).set({ amountCents: 1000 }).where(eq(spendingLimits.id, "lim"));
  await s.scheduler.claim();
  expect(await s.db.select({ status: pollItems.status, heldBy: pollItems.heldBy, message: pollItems.message }).from(pollItems)).toEqual([
    { status: "deferred", heldBy: null, message: null },
  ]);
});

test("a budget of $0 holds a trigger before any call made the month's row", async () => {
  const s = await setup();
  await s.db.delete(spending);
  await s.db.update(spendingLimits).set({ amountCents: 0 }).where(eq(spendingLimits.id, "lim"));
  const schedule = await s.trigger("schedule", { nextFireAt: PAST, lastCheckedAt: new Date("2026-11-05T07:30:00Z") });
  await s.scheduler.claim();
  expect(await s.jobsOf(schedule)).toBe(0);
  expect((await s.db.select({ next: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, schedule)))[0]!.next).toEqual(NEXT_HOUR);
});
