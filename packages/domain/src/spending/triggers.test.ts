import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { modelPrices, runs, spending, spendingCalls, spendingLimits, stepRuns } from "../db/schema.ts";
import { fakeModel } from "../cloud/test-model.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { subjectKey } from "./audit.ts";
import { budgetHolds, heldBy } from "./holds.ts";
import { recordCall } from "./ledger.ts";
import { exceeds } from "./scopes.ts";
import { jobLimitOf } from "./reservations.ts";
import { waitingCounts } from "./waits.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** A workspace with a cloud harness whose model `m` costs $1 per million tokens, an agent and two of its triggers. */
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
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = async (name: string) =>
    (await call(router.triggers.create, { name, agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } }, { context })).id;
  return { context, harness: { id: harness.id, kind: "openai-compatible" as const }, a: agent.id, t1: await trigger("Mail"), t2: await trigger("Weekly") };
}

/** A running Job of `agentId` with one step on the harness, made from `trigger` (its kept id and name). */
async function job(
  context: Context,
  harnessId: string,
  id: string,
  agentId: string,
  { trigger, start }: { trigger?: { id: string; name: string }; start?: object } = {},
) {
  await context.db.insert(runs).values({
    id: `run_${id}`,
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    source: "agent",
    version: 1,
    agentId,
    status: "running",
    ...(trigger ? { triggerId: trigger.id, jobTriggerId: trigger.id, jobTriggerName: trigger.name } : {}),
  });
  await context.db
    .insert(stepRuns)
    .values({ id: `step_${id}`, runId: `run_${id}`, nodeId: id, status: "running", harnessId, ...(start ? { start: start as never } : {}) });
  return `step_${id}`;
}

const bill = (context: Context, harness: { id: string; kind: "openai-compatible" }, stepRunId: string, tokens: number) =>
  recordCall(context.db, { stepRunId, at: new Date(), harness, model: "m", usage: { input: tokens, output: 0 } });

const limit = (context: Context, triggerId: string, kind: "budget" | "jobLimit", cents: number) =>
  context.db.insert(spendingLimits).values({
    id: `lim_${kind}_${triggerId}`,
    workspaceId: context.workspaceId,
    kind,
    scope: "trigger",
    triggerId,
    amountCents: cents,
    ...(kind === "budget" ? { period: "day" as const } : {}),
  });

test("trigger budgets › hold the trigger's Jobs while the agent's other triggers and chats go on", async () => {
  const { context, harness, a, t1, t2 } = await workspace();
  const mail = await job(context, harness.id, "mail", a, { trigger: { id: t1, name: "Mail" } });
  const weekly = await job(context, harness.id, "weekly", a, { trigger: { id: t2, name: "Weekly" } });
  const chat = await job(context, harness.id, "chat", a, { start: { prompt: "", interactive: true } });
  await limit(context, t1, "budget", 1);
  await bill(context, harness, mail, 20_000);
  expect(await heldBy(context.db, mail)).toMatchObject({ hold: "budget", by: [{ scope: "trigger", triggerId: t1, name: "Mail" }] });
  expect(await budgetHolds(context.db, weekly)).toBeNull();
  expect(await budgetHolds(context.db, chat)).toBeNull();
  // Its spend is its own: the other trigger's row has none.
  expect(
    await context.db
      .select({ trigger: spending.triggerId, period: spending.period, settled: spending.settledMicros })
      .from(spending)
      .where(eq(spending.scope, "trigger"))
      .orderBy(spending.period),
  ).toEqual([
    { trigger: t1, period: "day", settled: 20_000 },
    { trigger: t1, period: "month", settled: 20_000 },
  ]);
});

test("trigger budgets › the limit per Job resolves the Job's own, then the trigger's, the agent's, the workspace's", async () => {
  const { context, harness, a, t1, t2 } = await workspace();
  const other = await call(router.agents.create, { name: "Reader", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim_agent", workspaceId: context.workspaceId, kind: "jobLimit", scope: "agent", agentId: a, amountCents: 300 });
  await limit(context, t1, "jobLimit", 200);
  const mail = await job(context, harness.id, "mail", a, { trigger: { id: t1, name: "Mail" } });
  const weekly = await job(context, harness.id, "weekly", a, { trigger: { id: t2, name: "Weekly" } });
  const reader = await job(context, harness.id, "reader", other.id);
  expect((await jobLimitOf(context.db, mail))?.limitMicros).toBe(2_000_000);
  expect((await jobLimitOf(context.db, weekly))?.limitMicros).toBe(3_000_000);
  expect((await jobLimitOf(context.db, reader))?.limitMicros).toBe(5_000_000);
  await context.db.update(runs).set({ jobLimitCents: 50 }).where(eq(runs.id, "run_mail"));
  expect((await jobLimitOf(context.db, mail))?.limitMicros).toBe(500_000);
});

test("trigger budgets › deleting a trigger keeps its paused Jobs held, with their limit per Job, until its budget would have reset; their calls still count", async () => {
  const { context, harness, a, t1 } = await workspace();
  const mail = await job(context, harness.id, "mail", a, { trigger: { id: t1, name: "Mail" } });
  await limit(context, t1, "budget", 1);
  await limit(context, t1, "jobLimit", 200);
  await bill(context, harness, mail, 20_000);
  await call(router.triggers.delete, { id: t1 }, { context });

  const held = await heldBy(context.db, mail);
  if (held?.hold !== "budget") throw new Error("not held by the trigger's budget");
  expect(held.by.map((b) => b.scope)).toEqual(["trigger"]);
  // Its limit per Job is now the Job's own; the trigger's row went, its budget's stays, named, until its day ends.
  expect((await jobLimitOf(context.db, mail))?.limitMicros).toBe(2_000_000);
  expect(await context.db.select({ kind: spendingLimits.kind, name: spendingLimits.name, endsAt: spendingLimits.endsAt }).from(spendingLimits)).toEqual([
    { kind: "budget", name: "Mail", endsAt: held.until },
  ]);
  expect(await budgetHolds(context.db, mail, new Date(held.until.getTime() - 1))).toBe("budget");
  expect(await budgetHolds(context.db, mail, held.until)).toBeNull();

  // A call made since counts toward the deleted trigger, by the name it had.
  await bill(context, harness, mail, 1_000);
  expect(
    (
      await context.db
        .select({ settled: spending.settledMicros })
        .from(spending)
        .where(and(eq(spending.scope, "trigger"), eq(spending.period, "day")))
    )[0]?.settled,
  ).toBe(21_000);
  expect((await context.db.select({ trigger: spendingCalls.triggerId, name: spendingCalls.triggerName }).from(spendingCalls)).at(-1)).toEqual({
    trigger: t1,
    name: "Mail",
  });
});

test("trigger budgets › a deleted trigger's budget row keeps its name, with nothing spent", async () => {
  const { context, t2 } = await workspace();
  await limit(context, t2, "budget", 500);
  await call(router.triggers.delete, { id: t2 }, { context });
  const [row] = await context.db.select({ name: spendingLimits.name, endsAt: spendingLimits.endsAt }).from(spendingLimits);
  expect(row).toMatchObject({ name: "Weekly" });
  expect(row!.endsAt!.getTime()).toBeGreaterThan(Date.now());
});

test("waits › a trigger's reached budget counts only what it holds", async () => {
  const { context, harness, a, t1, t2 } = await workspace();
  await job(context, harness.id, "mail", a, { trigger: { id: t1, name: "Mail" } });
  await job(context, harness.id, "weekly", a, { trigger: { id: t2, name: "Weekly" } });
  const mark = (by: object) => ({ kind: "start", paused: "budget", by }) as never;
  await context.db
    .update(stepRuns)
    .set({ pendingAction: mark({ scope: "trigger", id: t1, period: "day", name: "Mail" }) })
    .where(eq(stepRuns.id, "step_mail"));
  await context.db
    .update(stepRuns)
    .set({ pendingAction: mark({ scope: "trigger", id: t2, period: "day", name: "Weekly" }) })
    .where(eq(stepRuns.id, "step_weekly"));
  expect(await waitingCounts(context.db, context.workspaceId, { scope: "trigger", id: t1, period: "day" })).toMatchObject({ jobs: 1 });
  expect(await waitingCounts(context.db, context.workspaceId)).toMatchObject({ jobs: 2 });
});

test("trigger budgets › a Job keeps its trigger; deleting the agent stops it, drops its triggers' budgets and keeps its spend", async () => {
  const { context, harness, a, t1 } = await workspace();
  // A model that never answers: the Job is under way when its agent goes.
  const model = fakeModel(() => new Promise(() => {}));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const { runId } = await call(router.jobs.start, { triggerId: t1 }, { context: withEngine });
  expect((await context.db.select({ id: runs.jobTriggerId, name: runs.jobTriggerName }).from(runs).where(eq(runs.id, runId)))[0]).toEqual({
    id: t1,
    name: "Mail",
  });
  const [step] = await context.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, runId));
  await limit(context, t1, "budget", 500);
  await bill(context, harness, step!.id, 1_000);
  await call(router.agents.delete, { id: a }, { context: withEngine });
  expect((await context.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status).not.toBe("running");
  expect(await context.db.select().from(spendingLimits)).toEqual([]);
  // Its spend stays, by the trigger it was made from: the call billed, and the one its stop cut.
  const calls = await context.db.select({ cost: spendingCalls.costMicros, trigger: spendingCalls.triggerName }).from(spendingCalls);
  expect(calls).toContainEqual({ cost: 1_000, trigger: "Mail" });
  expect(calls.every((c) => c.trigger === "Mail")).toBe(true);
});

test("trigger budgets › its Jobs going on are told once, whatever name each kept for the trigger", () => {
  const by = (name: string) => ({ scope: "trigger" as const, id: "trg_1", period: "day" as const, name });
  expect(subjectKey("ws_1", by("Mail"))).toBe(subjectKey("ws_1", by("Inbox")));
  expect(subjectKey("ws_1", by("Mail"))).not.toBe(subjectKey("ws_1", { ...by("Mail"), id: "trg_2" }));
});

test("trigger budgets › a call more than a trigger's whole budget waits for a raise, unless the trigger is deleted: its budget ends with its period", () => {
  const budget = { cents: 1, period: "day" as const };
  const live = { scope: "trigger" as const, triggerId: "trg_1", name: "Mail", budget };
  expect(exceeds(live, 20_000)).toBe(true);
  expect(exceeds(live, 5_000)).toBe(false);
  expect(exceeds({ ...live, endsAt: new Date() }, 20_000)).toBe(false);
  // A $0 budget: any work, even one held at its start with nothing priced yet.
  expect(exceeds({ ...live, budget: { cents: 0, period: "day" } }, 0)).toBe(true);
  expect(exceeds({ scope: "agent", agentId: "a", budget: { cents: 0, period: "month" } }, 0)).toBe(true);
});
