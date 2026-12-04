import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { sweepAudit } from "../audit/sweep.ts";
import {
  agents,
  modelPrices,
  organizations,
  questions,
  runs,
  spending,
  spendingCalls,
  stepRuns,
  triggers,
  user,
  workflows,
  workspaceSettings,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { recordCall } from "./ledger.ts";

/** A Job of an agent from a trigger, with one step, on a cloud harness of the owner's workspace. */
async function job(context: Awaited<ReturnType<typeof ownerContext>>, owner = context.ownerId) {
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Mail triage", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db.insert(triggers).values({
    id: "trg_mail",
    ownerId: owner,
    agentId: agent.id,
    kind: "poll",
    name: "New mail",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
  } as never);
  await context.db.insert(runs).values({
    id: "run_1",
    workspaceId: context.workspaceId,
    ownerId: owner,
    source: "agent",
    version: 1,
    agentId: agent.id,
    triggerId: "trg_mail",
    // The trigger it was made from, as createJob keeps it.
    jobTriggerId: "trg_mail",
    jobTriggerName: "New mail",
    status: "running",
  });
  await context.db.insert(stepRuns).values({ id: "step_1", runId: "run_1", nodeId: "job", status: "running" });
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 2e6, cacheReadMicros: 1e5, cacheWriteMicros: 1e6 });
  return { harness: { id: harness.id, kind: "openai-compatible" as const }, agent };
}

/** The workspace's month rows. */
const totals = async (context: { db: Awaited<ReturnType<typeof ownerContext>>["db"] }) =>
  context.db
    .select({ start: spending.periodStart, settled: spending.settledMicros })
    .from(spending)
    .where(eq(spending.scope, "workspace"))
    .orderBy(spending.periodStart);

test("each call is priced when it ends, and the month it started in moves with it; a later price change leaves it", async () => {
  const context = await ownerContext();
  const { harness } = await job(context);
  await recordCall(context.db, { stepRunId: "step_1", at: new Date("2026-12-03T10:00:00Z"), harness, model: "m", usage: { input: 1000, output: 500 } });
  await recordCall(context.db, { stepRunId: "step_1", at: new Date("2026-12-04T10:00:00Z"), harness, model: "m", usage: { input: 2000, output: 0 } });
  expect(await totals(context)).toEqual([{ start: new Date("2026-12-01T00:00:00Z"), settled: 2000 + 2000 }]);

  await context.db.update(modelPrices).set({ inputMicros: 9e6 }).where(eq(modelPrices.harnessId, harness.id));
  expect((await context.db.select({ cost: spendingCalls.costMicros }).from(spendingCalls)).map((c) => c.cost)).toEqual([2000, 2000]);
  expect(await totals(context)).toEqual([{ start: new Date("2026-12-01T00:00:00Z"), settled: 4000 }]);
});

test("a call counts in the month it started in, in the budget time zone", async () => {
  const context = await ownerContext();
  const { harness } = await job(context);
  await context.db.insert(workspaceSettings).values({ workspaceId: context.workspaceId, budgetTimeZone: "Europe/Paris" });
  // 23:30 UTC on 30 November is 00:30 on 1 December in Paris.
  await recordCall(context.db, { stepRunId: "step_1", at: new Date("2026-11-30T23:30:00Z"), harness, model: "m", usage: { input: 1000, output: 0 } });
  await recordCall(context.db, { stepRunId: "step_1", at: new Date("2026-11-30T22:30:00Z"), harness, model: "m", usage: { input: 1000, output: 0 } });
  expect(
    await context.db
      .select({ start: spending.periodStart, end: spending.periodEnd })
      .from(spending)
      .where(eq(spending.scope, "workspace"))
      .orderBy(spending.periodStart),
  ).toEqual([
    { start: new Date("2026-10-31T23:00:00Z"), end: new Date("2026-11-30T23:00:00Z") },
    { start: new Date("2026-11-30T23:00:00Z"), end: new Date("2026-12-31T23:00:00Z") },
  ]);
});

test("a call with no countable usage records nothing; one estimated from its size is flagged", async () => {
  const context = await ownerContext();
  const { harness } = await job(context);
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: -1, output: 2.5 } });
  expect(await context.db.select().from(spendingCalls)).toEqual([]);
  await recordCall(context.db, { stepRunId: "step_1", at: new Date(), harness, model: "unpriced", usage: { input: 10, output: 10 }, estimated: true });
  expect(await context.db.select({ estimated: spendingCalls.estimated, priceNotSet: spendingCalls.priceNotSet }).from(spendingCalls)).toEqual([
    { estimated: true, priceNotSet: true },
  ]);
});

test("the ledger keeps a deleted agent's and trigger's calls with their names, and outlives its run and the person, still Stem's", async () => {
  const owner = await ownerContext();
  await personContext(owner, "pat", "manager");
  const { harness, agent } = await job(owner, "pat");
  // Pat's Stem: the call names its person.
  await owner.db.update(agents).set({ builtIn: "assistant", ownerId: "pat" }).where(eq(agents.id, agent.id));
  await recordCall(owner.db, { stepRunId: "step_1", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  expect(await owner.db.select({ personId: spendingCalls.personId }).from(spendingCalls)).toEqual([{ personId: "pat" }]);

  await owner.db.delete(runs).where(eq(runs.id, "run_1"));
  await owner.db.delete(triggers).where(eq(triggers.id, "trg_mail"));
  await owner.db.delete(agents).where(eq(agents.id, agent.id));
  await owner.db.delete(user).where(eq(user.id, "pat"));
  expect(
    await owner.db
      .select({
        runId: spendingCalls.runId,
        agentId: spendingCalls.agentId,
        agentName: spendingCalls.agentName,
        triggerId: spendingCalls.triggerId,
        triggerName: spendingCalls.triggerName,
        personId: spendingCalls.personId,
        stem: spendingCalls.stem,
        cost: spendingCalls.costMicros,
      })
      .from(spendingCalls),
  ).toEqual([
    { runId: "run_1", agentId: agent.id, agentName: "Mail triage", triggerId: "trg_mail", triggerName: "New mail", personId: null, stem: true, cost: 1000 },
  ]);
  expect((await totals(owner)).map((t) => t.settled)).toEqual([1000]);
});

/** Every spending row, by subject and period kind. */
const rows = (context: Awaited<ReturnType<typeof ownerContext>>) =>
  context.db
    .select({
      scope: spending.scope,
      agentId: spending.agentId,
      personId: spending.personId,
      period: spending.period,
      start: spending.periodStart,
      settled: spending.settledMicros,
    })
    .from(spending)
    .orderBy(spending.scope, spending.period);

test("a call moves its agent's day and month with the workspace's month; a Stem's, its person's; a Stem with no person, the workspace's only", async () => {
  const owner = await ownerContext();
  await personContext(owner, "pat", "manager");
  const { harness, agent } = await job(owner, "pat");
  const at = new Date("2026-12-03T10:00:00Z");
  const usage = { input: 1000, output: 0 };
  await recordCall(owner.db, { stepRunId: "step_1", at, harness, model: "m", usage });
  const day = new Date("2026-12-03T00:00:00Z");
  const month = new Date("2026-12-01T00:00:00Z");
  expect(await rows(owner)).toEqual([
    { scope: "agent", agentId: agent.id, personId: null, period: "day", start: day, settled: 1000 },
    { scope: "agent", agentId: agent.id, personId: null, period: "month", start: month, settled: 1000 },
    // And the trigger's its Job was made from.
    { scope: "trigger", agentId: null, personId: null, period: "day", start: day, settled: 1000 },
    { scope: "trigger", agentId: null, personId: null, period: "month", start: month, settled: 1000 },
    { scope: "workspace", agentId: null, personId: null, period: null, start: month, settled: 1000 },
  ]);

  // Pat's Stem: Pat's day and month, no agent's nor trigger's.
  await owner.db.delete(spending);
  await owner.db.update(agents).set({ builtIn: "assistant", ownerId: "pat" }).where(eq(agents.id, agent.id));
  await recordCall(owner.db, { stepRunId: "step_1", at, harness, model: "m", usage });
  expect(await rows(owner)).toEqual([
    { scope: "stem", agentId: null, personId: "pat", period: "day", start: day, settled: 1000 },
    { scope: "stem", agentId: null, personId: "pat", period: "month", start: month, settled: 1000 },
    { scope: "workspace", agentId: null, personId: null, period: null, start: month, settled: 1000 },
  ]);

  // A Stem whose person is gone: the workspace's only.
  await owner.db.delete(spending);
  await owner.db.update(agents).set({ ownerId: null }).where(eq(agents.id, agent.id));
  await recordCall(owner.db, { stepRunId: "step_1", at, harness, model: "m", usage });
  expect(await rows(owner)).toEqual([{ scope: "workspace", agentId: null, personId: null, period: null, start: month, settled: 1000 }]);
  expect((await owner.db.select({ stem: spendingCalls.stem }).from(spendingCalls)).map((c) => c.stem)).toEqual([false, true, true]);
});

test("a workflow run's call names the agent its step names", async () => {
  const owner = await ownerContext();
  const { harness, agent } = await job(owner);
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent.id, prompt: "Write a note." }],
    edges: [{ from: "n_go", to: "n_note" }],
  };
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def } as never, { context: owner });
  const [{ version }] = (await owner.db.select({ version: workflows.currentVersion }).from(workflows).where(eq(workflows.id, workflow.id))) as [
    { version: number },
  ];
  await owner.db
    .insert(runs)
    .values({ id: "run_wf", workspaceId: owner.workspaceId, source: "workflow", workflowId: workflow.id, version, status: "running" } as never);
  await owner.db.insert(stepRuns).values({ id: "step_wf", runId: "run_wf", nodeId: "n_note", status: "running" });
  await recordCall(owner.db, { stepRunId: "step_wf", at: new Date(), harness, model: "m", usage: { input: 1000, output: 0 } });
  expect(await owner.db.select({ agentId: spendingCalls.agentId, agentName: spendingCalls.agentName }).from(spendingCalls)).toEqual([
    { agentId: agent.id, agentName: "Mail triage" },
  ]);
  expect((await rows(owner)).filter((r) => r.scope === "agent").map((r) => r.agentId)).toEqual([agent.id, agent.id]);
});

test("the Audit's sweep removes ledger rows and a closed past period's spending row after the Audit period; one with an open item stays", async () => {
  const context = await ownerContext();
  const { harness } = await job(context);
  await context.db.update(organizations).set({ auditRetentionDays: 30 }).where(eq(organizations.id, context.organizationId));
  const now = new Date("2026-12-15T00:00:00Z");
  for (const at of ["2026-09-10T00:00:00Z", "2026-10-10T00:00:00Z", "2026-12-10T00:00:00Z"])
    await recordCall(context.db, { stepRunId: "step_1", at: new Date(at), harness, model: "m", usage: { input: 1000, output: 0 } });
  // October's budget has an item still open: kept, with its item.
  const [october] = await context.db
    .select({ id: spending.id })
    .from(spending)
    .where(and(eq(spending.scope, "workspace"), eq(spending.periodStart, new Date("2026-10-01T00:00:00Z"))));
  await context.db
    .insert(questions)
    .values({ id: "q_open", spendingId: october!.id, kind: "notice", placement: "notifications", payload: {} as never, status: "pending" });

  await sweepAudit(context.db, now);

  expect((await context.db.select({ at: spendingCalls.at }).from(spendingCalls)).map((c) => c.at)).toEqual([new Date("2026-12-10T00:00:00Z")]);
  expect((await totals(context)).map((t) => t.start)).toEqual([new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z")]);

  // Once its item closed, it goes too.
  await context.db.update(questions).set({ status: "answered", answeredAt: now }).where(eq(questions.id, "q_open"));
  await sweepAudit(context.db, now);
  expect((await totals(context)).map((t) => t.start)).toEqual([new Date("2026-12-01T00:00:00Z")]);
  // The agent's and the trigger's past days and months go the same way.
  expect(
    await context.db
      .select({ scope: spending.scope, period: spending.period, start: spending.periodStart })
      .from(spending)
      .orderBy(spending.scope, spending.period),
  ).toEqual([
    { scope: "agent", period: "day", start: new Date("2026-12-10T00:00:00Z") },
    { scope: "agent", period: "month", start: new Date("2026-12-01T00:00:00Z") },
    { scope: "trigger", period: "day", start: new Date("2026-12-10T00:00:00Z") },
    { scope: "trigger", period: "month", start: new Date("2026-12-01T00:00:00Z") },
    { scope: "workspace", period: null, start: new Date("2026-12-01T00:00:00Z") },
  ]);
  expect(await context.db.select().from(questions).where(eq(questions.id, "q_open"))).toEqual([]);
});
