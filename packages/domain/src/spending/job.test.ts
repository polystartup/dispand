import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { agents, questions, roots, runs, spending, spendingCalls, stepRuns, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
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
      told: null,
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
      told: null,
      id: "agent_writer",
      waiting: { jobs: 0, chats: 0, consults: 0, workflowRuns: 0, pollItems: 0, tableChanges: 0 },
    },
  ]);
  // Writer's day reached its Inbox item, to the owner: told, then waiting.
  const [owner$] = await owner.db.select({ name: user.name }).from(user).where(eq(user.id, owner.ownerId));
  await owner.db.insert(questions).values({
    id: "q_reached",
    ownerId: owner.ownerId,
    addresseeId: owner.ownerId,
    spendingId: "spend_day",
    placement: "notifications",
    kind: "notice",
    payload: { kind: "notice", notice: "reached" } as never,
    status: "pending",
  });
  const told = async () => (await call(router.spending.job, { runId: "run_held" }, { context: owner })).holds.map((h) => ("told" in h ? h.told : null));
  expect(await told()).toEqual([null, { name: owner$!.name, waited: false }]);
  await owner.db
    .update(questions)
    .set({ status: "answered", answer: { kind: "notice", action: "waited" } as never, answeredBy: { type: "user", userId: owner.ownerId } })
    .where(eq(questions.id, "q_reached"));
  expect(await told()).toEqual([null, { name: owner$!.name, waited: true }]);
  // A next call bigger than Writer's whole day: no reset lets it go.
  // Its two steps' next calls differ: Writer's day is told once, as never fitting.
  await job(owner, "run_never", harnessId, [{ pendingAction: atBudget }, { pendingAction: { ...atBudget, need: 20_000 } }]);
  expect((await call(router.spending.job, { runId: "run_never" }, { context: owner })).holds.map((h) => "never" in h && h.never)).toEqual([false, true]);
  // Each step keeps its own: only the second one's next call can't fit Writer's day.
  const steps = (await call(router.spending.job, { runId: "run_never" }, { context: owner })).held;
  expect(steps.map((s) => [s.stepRunId, s.holds.map((h) => "never" in h && h.never)])).toEqual([
    ["run_never_1", [false, false]],
    ["run_never_2", [false, true]],
  ]);
  // At its limit per Job ($5 by default) once it spent it.
  await job(owner, "run_limit", harnessId, [{ pendingAction: { kind: "deliver", paused: "jobLimit", need: 10_000 } }]);
  await owner.db.insert(spendingCalls).values(call$(owner, { id: "c_limit", runId: "run_limit", stepRunId: "run_limit_1", costMicros: 5_000_000 }));
  const read = await call(router.spending.job, { runId: "run_limit" }, { context: owner });
  expect(read).toMatchObject({ paused: "step", holds: [{ scope: "jobLimit", cents: 500 }] });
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
