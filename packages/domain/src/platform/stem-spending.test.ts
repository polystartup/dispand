import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, audit, harnesses, spendingCalls, stepRuns, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { limitsOf } from "../spending/limits.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "./call.ts";
import { proposalView } from "./proposals.ts";

// We decided Stem is the one agent that may change what the workspace may spend: through a
// proposal its person approves, within that person's rights, checked again when it applies.

const TOOLS = ["spending_set_budget", "spending_set_job_limit", "spending_set_price", "spending_set_time_zone"];

/** Mia manages the workspace and Lea is a member, each with their Stem's chat going. Mia started Builder (`configure`). */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const start = async (context: typeof mia, ownerId: string, triggerId: string, agentId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId }, { context })).runId,
    ownerId,
    workspaceId: owner.workspaceId,
    agentId,
  });
  const miaStem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: mia });
  const leaStem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: lea });
  const stem = await start(mia, "mia", miaStem.triggerId, miaStem.agentId);
  const leas = await start(lea, "lea", leaStem.triggerId, leaStem.agentId);
  const made = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const go = await call(
    router.triggers.create,
    { agentId: made.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const builder = await start(mia, "mia", go.id, made.id);
  const tool = (as: JobIdentity, name: string, input: unknown) => callPlatformTool(owner, as, name, input);
  /** A proposal of `as`'s, approved by `by`: its id. */
  const approved = async (as: JobIdentity, items: unknown[], by = as.ownerId) => {
    const proposed = await tool(as, "propose", { outcome: "Set it up", difference: "It works once approved.", items });
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true });
    const id = (proposed as { output: { proposalId: string } }).output.proposalId;
    await approveAs(owner.db, id, by);
    return id;
  };
  const budget = async () => (await limitsOf(owner.db, owner.workspaceId)).budget;
  const sets = () =>
    owner.db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "budget.set"), eq(audit.workspaceId, owner.workspaceId)));
  return { owner, mia, stem, leas, leaStem, builder, agentId: made.id, triggerId: go.id, tool, approved, budget, sets };
}

/** Builder's Job has spent `micros`. */
const spend = (s: Awaited<ReturnType<typeof setup>>, micros: number) =>
  s.owner.db.insert(spendingCalls).values({
    id: "c_builder",
    workspaceId: s.owner.workspaceId,
    at: new Date(),
    runId: s.builder.runId,
    stepRunId: "step_gone",
    agentId: s.agentId,
    agentName: "Builder",
    model: "m",
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 5,
    costMicros: micros,
  });

/** Raise the workspace's monthly budget from its $50 to $250. */
const raise = { tool: "spending_set_budget", input: { change: { scope: "workspace", cents: 25_000 }, before: { period: "month", cents: 5000 } } };

test("stem proposals › only the built-in Assistant is offered them", async () => {
  const s = await setup();
  const names = async (job: JobIdentity) => (await toolsOf(s.owner.db, job)).map((t) => t.name).filter((n) => TOOLS.includes(n));
  expect((await names(s.stem)).sort()).toEqual(TOOLS);
  expect(await names(s.builder)).toEqual([]);
  expect(await s.tool(s.builder, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [raise] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/not a write you can propose/),
  });
  expect(await s.tool(s.builder, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/may not use/) });
  // Without an item its person approved, Stem's own call is refused too.
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  expect(await s.budget()).toEqual({ period: "month", cents: 5000 });
  expect(await s.sets()).toEqual([]);
});

test("stem proposals › an approved raise applies once and records through their Stem", async () => {
  const s = await setup();
  const id = await s.approved(s.stem, [raise]);
  expect(await s.tool(s.stem, "proposal_apply", { proposalId: id })).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect(await s.budget()).toEqual({ period: "month", cents: 25_000 });
  const rows = await s.sets();
  expect(rows).toEqual([
    { actor: { type: "user", userId: "mia" }, details: { setting: "budget", scope: "workspace", period: "month", before: 5000, after: 25_000, via: "stem" } },
  ]);
  // No id of the Stem's chat or proposal.
  expect(JSON.stringify(rows)).not.toContain(id);
  expect(JSON.stringify(rows)).not.toContain(s.stem.runId);
  // Once.
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  expect(await s.sets()).toHaveLength(1);
});

test("stem proposals › a change the approver couldn't make is refused at apply", async () => {
  const s = await setup();
  // A member's Stem can't propose one: its person couldn't make it.
  expect(await s.tool(s.leas, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [raise] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/manage/),
  });
  // An item someone else approved is not its person's change.
  await s.approved(s.stem, [raise], s.owner.ownerId);
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false });
  // Another person's Stem isn't found, as for its person.
  const leaStemBudget = { tool: "spending_set_budget", input: { change: { scope: "agent", agentId: s.leaStem.agentId, budget: null }, before: null } };
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [leaStemBudget] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/doesn't exist/),
  });
  expect(await s.budget()).toEqual({ period: "month", cents: 5000 });
  expect(await s.sets()).toEqual([]);
});

test("stem proposals › an approver who has since lost the role applies nothing", async () => {
  const s = await setup();
  await s.approved(s.stem, [raise]);
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia"));
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/manage/) });
  expect(await s.budget()).toEqual({ period: "month", cents: 5000 });
  expect(await s.sets()).toEqual([]);
});

test("stem proposals › a stale before is refused", async () => {
  const s = await setup();
  // Proposed from another value than the budget's, it is refused before anyone is asked, with the value now.
  const stale = { ...raise, input: { ...raise.input, before: { period: "month", cents: 8000 } } };
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [stale] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/"cents":5000/),
  });
  // Approved, then changed by a person before it applies: it applies nothing, and Stem proposes again.
  await s.approved(s.stem, [raise]);
  await call(router.spending.setBudget, { scope: "workspace", cents: 10_000 }, { context: s.mia });
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/"cents":10000/) });
  expect(await s.budget()).toEqual({ period: "month", cents: 10_000 });
  expect((await s.sets()).filter((r) => (r.details as { via?: string }).via)).toEqual([]);
});

test("stem proposals › spending items come first", async () => {
  const s = await setup();
  const table = { tool: "tables_create", input: { name: "Leads" } };
  const checkpoint = { tool: "workspace_set_checkpoint", input: { checkpoint: 500, before: 100 } };
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [table, raise] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/first/),
  });
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [checkpoint, table, raise] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/first/),
  });
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [raise, checkpoint, table] })).toMatchObject({
    ok: true,
  });
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [checkpoint, raise] })).toMatchObject({
    ok: true,
  });
});

test("stem proposals › each change shows its before and after, its subject's name, and what a lowering would pause", async () => {
  const s = await setup();
  // Builder's Job has spent $3: a limit per Job of $2 holds it.
  await spend(s, 3_000_000);
  const lower = { tool: "spending_set_job_limit", input: { change: { scope: "workspace", cents: 200 }, before: 500 } };
  const daily = {
    tool: "spending_set_budget",
    input: { change: { scope: "trigger", triggerId: s.triggerId, budget: { period: "day", cents: 1000 } }, before: null },
  };
  const id = await s.approved(s.stem, [lower, daily]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items).toMatchObject([
    { tool: "spending_set_job_limit", input: lower.input, shown: { pauses: { jobs: 1 } } },
    // A trigger is named with its agent: two agents' triggers may share a name.
    { tool: "spending_set_budget", input: daily.input, shown: { name: "Go", agent: "Builder" } },
  ]);
});

test("stem proposals › a removed override shows the limit its Jobs inherit, what it pauses, and applies only while it holds", async () => {
  const s = await setup();
  // Go's Jobs may spend $20 each, Builder's $5; Builder's Job from Go has spent $8.
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: s.triggerId, cents: 2000 }, { context: s.mia });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.agentId, cents: 500 }, { context: s.mia });
  await spend(s, 8_000_000);
  const inherit = { tool: "spending_set_job_limit", input: { change: { scope: "trigger", triggerId: s.triggerId, cents: null }, before: 2000 } };
  const id = await s.approved(s.stem, [inherit]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items[0]!.shown).toEqual({ name: "Go", agent: "Builder", inherits: 500, pauses: { jobs: 1 } });
  // Builder's limit changed before it applies: its person approved $5, not $10.
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.agentId, cents: 1000 }, { context: s.mia });
  expect(await s.tool(s.stem, "spending_set_job_limit", inherit.input)).toMatchObject({ ok: false, error: expect.stringMatching(/1000 cents now/) });
  expect((await s.sets()).filter((r) => (r.details as { via?: string }).via)).toEqual([]);
  // Approved for the limit it inherits now, it applies.
  await s.approved(s.stem, [inherit]);
  expect(await s.tool(s.stem, "spending_set_job_limit", inherit.input)).toMatchObject({ ok: true });
});

test("stem proposals › a trigger deletion names its budget and held work", async () => {
  const s = await setup();
  await call(router.spending.setBudget, { scope: "trigger", triggerId: s.triggerId, budget: { period: "day", cents: 1000 } }, { context: s.mia });
  // Builder's Job is held by Go's budget: its next call wouldn't fit.
  await s.owner.db
    .update(stepRuns)
    .set({ pendingAction: { paused: "budget", by: { scope: "trigger", id: s.triggerId, period: "day", name: "Go" }, need: 100_000_000 } as never })
    .where(eq(stepRuns.runId, s.builder.runId));
  const id = await s.approved(s.stem, [
    { tool: "triggers_delete", input: { id: s.triggerId } },
    { tool: "agents_delete", input: { id: s.agentId } },
  ]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items).toMatchObject([
    { tool: "triggers_delete", shown: { budget: { period: "day", cents: 1000, reached: true, jobs: 1, items: 0 } } },
    { tool: "agents_delete", shown: { pausedJobs: 1 } },
  ]);
});

test("stem proposals › a price applies only to the endpoint its person approved it for", async () => {
  const s = await setup();
  const endpoint = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", apiKey: "sk-test", model: "m-small", systemPrompt: "" } as never,
    { context: s.owner },
  );
  const free = { tool: "spending_set_price", input: { change: { harnessId: endpoint.id, model: "m-small", price: { free: true } }, before: null } };
  const id = await s.approved(s.stem, [free]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items[0]!.shown).toEqual({ name: "Local", at: "openai-compatible, https://llm.test/v1" });
  // Pointed elsewhere before it applies: the price isn't the one approved.
  await s.owner.db.update(harnesses).set({ baseUrl: "https://elsewhere.test/v1" }).where(eq(harnesses.id, endpoint.id));
  expect(await s.tool(s.stem, "spending_set_price", free.input)).toMatchObject({ ok: false, error: expect.stringMatching(/changed since/) });
  expect((await s.sets()).filter((r) => (r.details as { via?: string }).via)).toEqual([]);
  // Approved for the endpoint as it is, it applies.
  await s.approved(s.stem, [free]);
  expect(await s.tool(s.stem, "spending_set_price", free.input)).toMatchObject({ ok: true });
});

test("stem proposals › a price is told only to a person who may see it, and applies only while they do", async () => {
  const s = await setup();
  const cloud = { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud as never, { context: s.owner });
  // The owner's own Stem picks a model no shared agent uses, and the owner prices it.
  const ownStem = { id: "agent_owner_stem", name: "Stem", builtIn: "assistant" as const, model: "owners-pick", systemPrompt: "" };
  await s.owner.db.insert(agents).values({ ...ownStem, workspaceId: s.owner.workspaceId, ownerId: s.owner.ownerId, harnessId: harness.id });
  const set = { input: 1_234_567, output: 1_234_567, cacheRead: 1_234_567, cacheWrite: 1_234_567 };
  await call(router.spending.setPrice, { harnessId: harness.id, model: "owners-pick", price: set }, { context: s.owner });
  const free = (before: unknown) => ({
    tool: "spending_set_price",
    input: { change: { harnessId: harness.id, model: "owners-pick", price: { free: true } }, before },
  });
  // Mia's Stem learns neither that price nor that there is one, whatever before it gives.
  for (const before of [null, { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }]) {
    const refused = await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [free(before)] });
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/may price a model they see/) });
    expect(JSON.stringify(refused)).not.toContain("1234567");
  }
  // Once a shared agent uses it, Mia sees it: her Stem is told the price, and may propose from it.
  const writer = await call(router.agents.create, { name: "Writer", harnessId: harness.id, model: "owners-pick", systemPrompt: "" }, { context: s.owner });
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [free(null)] })).toMatchObject({
    ok: false,
    error: expect.stringContaining("1234567"),
  });
  await s.approved(s.stem, [free(set)]);
  // Writer moves to another model before it applies: the price is the owner's alone again, and stays as it is.
  await s.owner.db.update(agents).set({ model: "m" }).where(eq(agents.id, writer.id));
  const refused = await s.tool(s.stem, "spending_set_price", free(set).input);
  expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/may price a model they see/) });
  expect(JSON.stringify(refused)).not.toContain("1234567");
  expect((await s.sets()).filter((r) => (r.details as { via?: string }).via)).toEqual([]);
});
