import { call } from "@orpc/server";
import { and, eq, gt, isNull, lte, or } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, questions, runs, spending, spendingCalls, spendingLimits, spendingReservations, stepRuns, triggers, workspaces } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import type { Engine } from "../engine/engine.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, jobIdentity, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { callHeld, workspaceMonth } from "./holds.ts";
import { recordCall } from "./ledger.ts";
import { agentLimitsOf, triggerLimitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { setTimeZone } from "./settings.ts";
import { listPrice, priceOf } from "./prices.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** A cloud harness of the owner's workspace on an endpoint of its own, whose model `m` costs $1 per million tokens of every kind. */
async function endpoint(context: Owner) {
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const $1 = 1_000_000;
  await call(router.spending.setPrice, { harnessId: harness.id, model: "m", price: { input: $1, output: $1, cacheRead: $1, cacheWrite: $1 } }, { context });
  return { id: harness.id, kind: "openai-compatible" as const };
}

const tools: ToolCaller = {
  specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
  call: async () => ({ text: "ok", isError: false }),
};

/** A model call that costs $0.10 on `endpoint`, and asks for one more tool call. */
const paid: Script = () => ({ toolCalls: [{ id: `c_${Math.random()}`, name: "Tool", args: {} }], usage: { input: 100_000, output: 0 } });

/** A workflow with one agent step, and an engine on `model`, whose requests carry it. */
async function engineOn(model: ReturnType<typeof fakeModel>) {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent.id, prompt: "Write a note." }],
    edges: [{ from: "n_go", to: "n_note" }],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def }, { context: owner });
  const engine = createEngine(owner.db, owner.hub, owner.secrets, owner.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  return { context: { ...owner, engine }, engine, workflow, agent };
}

const note = async (engine: Engine, runId: string) =>
  (
    await engine.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_note")))
  )[0]!;
const statusOf = async (engine: Engine, runId: string) => (await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status;

/** One write of each kind a manager makes here, for the role checks. */
const writes = (harnessId: string, agentId: string, triggerId: string) =>
  [
    [router.spending.setBudget, { scope: "workspace", cents: 18_000 }],
    [router.spending.setBudget, { scope: "agent", agentId, budget: { period: "day", cents: 300 } }],
    [router.spending.setBudget, { scope: "trigger", triggerId, budget: { period: "day", cents: 100 } }],
    [router.spending.setJobLimit, { scope: "workspace", cents: 1000 }],
    [router.spending.setJobLimit, { scope: "agent", agentId, cents: 200 }],
    [router.spending.setJobLimit, { scope: "trigger", triggerId, cents: 50 }],
    [router.spending.setTimeZone, { timeZone: "Europe/Paris" }],
    [router.spending.setPrice, { harnessId, model: "m", price: { free: true } }],
  ] as const;

/** An agent of the owner's workspace on `harnessId`. */
const agentOn = (context: Owner, harnessId: string, name = "Writer") => call(router.agents.create, { name, harnessId, systemPrompt: "" }, { context });

/** A trigger of `agentId`: a button, or a chat. */
const triggerOn = async (context: Owner, agentId: string, name = "Mail", placement: "button" | "chat" = "button") =>
  (await call(router.triggers.create, { name, agentId, instructions: "Go", config: { kind: "manual", placement } }, { context })).id;

test("a member reads the workspace's limits, its month and its prices; only a manager or the owner changes them", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  const agent = await agentOn(owner, harness.id);
  const trigger = await triggerOn(owner, agent.id);
  const member = await personContext(owner, "mia", "member");
  expect(await call(router.spending.workspace, undefined, { context: member })).toMatchObject({
    budget: { cents: 5000, period: "month" },
    budgetSet: false,
    jobLimitCents: 500,
    timeZone: "UTC",
    timeZoneSet: false,
    month: { spentMicros: 0, estimatedMicros: 0, subscriptionMicros: 0, limitMicros: 50_000_000, leftMicros: 50_000_000, reached: false, since: null },
  });
  expect((await call(router.spending.prices, undefined, { context: member }))[0]!.models).toEqual([
    { model: "m", rates: { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 }, set: true, free: false, notSet: false },
  ]);
  for (const [procedure, input] of writes(harness.id, agent.id, trigger))
    await expect(call(procedure as never, input, { context: member })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.managerOnly" } });

  const manager = await personContext(owner, "max", "manager");
  for (const [procedure, input] of writes(harness.id, agent.id, trigger)) await call(procedure as never, input, { context: manager });
  expect(await call(router.spending.workspace, undefined, { context: member })).toMatchObject({
    budget: { cents: 18_000, period: "month" },
    budgetSet: true,
    jobLimitCents: 1000,
    timeZone: "Europe/Paris",
    timeZoneSet: true,
  });
  expect((await owner.db.select({ setBy: spendingLimits.setBy }).from(spendingLimits)).map((l) => l.setBy)).toEqual(Array(6).fill("max"));
  expect(await agentLimitsOf(owner.db, owner.workspaceId, agent.id)).toEqual({ budget: { cents: 300, period: "day" }, jobLimitCents: 200 });
  expect(await triggerLimitsOf(owner.db, owner.workspaceId, trigger, new Date())).toEqual({
    budget: { cents: 100, period: "day" },
    jobLimitCents: 50,
    endsAt: null,
  });
  // The owner may too, and a removal is kept as "none".
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: owner });
  expect(await call(router.spending.workspace, undefined, { context: member })).toMatchObject({
    budget: null,
    budgetSet: true,
    month: { limitMicros: null, leftMicros: null },
  });
});

test("a Job, even one whose person manages the workspace, changes none of them", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  const agent = await agentOn(owner, harness.id);
  const trigger = await triggerOn(owner, agent.id);
  const job = { ...owner, job: await jobIdentity(owner) };
  // It reads them, as its person may.
  await call(router.spending.workspace, undefined, { context: job });
  for (const [procedure, input] of writes(harness.id, agent.id, trigger))
    await expect(call(procedure as never, input, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "auth.personOnly" } });
  expect(await owner.db.select().from(spendingLimits)).toEqual([]);
});

/** A recorded call of the owner's workspace costing `micros`, at `at`, through a runner's plan login or not. */
const ledgerRow = (context: Owner, id: string, at: Date, micros: number, planLogin: boolean) => ({
  id,
  workspaceId: context.workspaceId,
  at,
  runId: "run_gone",
  stepRunId: "step_gone",
  model: "m",
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
  costMicros: micros,
  planLogin,
});

test("the month's figure splits estimated spend from subscription use, and the parts add up to the sum", async () => {
  const context = await ownerContext();
  const now = new Date();
  const month = await periodOf(context.db, "month", "UTC", now);
  const lastMonth = new Date(month.start.getTime() - 1000);
  await context.db.insert(spending).values({
    id: "spend_month",
    workspaceId: context.workspaceId,
    scope: "workspace",
    periodStart: month.start,
    periodEnd: month.end,
    settledMicros: 152_660_000,
  });
  await context.db
    .insert(spendingCalls)
    .values([
      ledgerRow(context, "call_key", now, 139_660_000, false),
      ledgerRow(context, "call_plan", now, 13_000_000, true),
      ledgerRow(context, "call_old_plan", lastMonth, 9_000_000, true),
    ]);
  await call(router.spending.setBudget, { scope: "workspace", cents: 18_000 }, { context });
  const figure = (await call(router.spending.workspace, undefined, { context })).month;
  expect(figure).toMatchObject({
    start: month.start,
    end: month.end,
    spentMicros: 152_660_000,
    estimatedMicros: 139_660_000,
    subscriptionMicros: 13_000_000,
    limitMicros: 180_000_000,
    leftMicros: 27_340_000,
    reached: false,
  });
  expect(figure.estimatedMicros + figure.subscriptionMicros).toBe(figure.spentMicros);
});

test("the first month says since when it counts: an upgraded workspace's start, else its first call", async () => {
  const context = await ownerContext();
  const now = new Date();
  const month = await periodOf(context.db, "month", "UTC", now);
  const since = async () => (await call(router.spending.workspace, undefined, { context })).month.since;
  // Made after budgets came, and no call yet.
  expect(await since()).toBeNull();
  await context.db.insert(spendingCalls).values(ledgerRow(context, "call_first", now, 1, false));
  expect(await since()).toEqual(now);
  // Upgraded this month: counted from then.
  await context.db.update(workspaces).set({ budgetsSince: month.start }).where(eq(workspaces.id, context.workspaceId));
  expect(await since()).toEqual(month.start);
  // Upgraded before this month: not its first month.
  await context.db
    .update(workspaces)
    .set({ budgetsSince: new Date(month.start.getTime() - 1000) })
    .where(eq(workspaces.id, context.workspaceId));
  expect(await since()).toBeNull();
});

test("lowering the budget below the spend pauses the next work at once, and opens no item", async () => {
  const model = fakeModel(paid, paid, say("Done."), say("Second."));
  const { context, engine, workflow } = await engineOn(model);
  const first = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect(await statusOf(engine, first)).toBe("succeeded"));
  // $0.20 spent; $0.10 is below it.
  await call(router.spending.setBudget, { scope: "workspace", cents: 10 }, { context });
  const second = await engine.startRun(workflow.id);
  await vi.waitFor(async () =>
    expect((await note(engine, second)).pendingAction).toEqual({ kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } }),
  );
  expect(model.inputs).toHaveLength(3);
  expect(await context.db.select().from(questions)).toEqual([]);
});

test("raising the budget lets the work it held go on at once", async () => {
  const model = fakeModel(paid, say("Done."));
  const { context, engine, workflow } = await engineOn(model);
  await call(router.spending.setBudget, { scope: "workspace", cents: 5 }, { context });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await note(engine, runId)).pendingAction?.paused).toBe("budget"));
  await engine.idle();
  await call(router.spending.setBudget, { scope: "workspace", cents: 1000 }, { context });
  // No tick: the write itself releases it.
  await vi.waitFor(async () => expect(await statusOf(engine, runId)).toBe("succeeded"));
  expect(model.inputs).toHaveLength(2);
});

test("a manager sets an agent's budget, per day or per month, and its own limit per Job; none and inherited take them back", async () => {
  const context = await ownerContext();
  const harness = await endpoint(context);
  const agent = await agentOn(context, harness.id);
  const own = () => agentLimitsOf(context.db, context.workspaceId, agent.id);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 300 } }, { context });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "month", cents: 4000 } }, { context });
  // $0 is a limit, not "inherited".
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 0 }, { context });
  expect(await own()).toEqual({ budget: { cents: 4000, period: "month" }, jobLimitCents: 0 });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: null }, { context });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: null }, { context });
  expect(await own()).toEqual({ budget: null, jobLimitCents: null });
  expect(await context.db.select().from(spendingLimits)).toEqual([]);
  // The workspace's own limits never moved.
  expect(await call(router.spending.workspace, undefined, { context })).toMatchObject({ budget: { cents: 5000 }, budgetSet: false, jobLimitCents: 500 });
});

test("Stem takes a budget and a limit per Job as any agent, whoever opened it first", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  await personContext(owner, "mia", "member");
  await owner.db
    .insert(agents)
    .values({ id: "agent_stem", workspaceId: owner.workspaceId, ownerId: "mia", name: "Stem", harnessId: harness.id, systemPrompt: "", builtIn: "assistant" });
  const attempts = (agentId: string) => [
    () => call(router.spending.setBudget, { scope: "agent", agentId, budget: { period: "day", cents: 100 } }, { context: owner }),
    () => call(router.spending.setJobLimit, { scope: "agent", agentId, cents: 100 }, { context: owner }),
  ];
  for (const attempt of attempts("agent_none")) await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.notFound" } });
  expect(await owner.db.select().from(spendingLimits)).toEqual([]);
  for (const attempt of attempts("agent_stem")) await attempt();
  expect(await agentLimitsOf(owner.db, owner.workspaceId, "agent_stem")).toEqual({ budget: { cents: 100, period: "day" }, jobLimitCents: 100 });
});

test("another workspace's agent or trigger isn't found, and nothing is written", async () => {
  const owner = await ownerContext();
  const { a, b } = await secondWorkspace(owner);
  const { harnessId } = await harnessIn(owner.db, "ws_b", owner.ownerId);
  const elsewhere = await call(router.agents.create, { name: "Elsewhere", harnessId, systemPrompt: "" }, { context: b });
  const trigger = await triggerOn(b, elsewhere.id);
  const writes = [
    [router.spending.setBudget, { scope: "agent", agentId: elsewhere.id, budget: { period: "day", cents: 100 } }, "agent.notFound"],
    [router.spending.setJobLimit, { scope: "agent", agentId: elsewhere.id, cents: 100 }, "agent.notFound"],
    [router.spending.setBudget, { scope: "trigger", triggerId: trigger, budget: { period: "day", cents: 100 } }, "triggers.notFound"],
    [router.spending.setJobLimit, { scope: "trigger", triggerId: trigger, cents: 100 }, "triggers.notFound"],
  ] as const;
  for (const [procedure, input, key] of writes)
    await expect(call(procedure as never, input, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND", data: { key } });
  expect(await owner.db.select().from(spendingLimits)).toEqual([]);
});

test("an agent's budget holds its work, and removing it lets that work go on at once", async () => {
  const model = fakeModel(paid, say("Done."));
  const { context, engine, workflow, agent } = await engineOn(model);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 5 } }, { context });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () =>
    expect((await note(engine, runId)).pendingAction).toMatchObject({ paused: "budget", by: { scope: "agent", id: agent.id, period: "day", name: "Writer" } }),
  );
  await engine.idle();
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: null }, { context });
  await vi.waitFor(async () => expect(await statusOf(engine, runId)).toBe("succeeded"));
  expect(model.inputs).toHaveLength(2);
  await vi.waitFor(async () =>
    expect((await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.resumed"))).map((r) => r.details.why)).toEqual([
      "removal",
    ]),
  );
});

test("an agent's own limit per Job holds its step, and raising it lets the step go on at once", async () => {
  const model = fakeModel(paid, say("Done."));
  const { context, engine, workflow, agent } = await engineOn(model);
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 1 }, { context });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await note(engine, runId)).pendingAction?.paused).toBe("jobLimit"));
  await engine.idle();
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 1000 }, { context });
  await vi.waitFor(async () => expect(await statusOf(engine, runId)).toBe("succeeded"));
  expect(model.inputs).toHaveLength(2);
});

test("a trigger's budget holds the Jobs made from it, and removing it lets them go on at once", async () => {
  const model = fakeModel(paid, say("Done."));
  const { context, engine, agent } = await engineOn(model);
  const mail = await triggerOn(context, agent.id);
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: { period: "day", cents: 5 } }, { context });
  const runId = await engine.startJob(mail, context.ownerId);
  const job = async () =>
    (
      await engine.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "job")))
    )[0];
  await vi.waitFor(async () =>
    expect((await job())?.pendingAction).toMatchObject({ paused: "budget", by: { scope: "trigger", id: mail, period: "day", name: "Mail" } }),
  );
  await engine.idle();
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: null }, { context });
  await vi.waitFor(async () => expect(await statusOf(engine, runId)).toBe("succeeded"));
  await vi.waitFor(async () =>
    expect((await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.resumed"))).map((r) => r.details.why)).toEqual([
      "removal",
    ]),
  );
});

/** A running Job's step `step_1`, of an agent on `endpoint`, whose calls `recordCall` records. */
async function step(context: Owner) {
  const harness = await endpoint(context);
  const agent = await call(router.agents.create, { name: "Mail triage", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db
    .insert(runs)
    .values({ id: "run_1", workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, agentId: agent.id, status: "running" });
  await context.db.insert(stepRuns).values({ id: "step_1", runId: "run_1", nodeId: "job", status: "running", harnessId: harness.id });
  return harness;
}

/** The workspace's spending rows whose period holds `now`. */
const covering = (context: Owner, now: Date) =>
  context.db
    .select({ settled: spending.settledMicros, end: spending.periodEnd })
    .from(spending)
    .where(and(eq(spending.workspaceId, context.workspaceId), eq(spending.scope, "workspace"), lte(spending.periodStart, now), gt(spending.periodEnd, now)));

test("lowering a limit per Job: the form counts the running Jobs past it, and each is held at its next call", async () => {
  const context = await ownerContext();
  const harness = await step(context);
  const [agent] = await context.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Mail triage"));
  // 2 cents spent by the running Job.
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 20_000, output: 0 } });
  const past = async (subject: { scope: "workspace" } | { scope: "agent"; agentId: string }, cents: number) =>
    (await call(router.spending.pastJobLimit, { subject, cents }, { context })).jobs;
  expect(await past({ scope: "workspace" }, 2)).toBe(1);
  expect(await past({ scope: "workspace" }, 3)).toBe(0);
  // An agent's first limit of its own would hold its Jobs too; once set, the workspace's no longer does.
  expect(await past({ scope: "agent", agentId: agent!.id }, 2)).toBe(1);
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent!.id, cents: 1000 }, { context });
  expect(await past({ scope: "agent", agentId: agent!.id }, 2)).toBe(1);
  expect(await past({ scope: "agent", agentId: "agent_other" }, 0)).toBe(0);
  expect(await past({ scope: "workspace" }, 2)).toBe(0);

  // A chat has no limit per Job, and isn't counted; Stem's other work is, as any agent's.
  await context.db.insert(agents).values({
    id: "agent_stem",
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    name: "Stem",
    harnessId: harness.id,
    systemPrompt: "",
    builtIn: "assistant",
  });
  for (const [runId, agentId] of [
    ["run_chat", agent!.id],
    ["run_stem", "agent_stem"],
  ] as const) {
    await context.db
      .insert(runs)
      .values({ id: runId, workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, agentId, status: "running" });
    const start = runId === "run_chat" ? ({ interactive: true } as never) : null;
    await context.db.insert(stepRuns).values({ id: `${runId}_step`, runId, nodeId: "job", status: "running", harnessId: harness.id, start });
    await recordCall(context.db, { stepRunId: `${runId}_step`, at: new Date(), harness, model: "m", usage: { input: 50_000, output: 0 } });
  }
  expect(await past({ scope: "agent", agentId: agent!.id }, 2)).toBe(1);
  expect(await past({ scope: "workspace" }, 0)).toBe(1);

  // A workflow run's step naming the agent counts on its own, for whoever may read the run: every member, but of
  // another person's conversation.
  const mia = await personContext(context, "mia", "member");
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent!.id, prompt: "" }],
    edges: [{ from: "n_go", to: "n_note" }],
  } as never;
  await context.db
    .insert(runs)
    .values({ id: "run_mias", workspaceId: context.workspaceId, ownerId: "mia", source: "workflow", version: 1, def, status: "running" });
  await context.db.insert(stepRuns).values({ id: "run_mias_step", runId: "run_mias", nodeId: "n_note", status: "running", harnessId: harness.id });
  await recordCall(context.db, { stepRunId: "run_mias_step", at: new Date(), harness, model: "m", usage: { input: 50_000, output: 0 } });
  const mias = async () => (await call(router.spending.pastJobLimit, { subject: { scope: "agent", agentId: agent!.id }, cents: 2 }, { context: mia })).jobs;
  expect([await past({ scope: "agent", agentId: agent!.id }, 2), await mias()]).toEqual([2, 2]);
  await context.db.update(runs).set({ conversationId: "run_mias" }).where(eq(runs.id, "run_mias"));
  expect([await past({ scope: "agent", agentId: agent!.id }, 2), await mias()]).toEqual([1, 2]);

  // A Job a budget holds counts: once the budget lets it go, its limit per Job holds it. One already held at its limit doesn't.
  const mark = (pendingAction: unknown) =>
    context.db
      .update(stepRuns)
      .set({ pendingAction: pendingAction as never })
      .where(eq(stepRuns.id, "step_1"));
  await mark({ kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } });
  expect(await past({ scope: "agent", agentId: agent!.id }, 2)).toBe(1);
  await mark({ kind: "start", paused: "jobLimit" });
  expect(await past({ scope: "agent", agentId: agent!.id }, 2)).toBe(0);
  await mark(null);

  // Lowered to what it spent, the Job's next call is held at its limit per Job.
  expect(await callHeld(context.db, "step_1", 1)).toBeNull();
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent!.id, cents: 2 }, { context });
  expect(await callHeld(context.db, "step_1", 1)).toMatchObject({ hold: "jobLimit" });
});

test("a trigger's budget and limit per Job are set and taken back, Stem's as any agent's; a chat takes no limit per Job", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  const agent = await agentOn(owner, harness.id);
  const mail = await triggerOn(owner, agent.id);
  const chat = await triggerOn(owner, agent.id, "Chat", "chat");
  const own = (id: string) => triggerLimitsOf(owner.db, owner.workspaceId, id, new Date());
  const budget = (triggerId: string, value: { period: "day" | "month"; cents: number } | null) =>
    call(router.spending.setBudget, { scope: "trigger", triggerId, budget: value }, { context: owner });
  const jobLimit = (triggerId: string, cents: number | null) => call(router.spending.setJobLimit, { scope: "trigger", triggerId, cents }, { context: owner });
  await budget(mail, { period: "month", cents: 400 });
  await jobLimit(mail, 0);
  expect(await own(mail)).toEqual({ budget: { cents: 400, period: "month" }, jobLimitCents: 0, endsAt: null });
  await budget(mail, null);
  await jobLimit(mail, null);
  expect(await own(mail)).toEqual({ budget: null, jobLimitCents: null, endsAt: null });
  expect(await owner.db.select().from(spendingLimits)).toEqual([]);
  // A chat's trigger takes a budget, never a new limit per Job: a chat has none.
  await budget(chat, { period: "day", cents: 100 });
  await expect(jobLimit(chat, 100)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "spending.chatTrigger" } });
  // One set while it was a button can still be taken back once it is a chat.
  await jobLimit(mail, 50);
  await call(router.triggers.update, { id: mail, name: "Mail", instructions: "Go", config: { kind: "manual", placement: "chat" } } as never, {
    context: owner,
  });
  await expect(jobLimit(mail, 60)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "spending.chatTrigger" } });
  await jobLimit(mail, null);
  expect(await own(mail)).toEqual({ budget: null, jobLimitCents: null, endsAt: null });
  await call(router.triggers.update, { id: mail, name: "Mail", instructions: "Go", config: { kind: "manual", placement: "button" } } as never, {
    context: owner,
  });

  // Stem's triggers take both, whoever made them; one that doesn't exist isn't found.
  await personContext(owner, "mia", "member");
  await owner.db
    .insert(agents)
    .values({ id: "agent_stem", workspaceId: owner.workspaceId, ownerId: "mia", name: "Stem", harnessId: harness.id, systemPrompt: "", builtIn: "assistant" });
  await owner.db.insert(triggers).values({
    id: "stem_trigger",
    agentId: "agent_stem",
    ownerId: "mia",
    kind: "manual",
    name: "Review",
    config: { kind: "manual", placement: "button" } as never,
  });
  const attempts = (triggerId: string) => [() => budget(triggerId, { period: "day", cents: 100 }), () => jobLimit(triggerId, 100)];
  for (const attempt of attempts("stem_trigger")) await attempt();
  expect(await own("stem_trigger")).toEqual({ budget: { cents: 100, period: "day" }, jobLimitCents: 100, endsAt: null });
  for (const attempt of attempts("trigger_none")) await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "triggers.notFound" } });

  // Deleted, a trigger keeps its budget until its reset, and isn't found to change.
  await budget(mail, { period: "day", cents: 100 });
  await call(router.triggers.delete, { id: mail }, { context: owner });
  for (const attempt of attempts(mail)) await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await own(mail)).toMatchObject({ budget: { cents: 100, period: "day" } });
});

test("the form counts a trigger's running Jobs past a lower limit, and a trigger's own limit comes before its agent's", async () => {
  const context = await ownerContext();
  const harness = await step(context);
  const [agent] = await context.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Mail triage"));
  if (!agent) throw new Error("no agent");
  const mail = await triggerOn(context, agent.id);
  // The running Job was made from the trigger, and spent 2 cents.
  await context.db.update(runs).set({ triggerId: mail, jobTriggerId: mail, jobTriggerName: "Mail" }).where(eq(runs.id, "run_1"));
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 20_000, output: 0 } });
  const past = async (subject: { scope: "workspace" } | { scope: "agent"; agentId: string } | { scope: "trigger"; triggerId: string }, cents = 2) =>
    (await call(router.spending.pastJobLimit, { subject, cents }, { context })).jobs;
  // The trigger's first limit of its own would hold it, as its agent's or the workspace's would.
  expect([await past({ scope: "trigger", triggerId: mail }), await past({ scope: "agent", agentId: agent.id }), await past({ scope: "workspace" })]).toEqual([
    1, 1, 1,
  ]);
  // Once the trigger sets one, neither its agent's (set too) nor the workspace's holds it.
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: mail, cents: 1000 }, { context });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 1000 }, { context });
  expect([await past({ scope: "trigger", triggerId: mail }), await past({ scope: "agent", agentId: agent.id }), await past({ scope: "workspace" })]).toEqual([
    1, 0, 0,
  ]);
  // A Job that kept a deleted trigger's limit is no subject's to lower.
  await context.db.update(runs).set({ jobLimitCents: 1000 }).where(eq(runs.id, "run_1"));
  expect([await past({ scope: "trigger", triggerId: mail }), await past({ scope: "agent", agentId: agent.id }), await past({ scope: "workspace" })]).toEqual([
    0, 0, 0,
  ]);
  await context.db.update(runs).set({ jobLimitCents: null }).where(eq(runs.id, "run_1"));
  // Lowered to what it spent, the Job's next call is held at the trigger's limit.
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: mail, cents: 2 }, { context });
  expect(await callHeld(context.db, "step_1", 1)).toMatchObject({ hold: "jobLimit" });
});

test("a time-zone change moves the reset and keeps this period's spend, in one row that stays held", async () => {
  const context = await ownerContext();
  const harness = await step(context);
  await call(router.spending.setBudget, { scope: "workspace", cents: 0 }, { context });
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  expect(await workspaceMonth(context.db, context.workspaceId)).toMatchObject({ reached: true, settledMicros: 1000 });

  for (const refused of ["Mars/Olympus_Mons", "+01:00", ""])
    await expect(call(router.spending.setTimeZone, { timeZone: refused }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await call(router.spending.setTimeZone, { timeZone: "Pacific/Kiritimati" }, { context });
  const now = new Date();
  const month = await periodOf(context.db, "month", "Pacific/Kiritimati", now);
  expect((await call(router.spending.workspace, undefined, { context })).month).toMatchObject({ start: month.start, end: month.end, spentMicros: 1000 });

  // The next call counts in that same row, and in its agent's day and month, moved the same way.
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 2000, output: 0 } });
  expect(await covering(context, now)).toEqual([{ settled: 3000, end: month.end }]);
  expect(await workspaceMonth(context.db, context.workspaceId)).toMatchObject({ reached: true, settledMicros: 3000 });
  const day = await periodOf(context.db, "day", "Pacific/Kiritimati", now);
  expect(
    await context.db
      .select({ period: spending.period, settled: spending.settledMicros, end: spending.periodEnd })
      .from(spending)
      .where(and(eq(spending.scope, "agent"), lte(spending.periodStart, now), gt(spending.periodEnd, now)))
      .orderBy(spending.period),
  ).toEqual([
    { period: "day", settled: 3000, end: day.end },
    { period: "month", settled: 3000, end: month.end },
  ]);
});

// The hour after a period the spring clock change cut short: the new zone's period starts at the same instant as that one.
test.each([
  { period: "day", from: "Europe/London", to: "UTC", now: "2027-03-28T23:30:00Z", start: "2027-03-28T00:00:00Z", reset: "2027-03-28T23:00:00Z" },
  { period: "month", from: "Europe/Paris", to: "Africa/Lagos", now: "2027-03-31T22:30:00Z", start: "2027-02-28T23:00:00Z", reset: "2027-03-31T22:00:00Z" },
] as const)("a change from $from to $to in the hour after a short $period joins its spend to that $period's", async ({ period, from, to, now: at, ...was }) => {
  const context = await ownerContext();
  const harness = await step(context);
  const { db, workspaceId } = context;
  const now = new Date(at);
  await call(router.spending.setTimeZone, { timeZone: from }, { context });
  const reset = new Date(was.reset);
  await recordCall(db, { stepRunId: "step_1", at: new Date(reset.getTime() - 60_000), harness, model: "m", usage: { input: 1000, output: 0 } });
  await recordCall(db, { stepRunId: "step_1", at: new Date(reset.getTime() + 60_000), harness, model: "m", usage: { input: 200, output: 0 } });
  // The agent's rows, and the workspace's when its month is the one that ended.
  const scopes = and(
    eq(spending.workspaceId, workspaceId),
    period === "day" ? eq(spending.period, "day") : or(isNull(spending.period), eq(spending.period, "month")),
  );
  const rows = () =>
    db
      .select({
        id: spending.id,
        scope: spending.scope,
        settled: spending.settledMicros,
        topUp: spending.topUpCents,
        reachedAt: spending.reachedAt,
        start: spending.periodStart,
        end: spending.periodEnd,
      })
      .from(spending)
      .where(scopes)
      .orderBy(spending.scope, spending.periodStart);
  const before = await rows();
  expect(before.map((r) => r.settled)).toEqual(period === "day" ? [1000, 200] : [1000, 200, 1000, 200]);
  const [ended, current] = before;
  // The period that ended was reached and topped up; the current one was topped up, and has a call under way and an item.
  await db.update(spending).set({ topUpCents: 100, reachedAt: reset }).where(eq(spending.id, ended!.id));
  await db.update(spending).set({ topUpCents: 20 }).where(eq(spending.id, current!.id));
  await db.insert(spendingReservations).values({ id: "resv", workspaceId, spendingId: current!.id, stepRunId: "step_1", connection: "cloud_1", micros: 50 });
  await db
    .insert(questions)
    .values({ id: "q", spendingId: current!.id, placement: "notifications", kind: "notice", payload: { kind: "notice" } as never, status: "answered" });

  await db.transaction((tx) => setTimeZone(tx, { workspaceId, by: context.ownerId }, to, now));
  const p = await periodOf(db, period, to, now);
  expect(p.start).toEqual(new Date(was.start));
  const joined = { settled: 1200, start: p.start, end: p.end, reachedAt: null };
  expect(await rows()).toMatchObject(period === "day" ? [{ ...joined, id: ended!.id, topUp: 120 }] : [{ ...joined, id: ended!.id, topUp: 120 }, joined]);
  expect(await db.select({ on: spendingReservations.spendingId }).from(spendingReservations)).toEqual([{ on: ended!.id }]);
  expect(await db.select({ on: questions.spendingId }).from(questions).where(eq(questions.id, "q"))).toEqual([{ on: ended!.id }]);
});

test("a call recorded while the time zone changes waits for the change, and counts in the moved row", async () => {
  const context = await ownerContext();
  const harness = await step(context);
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  let commit!: () => void;
  const changing = context.db.transaction(async (tx) => {
    await setTimeZone(tx, { workspaceId: context.workspaceId, by: context.ownerId }, "Pacific/Kiritimati", new Date());
    await new Promise<void>((resolve) => (commit = resolve));
  });
  await vi.waitFor(() => expect(commit).toBeDefined());
  // Recorded on another connection, while the change hasn't committed: it reads the zone after it.
  const recording = recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 2000, output: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  commit();
  await Promise.all([changing, recording]);
  const now = new Date();
  expect(await covering(context, now)).toEqual([{ settled: 3000, end: (await periodOf(context.db, "month", "Pacific/Kiritimati", now)).end }]);
});

test("a manager sets a model's prices, or says an endpoint doesn't charge, for new calls only; Reset brings the list price back", async () => {
  const context = await ownerContext();
  const local = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "http://localhost:8080/v1", model: "qwen-local", systemPrompt: "" } as never,
    { context },
  );
  const anthropic = await call(
    router.harnesses.create,
    { type: "cloud", name: "Anthropic", kind: "anthropic", model: "claude-sonnet-5-5", apiKey: "sk-test", systemPrompt: "" } as never,
    { context },
  );
  // A model an agent picks on the harness is listed with it.
  await call(router.agents.create, { name: "Writer", harnessId: local.id, model: "qwen-big", systemPrompt: "" }, { context });
  const listed = async () => Object.fromEntries((await call(router.spending.prices, undefined, { context })).map((h) => [h.id, h.models]));
  expect((await listed())[local.id]).toEqual([
    { model: "qwen-big", rates: listPrice("openai-compatible", "qwen-big").rates, set: false, free: false, notSet: true },
    { model: "qwen-local", rates: listPrice("openai-compatible", "qwen-local").rates, set: false, free: false, notSet: true },
  ]);

  await call(router.spending.setPrice, { harnessId: local.id, model: "qwen-local", price: { free: true } }, { context });
  expect(await priceOf(context.db, { id: local.id, kind: "openai-compatible" }, "qwen-local")).toMatchObject({ free: true });
  expect((await listed())[local.id]![1]).toMatchObject({ model: "qwen-local", set: true, free: true, notSet: false });
  // Only an endpoint of one's own can be said not to charge.
  await expect(
    call(router.spending.setPrice, { harnessId: anthropic.id, model: "claude-sonnet-5-5", price: { free: true } }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "harness.cloud.free" } });

  const sonnet = { id: anthropic.id, kind: "anthropic" as const };
  const rates = { input: 3e6, output: 15e6, cacheRead: 3e5, cacheWrite: 3.75e6 };
  await call(router.spending.setPrice, { harnessId: anthropic.id, model: "claude-sonnet-5-5", price: rates }, { context });
  expect(await priceOf(context.db, sonnet, "claude-sonnet-5-5")).toEqual({ rates });
  await call(router.spending.setPrice, { harnessId: anthropic.id, model: "claude-sonnet-5-5", price: null }, { context });
  expect(await priceOf(context.db, sonnet, "claude-sonnet-5-5")).toEqual(listPrice("anthropic", "claude-sonnet-5-5"));
  // Prices are a cloud harness's: no other harness is found.
  await expect(call(router.spending.setPrice, { harnessId: "harness_none", model: "m", price: null }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });

  // Pointed at another endpoint, the harness counts at the list's prices again: "doesn't charge" was said of the old one.
  await call(
    router.harnesses.update,
    {
      id: local.id,
      type: "cloud",
      name: "Local",
      kind: "openai-compatible",
      baseUrl: "https://gateway.test/v1",
      model: "qwen-local",
      systemPrompt: "",
    } as never,
    { context },
  );
  expect(await priceOf(context.db, { id: local.id, kind: "openai-compatible" }, "qwen-local")).toMatchObject({ notSet: true });
});

test("every member reads the prices of the models in use, Stem's among them, and of any a manager priced", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  const mia = await personContext(owner, "mia", "member");
  const max = await personContext(owner, "max", "manager");
  await owner.db.insert(agents).values({
    id: "agent_stem",
    workspaceId: owner.workspaceId,
    ownerId: "mia",
    name: "Stem",
    harnessId: harness.id,
    systemPrompt: "",
    builtIn: "assistant",
    model: "stems-pick",
  });
  const models = async (context: typeof owner) => (await call(router.spending.prices, undefined, { context }))[0]!.models.map((m) => m.model).sort();
  for (const reader of [owner, mia, max]) expect(await models(reader)).toEqual(["m", "stems-pick"]);
  const $1 = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
  await call(router.spending.setPrice, { harnessId: harness.id, model: "stems-pick", price: $1 }, { context: owner });
  // A price set on a model no agent uses any more stays listed, for any manager to take back.
  await owner.db.update(agents).set({ model: null }).where(eq(agents.id, "agent_stem"));
  for (const reader of [owner, mia, max]) expect(await models(reader)).toEqual(["m", "stems-pick"]);
});

test("a manager prices a model no agent uses yet: a new harness's own, or any other", async () => {
  const owner = await ownerContext();
  const max = await personContext(owner, "max", "manager");
  // A harness made now: no agent uses its model, nor the other one Max prices ahead of its use.
  const harness = await endpoint(owner);
  const rates = { input: 2e6, output: 2e6, cacheRead: 2e6, cacheWrite: 2e6 };
  for (const model of ["m", "not-used-yet"]) await call(router.spending.setPrice, { harnessId: harness.id, model, price: rates }, { context: max });
  const listed = (await call(router.spending.prices, undefined, { context: max }))[0]!.models;
  expect(listed.map((m) => [m.model, m.rates.input, m.set])).toEqual([
    ["m", 2e6, true],
    ["not-used-yet", 2e6, true],
  ]);
});

test("a price change applies to the calls recorded after it", async () => {
  const context = await ownerContext();
  const harness = await step(context);
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  await call(router.spending.setPrice, { harnessId: harness.id, model: "m", price: { input: 5e6, output: 5e6, cacheRead: 5e6, cacheWrite: 5e6 } }, { context });
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  expect((await context.db.select({ cost: spendingCalls.costMicros }).from(spendingCalls).orderBy(spendingCalls.costMicros)).map((c) => c.cost)).toEqual([
    1000, 5000,
  ]);
});

test("budget.set records each change with its values before and after, by the person who made it", async () => {
  const owner = await ownerContext();
  const harness = await endpoint(owner);
  await call(router.spending.setBudget, { scope: "workspace", cents: 18_000 }, { context: owner });
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 1000 }, { context: owner });
  await call(router.spending.setTimeZone, { timeZone: "Europe/Paris" }, { context: owner });
  await call(router.spending.setPrice, { harnessId: harness.id, model: "m", price: { free: true } }, { context: owner });
  await call(router.spending.setPrice, { harnessId: harness.id, model: "m", price: null }, { context: owner });
  const agent = await agentOn(owner, harness.id);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 300 } }, { context: owner });
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: null }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 200 }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: null }, { context: owner });
  const mail = await triggerOn(owner, agent.id);
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: { period: "month", cents: 900 } }, { context: owner });
  await call(router.spending.setBudget, { scope: "trigger", triggerId: mail, budget: null }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: mail, cents: 70 }, { context: owner });
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: mail, cents: null }, { context: owner });
  const rows = await owner.db
    .select({ actor: audit.actor, ownerId: audit.ownerId, resource: audit.resourceType, agentId: audit.actorAgentId, details: audit.details })
    .from(audit)
    .where(eq(audit.action, "budget.set"))
    .orderBy(audit.id);
  expect(rows.every((r) => r.ownerId === owner.ownerId && r.resource === "budget")).toBe(true);
  // An agent's limits are filed under it, and a trigger's under its agent.
  expect(rows.map((r) => r.agentId)).toEqual([...Array<null>(7).fill(null), ...Array<string>(8).fill(agent.id)]);
  expect(rows.map((r) => r.actor)).toContainEqual({ type: "user", userId: owner.ownerId });
  const $1 = 1_000_000;
  const rates = (n: number, suffix = "") => ({
    [`inputPrice${suffix}`]: n,
    [`outputPrice${suffix}`]: n,
    [`cacheReadPrice${suffix}`]: n,
    [`cacheWritePrice${suffix}`]: n,
  });
  expect(rows.map((r) => r.details)).toEqual([
    // The endpoint's price set by `endpoint`, over the list's.
    { setting: "price", harnessId: harness.id, model: "m", ...rates($1) },
    { setting: "budget", scope: "workspace", period: "month", before: 5000, after: 18_000 },
    // A removal keeps no "after".
    { setting: "budget", scope: "workspace", period: "month", before: 18_000 },
    { setting: "job-limit", scope: "workspace", before: 500, after: 1000 },
    { setting: "time-zone", timeZone: "Europe/Paris", timeZoneBefore: "UTC" },
    // "Doesn't charge" is $0 at every rate; back to the list price keeps no rates after.
    { setting: "price", harnessId: harness.id, model: "m", ...rates(0), ...rates($1, "Before") },
    { setting: "price", harnessId: harness.id, model: "m", ...rates(0, "Before") },
    // An agent's budget and limit per Job, by its name; none and inherited keep no "after".
    { setting: "budget", scope: "agent", agentName: "Writer", period: "day", after: 300 },
    { setting: "budget", scope: "agent", agentName: "Writer", period: "day", before: 300 },
    { setting: "job-limit", scope: "agent", agentName: "Writer", after: 200 },
    { setting: "job-limit", scope: "agent", agentName: "Writer", before: 200 },
    // A trigger's, by its id and its name.
    { setting: "budget", scope: "trigger", triggerId: mail, triggerName: "Mail", period: "month", after: 900 },
    { setting: "budget", scope: "trigger", triggerId: mail, triggerName: "Mail", period: "month", before: 900 },
    { setting: "job-limit", scope: "trigger", triggerId: mail, triggerName: "Mail", after: 70 },
    { setting: "job-limit", scope: "trigger", triggerId: mail, triggerName: "Mail", before: 70 },
  ]);
});

test("work a removed budget held goes on, its budget.resumed saying why", async () => {
  const model = fakeModel(paid, say("Done."));
  const { context, engine, workflow } = await engineOn(model);
  await call(router.spending.setBudget, { scope: "workspace", cents: 5 }, { context });
  const runId = await engine.startRun(workflow.id);
  await vi.waitFor(async () => expect((await note(engine, runId)).pendingAction?.paused).toBe("budget"));
  await engine.idle();
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context });
  await vi.waitFor(async () => expect(await statusOf(engine, runId)).toBe("succeeded"));
  await vi.waitFor(async () =>
    expect((await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.resumed"))).map((r) => r.details.why)).toEqual([
      "removal",
    ]),
  );
});
