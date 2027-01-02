import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { accessGrants, agentConsults, agents, audit, harnesses, runners, spendingCalls, stepRuns, workspaceMembers } from "../db/schema.ts";
import { buildPage } from "../pages/build.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { limitsOf } from "../spending/limits.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "./call.ts";
import { proposalView } from "./proposals.ts";

// Any agent with `configure` proposes what the workspace may spend; only a person who manages the
// workspace approves it, checked when it is proposed and again in the write. No agent raises its own
// limit any other way: `spending-gate.test.ts`.

const TOOLS = ["spending_set_budget", "spending_set_job_limit", "spending_set_price", "spending_set_runner_plan_limit", "spending_set_time_zone"];

/** Mia manages the workspace and Lea is a member, each with their Stem's chat going. Both started Builder (`configure`), which Mia made. */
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
  const { triggerId, agentId } = await stemOf(mia, harness.id);
  const stem = await start(mia, "mia", triggerId, agentId);
  const leas = await start(lea, "lea", triggerId, agentId);
  const made = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: mia });
  const go = await call(
    router.triggers.create,
    { agentId: made.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: mia },
  );
  const builder = await start(mia, "mia", go.id, made.id);
  const leasBuilder = await start(lea, "lea", go.id, made.id);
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
  return { owner, mia, stem, leas, builder, leasBuilder, harness, runnerId, agentId: made.id, triggerId: go.id, tool, approved, budget, sets };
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

test("spending proposals › every agent with configure is offered them, and no other", async () => {
  const s = await setup();
  const names = async (job: JobIdentity) => (await toolsOf(s.owner.db, job)).map((t) => t.name).filter((n) => TOOLS.includes(n));
  for (const job of [s.stem, s.leas, s.builder, s.leasBuilder]) expect((await names(job)).sort()).toEqual(TOOLS);
  // Without an item someone who manages the workspace approved, the call is refused.
  for (const job of [s.stem, s.builder])
    expect(await s.tool(job, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
  await s.owner.db
    .update(agents)
    .set({ bundles: ["data"] })
    .where(eq(agents.id, s.agentId));
  expect(await names(s.builder)).toEqual([]);
  expect(await s.tool(s.builder, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/may not use/) });
  expect(await s.budget()).toEqual({ period: "month", cents: 5000 });
  expect(await s.sets()).toEqual([]);
});

test("spending proposals › an approved raise applies once, as its approver's change", async () => {
  const s = await setup();
  const id = await s.approved(s.builder, [raise]);
  expect(await s.tool(s.builder, "proposal_apply", { proposalId: id })).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect(await s.budget()).toEqual({ period: "month", cents: 25_000 });
  const set = { actor: { type: "user", userId: "mia" }, details: { setting: "budget", scope: "workspace", period: "month", before: 5000, after: 25_000 } };
  expect(await s.sets()).toEqual([set]);
  // Once.
  expect(await s.tool(s.builder, "spending_set_budget", raise.input)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/needs the owner's approval/),
  });
  // It is whoever approved it who counts, not who started the Job: the owner's yes applies too.
  const more = { ...raise, input: { change: { scope: "workspace", cents: 30_000 }, before: { period: "month", cents: 25_000 } } };
  await s.approved(s.stem, [more], s.owner.ownerId);
  expect(await s.tool(s.stem, "spending_set_budget", more.input)).toMatchObject({ ok: true });
  expect(await s.sets()).toContainEqual({
    actor: { type: "user", userId: s.owner.ownerId },
    details: { setting: "budget", scope: "workspace", period: "month", before: 25_000, after: 30_000 },
  });
});

test("spending proposals › a stale before is refused", async () => {
  const s = await setup();
  // Proposed from another value than the budget's, it is refused before anyone is asked, with the value now.
  const stale = { ...raise, input: { ...raise.input, before: { period: "month", cents: 8000 } } };
  expect(await s.tool(s.stem, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [stale] })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/"cents":5000/),
  });
  // Approved, then changed by a person before it applies: it applies nothing, and the agent proposes again.
  await s.approved(s.stem, [raise]);
  await call(router.spending.setBudget, { scope: "workspace", cents: 10_000 }, { context: s.mia });
  expect(await s.tool(s.stem, "spending_set_budget", raise.input)).toMatchObject({ ok: false, error: expect.stringMatching(/"cents":10000/) });
  expect(await s.budget()).toEqual({ period: "month", cents: 10_000 });
  expect(await s.sets()).toHaveLength(1);
});

test("spending proposals › spending items come first", async () => {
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

test("spending proposals › each change shows its before and after, its subject's name, and what a lowering would pause", async () => {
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

test("spending proposals › a removed override shows the limit its Jobs inherit, what it pauses, and applies only while it holds", async () => {
  const s = await setup();
  // Go's Jobs may spend $20 each, Builder's $5; Builder's Job from Go has spent $8.
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: s.triggerId, cents: 2000 }, { context: s.mia });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.agentId, cents: 500 }, { context: s.mia });
  await spend(s, 8_000_000);
  const inherit = { tool: "spending_set_job_limit", input: { change: { scope: "trigger", triggerId: s.triggerId, cents: null }, before: 2000 } };
  const id = await s.approved(s.stem, [inherit]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items[0]!.shown).toEqual({ name: "Go", agent: "Builder", inherits: 500, pauses: { jobs: 1 } });
  // Builder's limit changed before it applies: its approver read $5, not $10.
  await call(router.spending.setJobLimit, { scope: "agent", agentId: s.agentId, cents: 1000 }, { context: s.mia });
  expect(await s.tool(s.stem, "spending_set_job_limit", inherit.input)).toMatchObject({ ok: false, error: expect.stringMatching(/1000 cents now/) });
  expect(await s.sets()).toHaveLength(3);
  // Approved for the limit it inherits now, it applies.
  await s.approved(s.stem, [inherit]);
  expect(await s.tool(s.stem, "spending_set_job_limit", inherit.input)).toMatchObject({ ok: true });
});

test("spending proposals › a trigger deletion names its budget, held work and forms on pages", async () => {
  const s = await setup();
  await call(router.spending.setBudget, { scope: "trigger", triggerId: s.triggerId, budget: { period: "day", cents: 1000 } }, { context: s.mia });
  // Builder's Job is held by Go's budget: its next call wouldn't fit.
  await s.owner.db
    .update(stepRuns)
    .set({ pendingAction: { paused: "budget", by: { scope: "trigger", id: s.triggerId, period: "day", name: "Go" }, need: 100_000_000 } as never })
    .where(eq(stepRuns.runId, s.builder.runId));
  // Go's form is on Mia's page: it goes with Go.
  const page = await call(router.pages.create, { title: "Mine" }, { context: s.mia });
  await call(router.widgets.create, { pageId: page.id, type: "trigger-form", triggerId: s.triggerId }, { context: s.mia });
  // A built page presses it too.
  await s.owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: s.owner.workspaceId,
      title: "Desk",
      code: "<p>Go</p>",
      powers: { startAgents: [s.triggerId] },
      agentId: s.agentId,
      approvedBy: s.owner.ownerId,
    }),
  );
  const id = await s.approved(s.stem, [
    { tool: "triggers_delete", input: { id: s.triggerId } },
    { tool: "agents_delete", input: { id: s.agentId } },
  ]);
  const view = await proposalView(s.owner.db, "mia", id);
  expect(view!.items).toMatchObject([
    { tool: "triggers_delete", shown: { forms: 1, built: 1, budget: { period: "day", cents: 1000, reached: true, jobs: 1, items: 0 } } },
    { tool: "agents_delete", shown: { pausedJobs: 1 } },
  ]);
  // One waiting for its person's own plan limit stops with its agent too.
  await s.owner.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "planLimit", plan: { harness: "codex", window: "300", until: new Date().toISOString() } } })
    .where(eq(stepRuns.runId, s.builder.runId));
  const again = await s.approved(s.stem, [{ tool: "agents_delete", input: { id: s.agentId } }]);
  expect((await proposalView(s.owner.db, "mia", again))!.items).toMatchObject([{ tool: "agents_delete", shown: { pausedJobs: 1 } }]);
  // Of one another agent's Job doesn't reach, nothing is counted: its card, which the Job reads too, says none.
  await s.owner.db.update(agents).set({ access: "custom" }).where(eq(agents.id, s.agentId));
  // The runner's owner on its list, as its answers go to their runner.
  await s.owner.db
    .insert(accessGrants)
    .values({ id: "grant_runner", workspaceId: s.owner.workspaceId, itemType: "agent", itemId: s.agentId, userId: s.owner.ownerId, level: "view" });
  const other = await call(router.agents.create, { name: "Other", harnessId: s.harness.id, systemPrompt: "", bundles: ["configure"] }, { context: s.mia });
  const press = await call(
    router.triggers.create,
    { agentId: other.id, name: "Press", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.mia },
  );
  const job = {
    runId: (await call(router.jobs.start, { triggerId: press.id }, { context: s.mia })).runId,
    ownerId: "mia",
    workspaceId: s.owner.workspaceId,
    agentId: other.id,
  };
  const unreached = await s.tool(job, "propose", {
    outcome: "Tidy",
    difference: "One agent fewer.",
    items: [{ tool: "agents_delete", input: { id: s.agentId } }],
  });
  expect(unreached).toMatchObject({ ok: true });
  const stored = await proposalView(s.owner.db, "mia", (unreached as { output: { proposalId: string } }).output.proposalId);
  expect(stored!.items).toMatchObject([{ tool: "agents_delete" }]);
  expect(stored!.items[0]).not.toHaveProperty("shown.pausedJobs");
  // Named on its list, it is reached, and counted.
  await s.owner.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, other.id));
  await s.owner.db.insert(agentConsults).values({ agentId: other.id, consultedId: s.agentId });
  const named = await s.approved(job, [{ tool: "agents_delete", input: { id: s.agentId } }]);
  expect((await proposalView(s.owner.db, "mia", named))!.items).toMatchObject([{ tool: "agents_delete", shown: { pausedJobs: 1 } }]);
});

test("spending proposals › a price applies only to the endpoint it was approved for", async () => {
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
  expect(await s.sets()).toEqual([]);
  // Approved for the endpoint as it is, it applies.
  await s.approved(s.stem, [free]);
  expect(await s.tool(s.stem, "spending_set_price", free.input)).toMatchObject({ ok: true });
});

test("spending proposals › a runner's plan limit applies as its approver's change, and a member's approval sets nothing", async () => {
  const s = await setup();
  const caps = async () => (await s.owner.db.select({ caps: runners.planCaps }).from(runners).where(eq(runners.id, s.runnerId)))[0]!.caps;
  const item = (percent: number | null, before: number | null) => ({
    tool: "spending_set_runner_plan_limit",
    input: { change: { runnerId: s.runnerId, harness: "claude-code", window: "300", percent }, before },
  });
  await s.approved(s.stem, [item(80, null)], "lea");
  expect(await s.tool(s.stem, "spending_set_runner_plan_limit", item(80, null).input)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^Only a person who manages the workspace/),
  });
  expect([await caps(), await s.sets()]).toEqual([{}, []]);
  // Its approver no longer manages the workspace when it applies: nothing either.
  await s.approved(s.stem, [item(80, null)]);
  const role = (to: "manager" | "member") => s.owner.db.update(workspaceMembers).set({ role: to }).where(eq(workspaceMembers.userId, "mia"));
  await role("member");
  expect(await s.tool(s.stem, "spending_set_runner_plan_limit", item(80, null).input)).toMatchObject({ ok: false });
  expect(await caps()).toEqual({});
  await role("manager");
  const id = await s.approved(s.stem, [item(70, null)]);
  expect((await proposalView(s.owner.db, "mia", id))!.items[0]).toMatchObject({ shown: { name: "Workstation" } });
  expect(await s.tool(s.stem, "spending_set_runner_plan_limit", item(70, null).input)).toMatchObject({ ok: true });
  expect(await caps()).toEqual({ "claude-code": { "300": 70 } });
  expect(await s.sets()).toEqual([
    {
      actor: { type: "user", userId: "mia" },
      details: { setting: "plan-limit", scope: "runner", runnerId: s.runnerId, harnessKind: "claude-code", window: "300", percent: 70 },
    },
  ]);
});
