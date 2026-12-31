import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, audit, harnesses, modelPrices, runs, spendingLimits, stepRuns } from "../db/schema.ts";
import type { ToolCaller } from "../cloud/runner.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { heldScopes } from "../engine/discovery.ts";
import { stepView } from "../engine/views.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, jobStepOf, ownerContext, personContext } from "../runners/test-support.ts";
import { recordResumed, sameBy } from "./audit.ts";
import { budgetHolds, callHeld, heldBy } from "./holds.ts";
import { recordCall } from "./ledger.ts";
import { keyTagOf } from "../harnesses/cloud.ts";
import { decide, jobLimitOf } from "./reservations.ts";
import { triggerHold } from "./trigger-hold.ts";
import { waitingCounts } from "./waits.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** A workspace with a cloud harness whose model `m` costs $1 per million tokens of every kind, and two agents. */
async function workspace() {
  const context = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const a = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const b = await call(router.agents.create, { name: "Reader", harnessId: harness.id, systemPrompt: "" }, { context });
  return { context, harness: { id: harness.id, kind: "openai-compatible" as const }, a: a.id, b: b.id };
}

/** A running run with a step `step_<id>` on the harness: a Job of `agentId` by default. */
async function step(context: Context, harnessId: string, id: string, run: Partial<typeof runs.$inferInsert>, start?: object) {
  await context.db
    .insert(runs)
    .values({ id: `run_${id}`, workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, status: "running", ...run });
  await context.db
    .insert(stepRuns)
    .values({ id: `step_${id}`, runId: `run_${id}`, nodeId: id, status: "running", harnessId, ...(start ? { start: start as never } : {}) });
  return `step_${id}`;
}

/** A workflow run whose node `id` names `agentId`. */
const workflowStep = (context: Context, harnessId: string, id: string, agentId: string) =>
  step(context, harnessId, id, {
    source: "workflow",
    agentId: null,
    def: {
      trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
      steps: [{ id, key: id, type: "agent", name: "Note", agentId, prompt: "" }],
      edges: [],
    } as never,
  });

/** A call of `tokens` input tokens ($1 per million) made by `stepRunId`, at `at`. */
const bill = (context: Context, harness: { id: string; kind: "openai-compatible" }, stepRunId: string, tokens: number, at = new Date()) =>
  recordCall(context.db, { stepRunId, at, harness, model: "m", usage: { input: tokens, output: 0 } });

const agentBudget = (context: Context, agentId: string, cents: number, period: "day" | "month") =>
  context.db
    .insert(spendingLimits)
    .values({ id: `lim_${agentId}`, workspaceId: context.workspaceId, kind: "budget", scope: "agent", agentId, period, amountCents: cents });

/** The workspace's Stem, with none of the limits it is made with. */
async function stemOf(context: Context, harnessId: string) {
  const stem = await call(router.agents.create, { name: "Stem", harnessId, systemPrompt: "" }, { context });
  await context.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, stem.id));
  return stem.id;
}

test("scopes › an agent's budget holds its Jobs, chats, consults and workflow steps naming it, and nothing of other agents", async () => {
  const { context, harness, a, b } = await workspace();
  const job = await step(context, harness.id, "job", { agentId: a });
  const chat = await step(context, harness.id, "chat", { agentId: a }, { prompt: "", interactive: true });
  const consult = await step(context, harness.id, "consult", { agentId: a, cause: { kind: "consult", jobId: "run_job", questionId: "q_1" } as never });
  const flow = await workflowStep(context, harness.id, "flow", a);
  const other = await step(context, harness.id, "other", { agentId: b });
  await agentBudget(context, a, 1, "day");
  // $0.02 of the Writer's $0.01 a day.
  await bill(context, harness, job, 20_000);
  for (const held of [job, chat, consult, flow])
    expect(await heldBy(context.db, held), held).toMatchObject({ hold: "budget", by: [{ scope: "agent", agentId: a }] });
  expect(await budgetHolds(context.db, other)).toBeNull();
  // The gate and the check made before holding agree.
  expect(await context.db.transaction((tx) => decide(tx, flow, { tokens: 0, cap: 1, model: "m", keyTag: "none:workspace" }, "cloud_1"))).toMatchObject({
    kind: "held",
    hold: "budget",
    by: { scope: "agent", agentId: a },
  });
  expect(await callHeld(context.db, flow, 1)).toMatchObject({ hold: "budget", by: { scope: "agent", agentId: a } });
  // Its triggers make no Job meanwhile, until its day ends; the other agent's do.
  expect(
    (await triggerHold(context.db, { id: "trg_a", name: "Watch", kind: "schedule", access: "workspace", agentId: a, ownerId: context.ownerId }))?.until,
  ).toBeInstanceOf(Date);
  expect(await triggerHold(context.db, { id: "trg_b", name: "Watch", kind: "schedule", access: "workspace", agentId: b, ownerId: context.ownerId })).toBeNull();
  // On its owner's Private harness the same work costs the workspace nothing: no budget holds it, nor its triggers.
  await context.db.update(harnesses).set({ access: "private", ownerId: context.ownerId, apiKeySealed: "sealed-own" }).where(eq(harnesses.id, harness.id));
  for (const free of [job, chat, consult, flow]) expect(await heldBy(context.db, free), free).toBeNull();
  // For a candidate the workspace pays for, as a rule reads it (`payerOf`): the budget is spent.
  expect(await heldBy(context.db, job, new Date(), false, { kind: "workspace" })).toMatchObject({ hold: "budget", by: [{ scope: "agent", agentId: a }] });
  expect(await callHeld(context.db, flow, 1)).toBeNull();
  // With no key it is no money of its owner's: a keyless endpoint may be one the workspace pays for, so the budget holds it.
  await context.db.update(harnesses).set({ apiKeySealed: null }).where(eq(harnesses.id, harness.id));
  expect(await heldBy(context.db, job)).toMatchObject({ hold: "budget" });
  await context.db.update(harnesses).set({ apiKeySealed: "sealed-own" }).where(eq(harnesses.id, harness.id));
  expect(await triggerHold(context.db, { id: "trg_a", name: "Watch", kind: "schedule", access: "workspace", agentId: a, ownerId: context.ownerId })).toBeNull();
  // A chat a rule first put on the workspace's money, then given this harness by its person: who pays is the harness's now,
  // its old pin unused (`sessionHarness`), so neither the budget holds it nor the gate refuses it as changed.
  const pick = { harnessId: harness.id, model: null, effort: null };
  await context.db
    .update(stepRuns)
    .set({ matched: { ...pick, harnessId: "hrn_other", billing: "workspace" }, chatSelection: pick })
    .where(eq(stepRuns.id, chat));
  expect(await heldBy(context.db, chat)).toBeNull();
  const keyTag = keyTagOf({ apiKeySealed: "sealed-own", type: "cloud", access: "private" });
  expect(await context.db.transaction((tx) => decide(tx, chat, { tokens: 0, cap: 1, model: "m", keyTag }, "cloud_1"))).toMatchObject({
    kind: "go",
    ownKey: { userId: context.ownerId },
  });
});

test("scopes › Stem's day is everyone's: what one person's chat spends holds another's, until the next day", async () => {
  const { context, harness } = await workspace();
  await personContext(context, "pat", "member");
  await personContext(context, "sam", "member");
  const stem = await stemOf(context, harness.id);
  const [pats, sams] = [
    await step(context, harness.id, "pat", { agentId: stem, ownerId: "pat" }, { prompt: "", interactive: true }),
    await step(context, harness.id, "sam", { agentId: stem, ownerId: "sam" }, { prompt: "", interactive: true }),
  ];
  await agentBudget(context, stem, 1, "day");
  const at = new Date();
  await bill(context, harness, pats, 20_000, at);
  for (const chat of [pats, sams]) {
    expect(await heldBy(context.db, chat, at)).toMatchObject({ hold: "budget", by: [{ scope: "agent", agentId: stem }] });
    expect(await budgetHolds(context.db, chat, new Date(at.getTime() + 86_400_000))).toBeNull();
  }
  // A chat has no limit per Job, with Stem as with any agent.
  expect(await jobLimitOf(context.db, pats)).toBeNull();
});

test("scopes › Stem's budget, its triggers' and its limit per Job hold as any agent's do", async () => {
  const { context, harness } = await workspace();
  await personContext(context, "pat", "member");
  const stem = await stemOf(context, harness.id);
  const pats = await step(context, harness.id, "pat", { agentId: stem, ownerId: "pat" });
  expect(await jobLimitOf(context.db, pats)).toEqual({ limitMicros: 5_000_000, spentMicros: 0 });
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim_job", workspaceId: context.workspaceId, kind: "jobLimit", scope: "agent", agentId: stem, amountCents: 100 });
  expect(await jobLimitOf(context.db, pats)).toEqual({ limitMicros: 1_000_000, spentMicros: 0 });
  expect(await budgetHolds(context.db, pats)).toBeNull();
  await agentBudget(context, stem, 0, "day");
  expect(await budgetHolds(context.db, pats)).toBe("budget");
  expect(
    (await triggerHold(context.db, { id: "trg_stem", name: "Watch", kind: "schedule", access: "workspace", agentId: stem, ownerId: context.ownerId }))?.until,
  ).toBeInstanceOf(Date);
});

test("scopes › a Job held by two budgets goes on at the later reset", async () => {
  const { context, harness, a } = await workspace();
  const job = await step(context, harness.id, "job", { agentId: a });
  await agentBudget(context, a, 1, "day");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1 }, { context });
  const at = new Date();
  await bill(context, harness, job, 20_000, at);
  const held = await heldBy(context.db, job, at);
  if (held?.hold !== "budget") throw new Error("not held at a budget");
  expect(held.by.map((b) => b.scope)).toEqual(["workspace", "agent"]);
  const dayEnd = held.by[1]!.state.end;
  // Held until the later reset, the month's: once the agent's day is over (unless it is the month's last), the workspace's month still holds it.
  expect(held.until).toEqual(held.by[0]!.state.end);
  if (dayEnd < held.until)
    expect((await heldBy(context.db, job, dayEnd))?.hold === "budget" && (await heldBy(context.db, job, dayEnd))).toMatchObject({
      by: [{ scope: "workspace" }],
    });
  expect(await budgetHolds(context.db, job, held.until)).toBeNull();
});

test("scopes › the agent's limit per Job replaces the default, and a workflow agent step takes the limit of the agent it names", async () => {
  const { context, harness, a, b } = await workspace();
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim_job", workspaceId: context.workspaceId, kind: "jobLimit", scope: "agent", agentId: a, amountCents: 100 });
  const job = await step(context, harness.id, "job", { agentId: a });
  const other = await step(context, harness.id, "other", { agentId: b });
  const flow = await workflowStep(context, harness.id, "flow", a);
  expect(await jobLimitOf(context.db, job)).toEqual({ limitMicros: 1_000_000, spentMicros: 0 });
  expect(await jobLimitOf(context.db, other)).toEqual({ limitMicros: 5_000_000, spentMicros: 0 });
  expect(await jobLimitOf(context.db, flow)).toEqual({ limitMicros: 1_000_000, spentMicros: 0 });
});

test("waits › an agent's reached budget counts only what it holds", async () => {
  const { context, harness, a, b } = await workspace();
  const mark = (by: object) => ({ kind: "start", paused: "budget", by }) as never;
  await step(context, harness.id, "job", { agentId: a });
  await step(context, harness.id, "chat", { agentId: a }, { prompt: "", interactive: true });
  await step(context, harness.id, "other", { agentId: b });
  await context.db
    .update(stepRuns)
    .set({ pendingAction: mark({ scope: "agent", id: a, period: "day" }) })
    .where(eq(stepRuns.id, "step_job"));
  await context.db
    .update(stepRuns)
    .set({ pendingAction: mark({ scope: "agent", id: a, period: "day" }) })
    .where(eq(stepRuns.id, "step_chat"));
  await context.db
    .update(stepRuns)
    .set({ pendingAction: mark({ scope: "workspace", period: "month" }) })
    .where(eq(stepRuns.id, "step_other"));
  expect(await waitingCounts(context.db, context.workspaceId, { scope: "agent", id: a, period: "day" })).toMatchObject({ jobs: 1, chats: 1 });
  expect(await waitingCounts(context.db, context.workspaceId, { scope: "workspace", period: "month" })).toMatchObject({ jobs: 1, chats: 0 });
  expect(await waitingCounts(context.db, context.workspaceId)).toMatchObject({ jobs: 2, chats: 1 });
});

const tools: ToolCaller = {
  specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
  call: async () => ({ text: "ok", isError: false }),
};

/** A model call of 100,000 input tokens ($0.10) that asks for one more tool call. */
const paid: Script = () => ({ toolCalls: [{ id: `c_${Math.random()}`, name: "Tool", args: {} }], usage: { input: 100_000, output: 0 } });

test("scopes › Stem held by its own budget goes on once that budget is raised, told in the Audit as any agent is", async () => {
  const { context, harness } = await workspace();
  const stem = await stemOf(context, harness.id);
  await call(router.spending.setBudget, { scope: "agent", agentId: stem, budget: { period: "day", cents: 5 } }, { context });
  const model = fakeModel(paid, say("Done."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: stem, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: withEngine },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine });
  const held = () => jobStepOf(engine.db, runId);
  // $0.10 spent of Stem's $0.05 a day: its next call is held, by Stem's budget.
  await vi.waitFor(async () => expect((await held()).pendingAction?.by).toEqual({ scope: "agent", id: stem, period: "day", name: "Stem" }));
  expect(model.inputs).toHaveLength(1);
  // The budget is told reached once the hold commits, in a transaction of its own, from the cloud turn, which `idle()` doesn't follow.
  await vi.waitFor(async () => {
    const rows = await engine.db
      .select({ action: audit.action, ownerId: audit.ownerId, actor: audit.actor, jobId: audit.jobId, details: audit.details })
      .from(audit)
      .where(and(eq(audit.workspaceId, context.workspaceId)))
      .orderBy(audit.action);
    expect(rows.filter((r) => r.action === "job.paused" || r.action === "budget.reached")).toEqual([
      expect.objectContaining({ action: "budget.reached", details: expect.objectContaining({ scope: "agent", period: "day", limit: 5, jobs: 1 }) }),
      expect.objectContaining({
        action: "job.paused",
        actor: { type: "job", runId },
        jobId: runId,
        details: expect.objectContaining({ reason: "budget", scope: "agent" }),
      }),
    ]);
  });

  await call(router.spending.setBudget, { scope: "agent", agentId: stem, budget: { period: "day", cents: 10_000 } }, { context: withEngine });
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
  expect(model.inputs).toHaveLength(2);
});

test("scopes › a step paused at its limit per Job, then held by a budget once that limit is raised, is marked with the budget", async () => {
  const { context, harness, a } = await workspace();
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { tools });
  onTestFinished(() => engine.stop());
  const job = await step(context, harness.id, "job", { agentId: a });
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "jobLimit", need: 1_000 } })
    .where(eq(stepRuns.id, job));
  // $6 spent: past its $5 limit per Job, and past the workspace's $0.01.
  await bill(context, harness, job, 6_000_000);
  await call(router.spending.setBudget, { scope: "workspace", cents: 1 }, { context: { ...context, engine } });
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim_job", workspaceId: context.workspaceId, kind: "jobLimit", scope: "workspace", amountCents: 100_000 });
  expect(await engine.releaseBudgets(context.workspaceId)).toBe(0);
  await engine.idle();
  expect((await context.db.select().from(stepRuns).where(eq(stepRuns.id, job)))[0]!.pendingAction).toEqual({
    kind: "start",
    paused: "budget",
    need: 1_000,
    by: { scope: "workspace", period: "month" },
  });
  expect(await waitingCounts(context.db, context.workspaceId, { scope: "workspace", period: "month" })).toMatchObject({ jobs: 1 });
});

test("audit › work a limit per Job held, going on, names the agent whose limit it was", async () => {
  const { context, a } = await workspace();
  await recordResumed(context.db, context.workspaceId, { scope: "job", agentId: a }, 2, "raise");
  expect(await context.db.select({ agentId: audit.actorAgentId, details: audit.details }).from(audit).where(eq(audit.action, "budget.resumed"))).toEqual([
    { agentId: a, details: { scope: "job", why: "raise", jobs: 2 } },
  ]);
});

test("scopes › a call that needs more than Stem's whole daily budget is held and told it goes on once that budget is raised, not at a reset", async () => {
  const { context, harness } = await workspace();
  const stem = await stemOf(context, harness.id);
  // $0.01 a day: a call's worst case, its 16,000-token cap at $1 per million, is more than the whole day.
  await agentBudget(context, stem, 1, "day");
  const model = fakeModel(say("Done."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: stem, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: withEngine },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine });
  const held = () => jobStepOf(engine.db, runId);
  await vi.waitFor(async () => expect((await held()).pendingAction?.by).toEqual({ scope: "agent", id: stem, period: "day", name: "Stem", never: true }));
  expect(model.inputs).toHaveLength(0);
  expect(stepView(await held()).pausedBy).toEqual({ scope: "agent", period: "day", name: "Stem", never: true });

  // Raised so the call fits: it goes on.
  await call(router.spending.setBudget, { scope: "agent", agentId: stem, budget: { period: "day", cents: 10 } }, { context: withEngine });
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("succeeded"));
});

test("scopes › a step held by two budgets is told reached by the one its mark names", async () => {
  const { context, a } = await workspace();
  await agentBudget(context, a, 1, "day");
  await call(router.spending.setBudget, { scope: "workspace", cents: 1 }, { context });
  const model = fakeModel(say("Done."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "Start", agentId: a, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: withEngine },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine });
  // Its call's worst case passes both $0.01: the workspace's holds it first, in lock order.
  await vi.waitFor(async () => expect((await jobStepOf(engine.db, runId)).pendingAction?.by?.scope).toBe("workspace"));
  // Told reached once the hold commits, in a transaction of its own, from the cloud turn, which `idle()` doesn't follow.
  await vi.waitFor(async () =>
    expect((await engine.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.reached"))).map((r) => r.details.scope)).toEqual([
      "workspace",
    ]),
  );
  await engine.idle();
  // Swept again, its mark already says what holds it: nothing changes, nothing more is told.
  await engine.releaseBudgets(context.workspaceId);
  await engine.idle();
  expect(await engine.db.select().from(audit).where(eq(audit.action, "budget.reached"))).toHaveLength(1);
});

test("scopes › a chat not started yet, queued or held at its start, has no limit per Job", async () => {
  const { context, harness, a } = await workspace();
  const chat = await step(context, harness.id, "n_chat", {
    agentId: a,
    conversationId: "run_n_chat",
    def: {
      trigger: { type: "manual", field: { id: "n_chat", key: "chat", type: "chat", label: "Chat", agentId: a, prompt: "" } },
      steps: [],
      edges: [],
    } as never,
  });
  expect(await jobLimitOf(context.db, chat)).toBeNull();
});

test("audit › two marks naming one budget are the same, whatever order JSONB keeps their keys in", () => {
  expect(sameBy({ scope: "agent", id: "a", period: "day", name: "Writer" }, { name: "Writer", id: "a", scope: "agent", period: "day" })).toBe(true);
  expect(sameBy({ scope: "agent", id: "a", period: "day" }, { scope: "agent", id: "a", period: "day", never: true })).toBe(false);
});

test("scopes › a step still held when its budget's period begins again is told reached for the new period, once", async () => {
  const { context, harness, a } = await workspace();
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { tools });
  onTestFinished(() => engine.stop());
  await call(router.spending.setBudget, { scope: "workspace", cents: 1 }, { context: { ...context, engine } });
  const job = await step(context, harness.id, "job", { agentId: a });
  // Marked as what holds it, in a month whose row was never told reached (the month the hold began in is over).
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "budget", by: { scope: "workspace", period: "month" } } })
    .where(eq(stepRuns.id, job));
  await bill(context, harness, job, 20_000);
  for (const sweep of [1, 2]) {
    expect(await engine.releaseBudgets(context.workspaceId), String(sweep)).toBe(0);
    await engine.idle();
  }
  expect((await engine.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.reached"))).map((r) => r.details.scope)).toEqual([
    "workspace",
  ]);
});

test("scopes › a step that ends while held keeps no hold mark: the release sweep looks at it no more", async () => {
  const { context, harness } = await workspace();
  const stem = await stemOf(context, harness.id);
  await agentBudget(context, stem, 1, "day");
  // Its first call can't fit in $0.01 a day: it is held before any call, on the context's engine.
  const { runId } = await jobIdentity(context, stem);
  const { engine } = context;
  // The Job's own step: it has its trigger's too, in no set order.
  const step = () => jobStepOf(engine.db, runId);
  await vi.waitFor(async () => expect((await step()).pendingAction?.paused).toBe("budget"));
  await engine.stopRun(runId);
  await engine.idle();
  const ended = await step();
  expect(["succeeded", "failed"]).toContain(ended.status);
  expect(ended.pendingAction?.paused).toBeUndefined();
  expect(ended.pendingAction?.by).toBeUndefined();
  expect(await heldScopes(engine.db)).toEqual([]);
  // A mark an ended step kept anyway (one ended before this, or never ended in a failed run) puts no workspace in the sweep.
  await engine.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "deliver", paused: "budget" } })
    .where(eq(stepRuns.id, ended.id));
  expect(await heldScopes(engine.db)).toEqual([]);
});

test("scopes › a step a budget held is not let go while its Job is past a limit per Job lowered meanwhile", async () => {
  const { context, harness, a } = await workspace();
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { tools });
  onTestFinished(() => engine.stop());
  const job = await step(context, harness.id, "job", { agentId: a });
  // $2 spent, then held at the workspace's $0.01 budget.
  await bill(context, harness, job, 2_000_000);
  await call(router.spending.setBudget, { scope: "workspace", cents: 1 }, { context: { ...context, engine } });
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "budget", need: 1_000, by: { scope: "workspace", period: "month" } } })
    .where(eq(stepRuns.id, job));
  // The limit per Job lowered below what its Job spent, then the budget raised: still held, now at its limit per Job.
  await context.db.insert(spendingLimits).values({ id: "lim_job", workspaceId: context.workspaceId, kind: "jobLimit", scope: "workspace", amountCents: 100 });
  await call(router.spending.setBudget, { scope: "workspace", cents: 100_000 }, { context: { ...context, engine } });
  await engine.idle();
  expect(await budgetHolds(context.db, job)).toBe("jobLimit");
  expect(await context.db.select({ pendingAction: stepRuns.pendingAction }).from(stepRuns).where(eq(stepRuns.id, job))).toMatchObject([
    { pendingAction: { paused: "jobLimit" } },
  ]);
});

test("a spent budget holds no step or trigger on a model that doesn't charge, whatever says the model", async () => {
  const { context, harness, a, b } = await workspace();
  const { db } = context;
  await db.insert(spendingLimits).values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 1 });
  const paid = await step(context, harness.id, "paid", { agentId: a });
  await bill(context, harness, paid, 20_000);
  // Reader picks the harness's other model, whose endpoint doesn't charge.
  await db.insert(modelPrices).values({ harnessId: harness.id, model: "local", free: true });
  await db.update(agents).set({ model: "local" }).where(eq(agents.id, b));
  const free = await step(context, harness.id, "free", { agentId: b });
  const gate = async (id: string, model: string) => {
    const g = await db.transaction((tx) => decide(tx, id, { tokens: 1_000, cap: 1_000, model, keyTag: "none:workspace" }, "cloud_1"));
    return [g.kind, g.kind === "held" ? g.hold : null];
  };
  expect(await gate(paid, "m")).toEqual(["held", "budget"]);
  expect(await gate(free, "local")).toEqual(["go", null]);
  // Before its first call, from the model its agent picks.
  expect([await budgetHolds(db, paid), await budgetHolds(db, free)]).toEqual(["budget", null]);
  expect([(await callHeld(db, paid, 1))?.hold, await callHeld(db, free, 0)]).toEqual(["budget", null]);

  // Once started, from what its session took; a person's choice for the conversation, and a rule's, come before the agent's.
  const set = (values: object) => db.update(stepRuns).set(values).where(eq(stepRuns.id, free));
  const on = (model: string | null) => ({ harnessId: harness.id, model, effort: null });
  await set({ harness: { id: harness.id, type: "cloud", kind: "openai-compatible" } });
  expect(await budgetHolds(db, free)).toBe("budget");
  await set({ harness: null, matched: { ...on(null), billing: "workspace" } });
  expect(await budgetHolds(db, free)).toBe("budget");
  await set({ matched: { ...on("local"), billing: "workspace" } });
  expect(await budgetHolds(db, free)).toBeNull();
  await set({ chatSelection: on("m") });
  expect(await budgetHolds(db, free)).toBe("budget");
  await set({ chatSelection: on("local") });
  expect(await budgetHolds(db, free)).toBeNull();

  const hold = (agentId: string) =>
    triggerHold(db, { id: `trg_${agentId}`, name: "Watch", kind: "schedule", access: "workspace", agentId, ownerId: context.ownerId });
  expect((await hold(a))?.until).toBeInstanceOf(Date);
  expect(await hold(b)).toBeNull();
  // A rule whose only choices charge is held, whatever its agent's own model; one that may take a free endpoint isn't.
  const rule = { v: 1 as const, class: [], provider: [], billing: [], harness: [harness.id], effort: null };
  await db.update(agents).set({ modelRule: rule }).where(eq(agents.id, b));
  expect((await hold(b))?.until).toBeInstanceOf(Date);
  await db.update(modelPrices).set({ free: true }).where(eq(modelPrices.model, "m"));
  expect(await hold(b)).toBeNull();
});
