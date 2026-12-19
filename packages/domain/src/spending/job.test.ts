import { call } from "@orpc/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, harnesses, questions, roots, runners, runs, spending, spendingCalls, stepRuns, user, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { fakeModel, say } from "../cloud/test-model.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { jobStepOf, ownerContext, personContext } from "../runners/test-support.ts";
import { periodOf } from "./periods.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** A recorded call of the owner's workspace, now, of Writer: `given` names its id, run, step and cost. */
const call$ = (
  owner: Owner,
  given: Pick<typeof spendingCalls.$inferInsert, "id" | "runId" | "stepRunId" | "costMicros"> & Partial<typeof spendingCalls.$inferInsert>,
) => ({
  workspaceId: owner.workspaceId,
  at: new Date(),
  agentId: "agent_writer",
  model: "m",
  inputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 5,
  ...given,
});

/** The owner's agent "Writer" on a cloud harness. */
async function writer(owner: Owner) {
  const made = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  await owner.db
    .insert(agents)
    .values({ id: "agent_writer", workspaceId: owner.workspaceId, harnessId: made.id, ownerId: owner.ownerId, name: "Writer", systemPrompt: "" });
  return made.id;
}

/** A running Job of Writer, its steps (`id`_1, `id`_2…) each with `pendingAction` and `placement`. */
async function job(owner: Owner, id: string, harnessId: string, steps: { pendingAction?: unknown; placement?: unknown }[], rootId?: string) {
  await owner.db
    .insert(runs)
    .values({ id, workspaceId: owner.workspaceId, ownerId: owner.ownerId, source: "agent", agentId: "agent_writer", version: 1, status: "running", rootId });
  await owner.db.insert(stepRuns).values(
    steps.map((s, i) => ({
      id: `${id}_${i + 1}`,
      runId: id,
      nodeId: `n${i + 1}`,
      status: "running" as const,
      harnessId,
      pendingAction: (s.pendingAction ?? null) as never,
      placement: (s.placement ?? null) as never,
    })),
  );
}

test("a Job's spend by step, with its size estimate, and whose personal subscription it ran on", async () => {
  const owner = await ownerContext();
  const harnessId = await writer(owner);
  await job(owner, "run_job", harnessId, [{}, { placement: { kind: "personal", enrollmentId: "e", actorId: owner.ownerId } }]);
  await owner.db.insert(spendingCalls).values([
    call$(owner, { id: "c_1", runId: "run_job", stepRunId: "run_job_1", costMicros: 150_000 }),
    call$(owner, { id: "c_2", runId: "run_job", stepRunId: "run_job_1", costMicros: 40_000, estimated: true, planLogin: true }),
    // A person's own subscription costs nothing.
    call$(owner, { id: "c_3", runId: "run_job", stepRunId: "run_job_2", costMicros: 90_000, personal: true }),
  ]);
  const read = await call(router.spending.job, { runId: "run_job" }, { context: owner });
  expect(read).toMatchObject({
    spend: { estimatedMicros: 150_000, subscriptionMicros: 40_000 },
    limitCents: 500,
    subscription: { yours: true },
    paused: null,
    holds: [],
  });
  expect(read.steps).toEqual([{ stepRunId: "run_job_1", spend: { estimatedMicros: 150_000, subscriptionMicros: 40_000 }, sizeEstimated: true }]);
  // To a manager reading it, the subscriber is named.
  const manager = await personContext(owner, "mia", "manager");
  const [subscriber] = await owner.db.select({ name: user.name }).from(user).where(eq(user.id, owner.ownerId));
  expect((await call(router.spending.job, { runId: "run_job" }, { context: manager })).subscription).toEqual({ yours: false, name: subscriber!.name });
  // A former member isn't.
  await personContext(owner, "bo", "member");
  await owner.db
    .update(stepRuns)
    .set({ placement: { kind: "personal", enrollmentId: "e", actorId: "bo" } as never })
    .where(eq(stepRuns.id, "run_job_2"));
  expect((await call(router.spending.job, { runId: "run_job" }, { context: manager })).subscription).toEqual({ yours: false, name: "bo" });
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "bo"));
  expect((await call(router.spending.job, { runId: "run_job" }, { context: manager })).subscription).toEqual({ yours: false, name: null });
});

test("a Job names the models that answered each step, first used first, a personal subscription's too", async () => {
  const owner = await ownerContext();
  const harnessId = await writer(owner);
  await job(owner, "run_models", harnessId, [{}, { placement: { kind: "personal", enrollmentId: "e", actorId: owner.ownerId } }]);
  const at = (second: number) => new Date(Date.UTC(2026, 10, 7, 9, 0, second));
  const made = (id: string, step: number, model: string, second: number, over = {}) =>
    call$(owner, { id, runId: "run_models", stepRunId: `run_models_${step}`, costMicros: 0, model, at: at(second), ...over });
  await owner.db
    .insert(spendingCalls)
    .values([made("m_1", 1, "z-large", 1), made("m_2", 1, "a-small", 2), made("m_3", 1, "z-large", 3), made("m_4", 2, "own", 4, { personal: true })]);
  expect((await call(router.spending.job, { runId: "run_models" }, { context: owner })).models).toEqual([
    { stepRunId: "run_models_1", model: "z-large" },
    { stepRunId: "run_models_1", model: "a-small" },
    { stepRunId: "run_models_2", model: "own" },
  ]);
});

test("a paused Job names each limit holding it once, with its reset; its limit per Job, without one", async () => {
  const owner = await ownerContext();
  const harnessId = await writer(owner);
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 1 } }, { context: owner });
  const now = new Date();
  const day = await periodOf(owner.db, "day", "UTC", now);
  const month = await periodOf(owner.db, "month", "UTC", now);
  const row = { workspaceId: owner.workspaceId, settledMicros: 50_000_000 };
  // Both the workspace's month and Writer's day are spent.
  await owner.db.insert(spending).values([
    { ...row, id: "spend_month", scope: "workspace", period: null, periodStart: month.start, periodEnd: month.end },
    { ...row, id: "spend_day", scope: "agent", agentId: "agent_writer", period: "day", periodStart: day.start, periodEnd: day.end },
  ]);
  const atBudget = { kind: "deliver", paused: "budget" };
  // Two steps held by the same budgets: each told once.
  await job(owner, "run_held", harnessId, [{ pendingAction: atBudget }, { pendingAction: atBudget }]);
  expect((await call(router.spending.job, { runId: "run_held" }, { context: owner })).holds).toEqual([
    {
      scope: "workspace",
      period: "month",
      name: null,
      cents: 5_000,
      resetsAt: month.end,
      never: false,
      chosen: null,
      id: null,
      // Its steps' marks name no budget: the workspace's holds them.
      waiting: { jobs: 1, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 },
    },
    {
      scope: "agent",
      period: "day",
      name: "Writer",
      cents: 1,
      resetsAt: day.end,
      never: false,
      chosen: null,
      id: "agent_writer",
      waiting: { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 },
    },
  ]);
  // Writer's day has its Inbox item: nothing while it waits, then what its answerer chose.
  const [owner$] = await owner.db.select({ name: user.name }).from(user).where(eq(user.id, owner.ownerId));
  await owner.db.insert(questions).values({
    id: "q_reached",
    spendingId: "spend_day",
    placement: "notifications",
    kind: "notice",
    payload: { kind: "notice", notice: "reached", period: "day", end: day.end.toISOString(), timeZone: "UTC" } as never,
    status: "pending",
  });
  const chosen = async () => (await call(router.spending.job, { runId: "run_held" }, { context: owner })).holds.map((h) => ("chosen" in h ? h.chosen : null));
  const item = { name: owner$!.name, period: "day", end: day.end.toISOString(), timeZone: "UTC" };
  expect(await chosen()).toEqual([null, null]);
  await owner.db
    .update(questions)
    .set({ status: "answered", answer: { kind: "notice", action: "waited" } as never, answeredBy: { type: "user", userId: owner.ownerId } })
    .where(eq(questions.id, "q_reached"));
  expect(await chosen()).toEqual([null, { ...item, answer: { kind: "notice", action: "waited" } }]);
  // A next call bigger than Writer's whole day: no reset lets it go.
  // Its two steps' next calls differ: Writer's day is told once, as never fitting.
  await job(owner, "run_never", harnessId, [{ pendingAction: atBudget }, { pendingAction: { ...atBudget, need: 20_000 } }]);
  expect((await call(router.spending.job, { runId: "run_never" }, { context: owner })).holds.map((h) => "never" in h && h.never)).toEqual([false, true]);
  // Each step keeps its own: only the second one's next call can't fit Writer's day.
  const steps = (await call(router.spending.job, { runId: "run_never" }, { context: owner })).held;
  // Matched by step id, whatever order the steps come in.
  expect(Object.fromEntries(steps.map((s) => [s.stepRunId, s.holds.map((h) => "never" in h && h.never)]))).toEqual({
    run_never_1: [false, false],
    run_never_2: [false, true],
  });
  // At its limit per Job ($5 by default) once it spent it.
  await job(owner, "run_limit", harnessId, [{ pendingAction: { kind: "deliver", paused: "jobLimit", need: 10_000 } }]);
  await owner.db.insert(spendingCalls).values(call$(owner, { id: "c_limit", runId: "run_limit", stepRunId: "run_limit_1", costMicros: 5_000_000 }));
  const read = await call(router.spending.job, { runId: "run_limit" }, { context: owner });
  expect(read).toMatchObject({ paused: "step", holds: [{ scope: "jobLimit", cents: 500 }] });
});

test("a Job held by a budget not spent yet says only its next call doesn't fit", async () => {
  const owner = await ownerContext();
  const harnessId = await writer(owner);
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 100 } }, { context: owner });
  const day = await periodOf(owner.db, "day", "UTC", new Date());
  // $0.99 of Writer's $1 day spent: a next call of $0.02 doesn't fit, yet the day isn't spent.
  await owner.db.insert(spending).values({
    workspaceId: owner.workspaceId,
    settledMicros: 990_000,
    id: "spend_day",
    scope: "agent",
    agentId: "agent_writer",
    period: "day",
    periodStart: day.start,
    periodEnd: day.end,
  });
  const short = { kind: "deliver", paused: "budget", need: 20_000 };
  await job(owner, "run_short", harnessId, [{ pendingAction: short }]);
  expect((await call(router.spending.job, { runId: "run_short" }, { context: owner })).holds).toMatchObject([{ scope: "agent", never: false, short: true }]);
  // Told once for two steps; a step whose call needs more than the whole day makes it `never`, not `short`.
  await job(owner, "run_both", harnessId, [{ pendingAction: short }, { pendingAction: short }]);
  expect((await call(router.spending.job, { runId: "run_both" }, { context: owner })).holds).toMatchObject([{ never: false, short: true }]);
  await job(owner, "run_mixed", harnessId, [{ pendingAction: short }, { pendingAction: { ...short, need: 2_000_000 } }]);
  expect((await call(router.spending.job, { runId: "run_mixed" }, { context: owner })).holds[0]).toMatchObject({ never: true });
  expect((await call(router.spending.job, { runId: "run_mixed" }, { context: owner })).holds[0]).not.toHaveProperty("short");
  // Once the day is spent, it is reached again.
  await owner.db.update(spending).set({ settledMicros: 1_000_000 });
  expect((await call(router.spending.job, { runId: "run_short" }, { context: owner })).holds[0]).not.toHaveProperty("short");
});

test("the lists carry each run's spend, and whether it is paused, at a checkpoint or a step", async () => {
  const owner = await ownerContext();
  const harnessId = await writer(owner);
  await owner.db.insert(roots).values({ id: "root_paused", workspaceId: owner.workspaceId, ownerId: owner.ownerId, kind: "user", state: "paused" });
  await job(owner, "run_checkpoint", harnessId, [{}], "root_paused");
  await job(owner, "run_paused", harnessId, [{ pendingAction: { kind: "deliver", paused: "off" } }]);
  // Working again: no longer paused.
  await job(owner, "run_going", harnessId, [{ pendingAction: { kind: "deliver" } }]);
  await owner.db.insert(spendingCalls).values([call$(owner, { id: "c_1", runId: "run_going", stepRunId: "run_going_1", costMicros: 20_000, planLogin: true })]);
  const list = await call(router.runs.list, { agentId: "agent_writer" }, { context: owner });
  const marks = Object.fromEntries(list.map((r) => [r.id, { spend: r.spend, paused: r.paused }]));
  expect(marks).toEqual({
    run_checkpoint: { spend: { estimatedMicros: 0, subscriptionMicros: 0 }, paused: "checkpoint" },
    run_paused: { spend: { estimatedMicros: 0, subscriptionMicros: 0 }, paused: "step" },
    run_going: { spend: { estimatedMicros: 0, subscriptionMicros: 20_000 }, paused: null },
  });
});

test("Stem, held because its model has no price, says so, and goes on once a manager prices the model", async () => {
  const owner = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "", maxTokens: 1000 } as never,
    { context: owner },
  );
  const stem = await call(router.agents.create, { name: "Stem", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  await owner.db.update(agents).set({ builtIn: "assistant", ownerId: owner.ownerId }).where(eq(agents.id, stem.id));
  // A cent a day: at the dearest listed rates, its first call's worst case doesn't fit.
  await call(router.spending.setBudget, { scope: "agent", agentId: stem.id, budget: { period: "day", cents: 1 } }, { context: owner });
  const model = fakeModel(say("Done."));
  const engine = createEngine(owner.db, owner.hub, owner.secrets, owner.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const context = { ...owner, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: stem.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  await vi.waitFor(async () => expect((await jobStepOf(engine.db, runId)).pendingAction?.paused).toBe("budget"));
  const read = await call(router.spending.job, { runId }, { context: owner });
  expect(read.unpriced).toBe("cloud");
  expect(read.held.map((h) => h.unpriced)).toEqual(["cloud"]);
  // A price of almost nothing: the call fits, and the price change lets it go on.
  const rate = 1;
  await call(
    router.spending.setPrice,
    { harnessId: harness.id, model: "m", price: { input: rate, output: rate, cacheRead: rate, cacheWrite: rate } },
    { context },
  );
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(model.inputs).toHaveLength(1);
  expect((await call(router.spending.job, { runId }, { context: owner })).unpriced).toBe(false);
});

test("a CLI's step held at a budget says its model has no price while its last report had none; the Job's spend says part of it had none", async () => {
  const owner = await ownerContext();
  await owner.db.insert(runners).values({ id: "runner_1", workspaceId: owner.workspaceId, ownerId: owner.ownerId, name: "laptop" });
  await owner.db
    .insert(harnesses)
    .values({
      id: "harness_codex",
      ownerId: owner.ownerId,
      workspaceId: owner.workspaceId,
      name: "Codex",
      runnerId: "runner_1",
      kind: "codex",
      permissionMode: "default",
    });
  await owner.db
    .insert(agents)
    .values({ id: "agent_writer", workspaceId: owner.workspaceId, harnessId: "harness_codex", ownerId: owner.ownerId, name: "Writer", systemPrompt: "" });
  // Writer's day is spent: its step is held there.
  await call(router.spending.setBudget, { scope: "agent", agentId: "agent_writer", budget: { period: "day", cents: 1 } }, { context: owner });
  const day = await periodOf(owner.db, "day", "UTC", new Date());
  await owner.db.insert(spending).values({
    workspaceId: owner.workspaceId,
    settledMicros: 50_000,
    id: "spend_day",
    scope: "agent",
    agentId: "agent_writer",
    period: "day",
    periodStart: day.start,
    periodEnd: day.end,
  });
  await job(owner, "run_cli", "harness_codex", [{ pendingAction: { kind: "deliver", paused: "budget" } }]);
  const report = (id: string, second: number, priceNotSet: boolean) =>
    call$(owner, {
      id,
      runId: "run_cli",
      stepRunId: "run_cli_1",
      costMicros: 10_000,
      model: "gpt-unlisted",
      at: new Date(Date.now() - 60_000 + second * 1000),
      priceNotSet,
    });
  await owner.db.insert(spendingCalls).values([report("c_1", 1, false), report("c_2", 2, true)]);
  const read = await call(router.spending.job, { runId: "run_cli" }, { context: owner });
  expect(read).toMatchObject({ unpriced: "cli", priceNotSet: true });
  expect(read.held.map((h) => [h.stepRunId, h.unpriced])).toEqual([["run_cli_1", "cli"]]);
  // Its last report priced (the list prices its model now): its pause no longer says so; its spend still holds the dearer calls.
  await owner.db.insert(spendingCalls).values(report("c_3", 3, false));
  expect(await call(router.spending.job, { runId: "run_cli" }, { context: owner })).toMatchObject({
    unpriced: false,
    priceNotSet: true,
    held: [{ unpriced: false }],
  });
});
