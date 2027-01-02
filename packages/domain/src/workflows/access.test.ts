import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  agents,
  audit,
  questions,
  runLimits,
  runners,
  runs,
  stepRuns,
  scheduleFires,
  schedules,
  tools,
  workflowVersions,
  workflows as workflowsTable,
  workspaceMembers,
} from "../db/schema.ts";
import { toolHolder } from "../agents/usage.ts";
import { triggerReader } from "../triggers/access.ts";
import { checked, setAccess } from "../access/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { listAudit } from "../audit/list.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { sessionHarness } from "../engine/session-harness.ts";
import { stored } from "../messages/index.ts";
import { addStep, type AgentStep, nodesOf, type WorkflowDef } from "./model.ts";

// Who may see, run and change a workflow is the shared check's (`access/check.ts`): Workspace, as every workflow starts,
// every member changes it; Private, its owner alone.

async function setup() {
  const owner = await ownerContext();
  const bo = await personContext(owner, "bo", "member");
  const rae = await personContext(owner, "rae", "reader");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  return { owner, bo, rae, agent, runnerId };
}

function withStep(def: WorkflowDef, agentId: string): WorkflowDef {
  const next = addStep(def, { after: def.trigger.field.id }, "n_step", "agent");
  (next.steps[0] as AgentStep).agentId = agentId;
  (next.steps[0] as AgentStep).prompt = "Write.";
  return next;
}

test("a Private workflow lists, opens, runs and changes for its owner alone, its runs read by nobody else; a Workspace one for every member", async () => {
  const { owner, bo, rae, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const def = withStep(created.def, agent.id);
  await call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: owner });
  const names = async (context: typeof owner) => (await call(router.workflows.list, undefined, { context })).map((w) => w.name);

  // Workspace: every member sees it. Read-only people reach no workflow procedure yet (`memberProcedure`).
  expect(await names(bo)).toEqual(["Ship"]);
  await expect(names(rae)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const open = await call(router.runs.start, { workflowId: created.id }, { context: bo });
  expect(await owner.db.select().from(runLimits).where(eq(runLimits.runId, open.runId))).toEqual([]);

  expect(await setAccess(owner, "workflow", created.id, "private")).toMatchObject({ version: expect.any(String) });
  expect(await owner.db.select({ action: audit.action }).from(audit).where(eq(audit.resourceId, created.id))).toEqual([{ action: "workflow.accessChanged" }]);
  expect(await names(owner)).toEqual(["Ship"]);
  // Its owner's list says it is Private: only they list it, so the setting tells nobody anything new.
  expect(await call(router.workflows.list, undefined, { context: owner })).toMatchObject([{ access: "private" }]);
  expect(await names(bo)).toEqual([]);
  // Anyone else finds nothing there: not to open, run, change, pause or delete, nor its runs to list.
  const notThere = { code: "NOT_FOUND", data: { key: "workflows.notFound" } };
  await expect(call(router.workflows.get, { id: created.id }, { context: bo })).rejects.toMatchObject(notThere);
  await expect(call(router.runs.start, { workflowId: created.id }, { context: bo })).rejects.toMatchObject(notThere);
  await expect(call(router.workflows.update, { id: created.id, name: "Mine", def }, { context: bo })).rejects.toMatchObject(notThere);
  await expect(call(router.workflows.delete, { id: created.id }, { context: bo })).rejects.toMatchObject(notThere);
  await expect(call(router.runs.list, { workflowId: created.id }, { context: bo })).rejects.toMatchObject(notThere);

  // Its owner's run keeps it as a limit: only who may open it reads the run.
  const own = await call(router.runs.start, { workflowId: created.id }, { context: owner });
  expect(await owner.db.select({ itemType: runLimits.itemType }).from(runLimits).where(eq(runLimits.runId, own.runId))).toEqual([{ itemType: "workflow" }]);
  await expect(call(router.runs.get, { runId: own.runId }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.runs.get, { runId: own.runId }, { context: owner })).toMatchObject({ run: { id: own.runId } });
});

test("a Workspace workflow's run keeps a Custom agent everyone may use as a limit: the list narrowed, the run closes to whom it leaves out", async () => {
  const { owner, bo, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  const listed = async (grants: { subject: { everyone: true }; level: "view" }[]) =>
    call(router.access.set, await checked(owner, { kind: "agent", id: agent.id, access: "custom", grants }), { context: owner });
  await listed([{ subject: { everyone: true }, level: "view" }]);
  const run = await call(router.runs.start, { workflowId: created.id }, { context: bo });
  const limits = await owner.db.select({ itemType: runLimits.itemType, itemId: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, run.runId));
  expect(limits).toEqual([{ itemType: "agent", itemId: agent.id }]);
  expect(await call(router.runs.get, { runId: run.runId }, { context: bo })).toMatchObject({ run: { id: run.runId } });
  await listed([]);
  await expect(call(router.runs.get, { runId: run.runId }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a Workspace workflow's run keeps a Custom agent only to close the run to readers: made private since, its owner's step doesn't run it", async () => {
  const { owner, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  await call(
    router.access.set,
    await checked(owner, { kind: "agent", id: agent.id, access: "custom", grants: [{ subject: { everyone: true }, level: "view" }] }),
    {
      context: owner,
    },
  );
  // Started while everyone may use the agent: its run keeps it as a limit. Made private before the step starts it.
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: owner });
  expect(await owner.db.select({ itemType: runLimits.itemType }).from(runLimits).where(eq(runLimits.runId, runId))).toEqual([{ itemType: "agent" }]);
  await owner.engine.idle();
  await owner.db.update(agents).set({ access: "private" }).where(eq(agents.id, agent.id));
  // The step's session, read again as a resume would: its agent closed, as a Workspace workflow's step finds one.
  const [run] = await owner.db.select().from(runs).where(eq(runs.id, runId));
  const [step] = await owner.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_step")));
  const def = (await call(router.workflows.get, { id: created.id }, { context: owner })).def;
  const node = nodesOf(def).find((n) => n.id === step!.nodeId)!;
  expect(await sessionHarness(owner.db, run!, node, step!)).toEqual({ problem: stored("agent.closed") });
});

test("another person's private agent named afresh is not there; one the saved steps named already is counted, never named", async () => {
  const { owner, bo, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: bo });
  const def = withStep(created.def, agent.id);
  await call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: bo });
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  // Saved again as it was: the step was there, so Bo learns only that an agent they can't open is in it.
  await expect(call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: bo })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "workflows.privateAgent", agents: [], restricted: 1, privateFits: false },
  });
  // In a new one, the id tells nothing: as an agent that isn't.
  const other = await call(router.workflows.create, { name: "Other" }, { context: bo });
  await expect(call(router.workflows.update, { id: other.id, name: "Other", def: withStep(other.def, agent.id) }, { context: bo })).rejects.toMatchObject({
    code: "NOT_FOUND",
    data: { key: "workflows.agentNotFound" },
  });
});

test("a Private workflow runs its owner's private agent, checked at each start; a Workspace one is refused it", async () => {
  const { owner, agent } = await setup();
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const def = withStep(created.def, agent.id);
  // Its two ways out: the workflow Private, as the agent is its owner's, or the agent opened to the workspace.
  const refused = { key: "workflows.privateAgent", agents: [{ id: agent.id, name: "Writer", manage: true }], restricted: 0, privateFits: true };
  await expect(call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: owner })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: refused,
  });

  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Ship", def }, { context: owner });
  const started = await call(router.runs.start, { workflowId: created.id }, { context: owner });
  await owner.engine.idle();
  // Its step started with that agent: no step failed as one whose agent is closed.
  const [ran] = await owner.db.select({ status: runs.status, error: runs.error }).from(runs).where(eq(runs.id, started.runId));
  expect(ran).not.toMatchObject({ status: "failed" });

  // The agent no longer its owner's (handed to someone else): the workflow starts nothing more.
  await owner.db.update(agents).set({ ownerId: "bo" }).where(eq(agents.id, agent.id));
  await expect(call(router.runs.start, { workflowId: created.id }, { context: owner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a save in flight as its owner makes the workflow Private writes nothing: edit is read again under its lock", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  // Made Private between Bo's first check and the save's transaction.
  const raced = Object.assign(Object.create(bo.db) as typeof bo.db, {
    transaction: (async (...args: Parameters<typeof bo.db.transaction>) => {
      await owner.db.update(workflowsTable).set({ access: "private" }).where(eq(workflowsTable.id, created.id));
      return bo.db.transaction(...args);
    }) as typeof bo.db.transaction,
  });
  await expect(call(router.workflows.update, { id: created.id, name: "Mine now", def: created.def }, { context: { ...bo, db: raced } })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect((await owner.db.select({ name: workflowsTable.name }).from(workflowsTable).where(eq(workflowsTable.id, created.id)))[0]).toEqual({ name: "Ship" });
});

test("a manager reads how many of other people's Private workflows have a step on a table, never which nor their steps", async () => {
  const { owner, bo } = await setup();
  const table = await call(router.tables.create, { name: "Salaries" }, { context: owner });
  const created = await call(router.workflows.create, { name: "Bo's pay run" }, { context: bo });
  const step = { id: "n_find", key: "find", type: "data", name: "Look up pay", action: "find-rows", tableId: table.id, filters: [] };
  await owner.db
    .update(workflowVersions)
    .set({ def: { ...created.def, steps: [step] } as never })
    .where(eq(workflowVersions.workflowId, created.id));
  await setAccess(bo, "workflow", created.id, "private");
  const uses = await call(router.tables.uses, { id: table.id }, { context: owner });
  expect({ workflows: uses.workflows, privateWorkflows: uses.privateWorkflows }).toEqual({ workflows: [], privateWorkflows: 1 });
  expect(JSON.stringify(uses)).not.toMatch(/Look up pay|Bo's pay run/);
});

test("a tool account counts the Private workflows it can't open that use it, and their runs still going, never naming one", async () => {
  const { owner, bo } = await setup();
  await owner.db.insert(tools).values({
    ...{ id: "tool_pay", ownerId: owner.ownerId, workspaceId: owner.workspaceId, name: "Payroll", kind: "http" as const },
    ...{ url: "https://mcp.example.com/", transport: "streamable-http" as const, actions: [{ name: "pay", description: "", inputSchema: { type: "object" } }] },
  });
  const created = await call(router.workflows.create, { name: "Bo's pay run" }, { context: bo });
  const step = { id: "n_pay", key: "pay", type: "tool", name: "Pay out", toolId: "tool_pay", action: "pay" };
  await owner.db
    .update(workflowVersions)
    .set({ def: { ...created.def, steps: [step] } as never })
    .where(eq(workflowVersions.workflowId, created.id));
  await setAccess(bo, "workflow", created.id, "private");
  const remove = () => call(router.tools.delete, { id: "tool_pay" }, { context: owner });
  await expect(remove()).rejects.toMatchObject({ code: "CONFLICT", message: "1 Private workflow you can’t open uses this tool." });
  // Its owner reads it named.
  expect(await toolHolder(triggerReader({ db: bo.db, actorId: bo.ownerId }), owner.workspaceId, "tool_pay")).toEqual({
    key: "tools.holder.workflow",
    values: { name: "Bo's pay run" },
  });

  // Archived, only a run still going on that version holds it.
  await owner.db.update(workflowsTable).set({ archivedAt: new Date() }).where(eq(workflowsTable.id, created.id));
  await owner.db.insert(runs).values({
    ...{ id: "run_pay", workspaceId: owner.workspaceId, ownerId: bo.ownerId, source: "workflow" as const, workflowId: created.id },
    ...{ version: 1, status: "running" as const, trigger: { own: true, type: "manual" as const } },
  });
  await expect(remove()).rejects.toMatchObject({ code: "CONFLICT", message: "1 run of a Private workflow you can’t open still uses this tool." });
  expect(await toolHolder(triggerReader({ db: bo.db, actorId: bo.ownerId }), owner.workspaceId, "tool_pay")).toEqual({
    key: "tools.holder.run",
    values: { name: "Bo's pay run" },
  });
});

test("a Private workflow on its owner's private agent isn't opened, even where nobody else would be let in: its two ways out", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  // Opened, it would start nothing: refused, its agent named, Private the setting that fits.
  expect(await setAccess(owner, "workflow", created.id, "workspace")).toMatchObject({
    refused: { people: { names: [] }, items: [{ kind: "agent", id: agent.id, name: "Writer" }], fit: { access: "private" } },
  });
  expect((await owner.db.select({ access: workflowsTable.access }).from(workflowsTable).where(eq(workflowsTable.id, created.id)))[0]).toEqual({
    access: "private",
  });
});

test("a Private workflow's run keeps its owner's agent as a limit: reopened without that step, the run stays theirs", async () => {
  const { owner, bo, agent } = await setup();
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: owner });
  const limits = await owner.db.select({ itemType: runLimits.itemType, itemId: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId));
  expect(limits).toContainEqual({ itemType: "agent", itemId: agent.id });

  await call(router.workflows.update, { id: created.id, name: "Ship", def: created.def }, { context: owner });
  await setAccess(owner, "workflow", created.id, "workspace");
  await expect(call(router.runs.get, { runId }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("who oversees private items sees that a Private workflow is there and whose, never its name, and may stop its runs and delete it", async () => {
  const { owner, bo, agent, runnerId } = await setup();
  // Its run is served only by a runner whose owner can open the workflow.
  await owner.db.update(runners).set({ ownerId: bo.ownerId }).where(eq(runners.id, runnerId));
  const created = await call(router.workflows.create, { name: "Bo's plan" }, { context: bo });
  // A step that keeps its run going.
  await call(router.workflows.update, { id: created.id, name: "Bo's plan", def: withStep(created.def, agent.id) }, { context: bo });
  await setAccess(bo, "workflow", created.id, "private");
  const run = await call(router.runs.start, { workflowId: created.id }, { context: bo });

  const closed = await call(router.workflows.closed, undefined, { context: owner });
  expect(closed).toEqual([{ id: created.id, owner: { name: expect.any(String) }, createdAt: expect.any(Date), running: true }]);
  expect(JSON.stringify(closed)).not.toContain("Bo's plan");
  await expect(call(router.workflows.closed, undefined, { context: bo })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Nor found by search, nor opened.
  expect((await call(router.search.resources, { query: "plan" }, { context: owner })).workflows).toEqual([]);
  expect((await call(router.search.resources, { query: "plan" }, { context: bo })).workflows).toEqual([{ id: created.id, name: "Bo's plan" }]);
  await expect(call(router.workflows.get, { id: created.id }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });

  await expect(call(router.workflows.delete, { id: created.id }, { context: owner })).rejects.toMatchObject({ code: "CONFLICT" });
  await call(router.workflows.stopClosed, { id: created.id }, { context: owner });
  const stopped = await owner.db.select({ ownerId: audit.ownerId, details: audit.details }).from(audit).where(eq(audit.action, "workflow.runsStopped"));
  expect(stopped).toEqual([{ ownerId: owner.ownerId, details: { jobs: 1 } }]);
  expect(await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.runId))).not.toEqual([{ status: "running" }]);
  await call(router.workflows.delete, { id: created.id }, { context: owner });
  expect(await call(router.workflows.list, undefined, { context: bo })).toEqual([]);
  // Who deleted it, by its id alone.
  const deleted = await owner.db.select({ ownerId: audit.ownerId, details: audit.details }).from(audit).where(eq(audit.action, "workflow.deleted"));
  expect(deleted).toEqual([{ ownerId: owner.ownerId, details: { access: "private" } }]);
});

test("who oversees stops only the runs of a workflow they can't open, and sees an imported Private one no one has taken yet", async () => {
  const { owner, bo, agent } = await setup();
  const open = await call(router.workflows.create, { name: "Shared" }, { context: bo });
  await call(router.workflows.update, { id: open.id, name: "Shared", def: withStep(open.def, agent.id) }, { context: bo });
  const run = await call(router.runs.start, { workflowId: open.id }, { context: bo });
  // A Workspace workflow's runs are their starters' to stop.
  await expect(call(router.workflows.stopClosed, { id: open.id }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.runId))).toEqual([{ status: "running" }]);

  const waiting = await call(router.workflows.create, { name: "Imported" }, { context: bo });
  await setAccess(bo, "workflow", waiting.id, "private");
  await owner.db.update(workflowsTable).set({ ownerId: null }).where(eq(workflowsTable.id, waiting.id));
  expect((await call(router.workflows.closed, undefined, { context: owner })).map((w) => w.id)).toEqual([waiting.id]);
});

test("a Private workflow's schedule is its owner's: made Private, the schedule moves to them, and nobody else saves it", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Weekly" }, { context: bo });
  const def = onSchedule(created.def, "0 9 * * 1");
  await call(router.workflows.update, { id: created.id, name: "Weekly", def }, { context: bo });
  // Made the owner's ("Make it mine") while it is the workspace's.
  await call(router.workflows.update, { id: created.id, name: "Weekly", def, takeOver: true }, { context: owner });
  const scheduleOwner = async () =>
    (await owner.db.select({ ownerId: schedules.ownerId }).from(schedules).where(eq(schedules.workflowId, created.id)))[0]?.ownerId;
  expect(await scheduleOwner()).toBe(owner.ownerId);

  await setAccess(bo, "workflow", created.id, "private");
  expect(await scheduleOwner()).toBe("bo");
  // Recorded as a save of its schedule records it.
  const moved = await owner.db.select({ ownerId: audit.ownerId, details: audit.details }).from(audit).where(eq(audit.action, "trigger.workflowSchedule"));
  expect(moved.at(-1)).toMatchObject({ ownerId: "bo", details: { owner: "changed" } });
  // Missed, it is in the waiting list of whoever may open it alone, who manages the workspace included.
  const lastWeek = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await owner.db.update(schedules).set({ nextFireAt: lastWeek, lastCheckedAt: lastWeek });
  const waits = async (context: typeof owner) => (await call(router.spending.waits, { subject: { scope: "automations" } }, { context })).schedules;
  expect(await waits(owner)).toEqual([]);
  expect(await waits(bo)).toEqual([expect.objectContaining({ id: created.id })]);
  // Its owner saves it as theirs; nobody else reaches it.
  await call(router.workflows.update, { id: created.id, name: "Weekly", def }, { context: bo });
  expect(await scheduleOwner()).toBe("bo");
  await expect(call(router.workflows.update, { id: created.id, name: "Weekly", def, takeOver: true }, { context: owner })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("a removed person's Private workflow left with them: its run going stops, and it starts nothing on its schedule, as their private triggers", async () => {
  const { owner, bo, agent, runnerId } = await setup();
  await owner.db.update(runners).set({ ownerId: bo.ownerId }).where(eq(runners.id, runnerId));
  const created = await call(router.workflows.create, { name: "Weekly" }, { context: bo });
  const def = onSchedule(withStep(created.def, agent.id), "0 9 * * *");
  await call(router.workflows.update, { id: created.id, name: "Weekly", def }, { context: bo });
  await setAccess(bo, "workflow", created.id, "private");
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: bo });
  await call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "bo" }, { context: owner });
  await owner.engine.endLeft();
  expect((await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]?.status).not.toMatch(/running|waiting/);
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await owner.db.update(schedules).set({ nextFireAt: yesterday, lastCheckedAt: yesterday });
  await new Scheduler(owner.db, owner.engine).tick();
  expect(await owner.db.select({ status: scheduleFires.status, message: scheduleFires.message }).from(scheduleFires)).toEqual([
    { status: "refused", message: stored("workflows.ownerLeft") },
  ]);
  expect(await owner.db.select({ id: runs.id }).from(runs)).toEqual([{ id: runId }]);
});

test("a page's workflow form is refused when someone who opens the page can't open the workflow", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await setAccess(owner, "workflow", created.id, "private");
  const page = await call(router.pages.create, { title: "Desk" }, { context: owner });
  // Her own page: the form is hers to add.
  await call(router.widgets.create, { pageId: page.id, type: "workflow-form", workflowId: created.id }, { context: owner });
  const shared = await call(router.pages.create, { title: "Board" }, { context: owner });
  await setAccess(owner, "page", shared.id, "workspace");
  await expect(call(router.widgets.create, { pageId: shared.id, type: "workflow-form", workflowId: created.id }, { context: owner })).rejects.toMatchObject({
    data: { key: "pages.workflowFormClosed" },
  });
  // Someone who can't open the workflow finds none to add.
  await expect(call(router.widgets.create, { pageId: shared.id, type: "workflow-form", workflowId: created.id }, { context: bo })).rejects.toMatchObject({
    data: { key: "workflows.notFound" },
  });
});

/** Bo's hourly workflow, its last time missed, and a scheduler on a clock the test moves. */
async function missedSchedule(step = false) {
  const s = await setup();
  const created = await call(router.workflows.create, { name: "Hourly" }, { context: s.bo });
  const def = onSchedule(step ? withStep(created.def, s.agent.id) : created.def, "0 * * * *");
  await call(router.workflows.update, { id: created.id, name: "Hourly", def }, { context: s.bo });
  let now = new Date("2026-11-12T09:30:00Z");
  const hour = 60 * 60_000;
  const due = { nextFireAt: new Date(now.getTime() - hour / 2), lastCheckedAt: new Date(now.getTime() - 2 * hour) };
  await s.owner.db.update(schedules).set(due).where(eq(schedules.workflowId, created.id));
  const scheduler = new Scheduler(s.owner.db, s.owner.engine, { now: () => now });
  const later = (ms: number) => (now = new Date(now.getTime() + ms));
  const fires = () => s.owner.db.select().from(scheduleFires).where(eq(scheduleFires.workflowId, created.id));
  const items = () => s.owner.db.select().from(questions).where(eq(questions.addresseeId, "bo"));
  return { ...s, created, scheduler, later, fires, items };
}

test("a schedule whose person, still a member, may no longer open its workflow fires nothing; they are told whom to ask, and it fires once access is back", async () => {
  const { owner, created, scheduler, later, fires, items } = await missedSchedule();
  // Closed to Bo, whose schedule it still is: the owner's Private workflow.
  await owner.db.update(workflowsTable).set({ access: "private", ownerId: owner.ownerId }).where(eq(workflowsTable.id, created.id));
  await scheduler.tick();
  later(6 * 60_000);
  await scheduler.tick();
  expect(await fires()).toEqual([]);
  expect(await items()).toEqual([
    expect.objectContaining({
      status: "pending",
      payload: expect.objectContaining({
        source: { kind: "workflow", workflowId: created.id },
        closed: { kind: "workflow", id: created.id },
        ask: owner.ownerId,
      }),
    }),
  ]);
  await owner.db.update(workflowsTable).set({ access: "workspace" }).where(eq(workflowsTable.id, created.id));
  later(6 * 60_000);
  await scheduler.tick();
  expect(await fires()).toHaveLength(1);
  expect((await items())[0]).toMatchObject({ status: "answered", answer: { kind: "notice", action: "released" } });
});

test("a Workspace workflow's schedule whose step's agent someone else made private waits: its person is told to ask the agent's owner, and it fires once when the agent is open again", async () => {
  const { owner, agent, created, scheduler, later, fires, items } = await missedSchedule(true);
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  await scheduler.tick();
  later(6 * 60_000);
  await scheduler.tick();
  expect(await fires()).toEqual([]);
  expect(await items()).toEqual([
    expect.objectContaining({ status: "pending", payload: expect.objectContaining({ closed: { kind: "agent", id: agent.id }, ask: owner.ownerId }) }),
  ]);
  const audited = async () =>
    (await owner.db.select().from(audit).where(eq(audit.resourceId, created.id)))
      .filter((a) => a.action === "trigger.held" || a.action === "trigger.released")
      .map((a) => a.action);
  expect(await audited()).toEqual(["trigger.held"]);
  await owner.db.update(agents).set({ access: "workspace" }).where(eq(agents.id, agent.id));
  later(6 * 60_000);
  await scheduler.tick();
  expect(await fires()).toHaveLength(1);
  expect((await items())[0]).toMatchObject({ status: "answered" });
  expect(await audited()).toEqual(["trigger.held", "trigger.released"]);
});

test("a waiting schedule's item goes with the schedule: made a button, the workflow tells no one again, even once scheduled anew", async () => {
  const { owner, bo, agent, created, scheduler, later, items } = await missedSchedule(true);
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  await scheduler.tick();
  expect(await items()).toHaveLength(1);
  // Saved without that step (a Workspace workflow can't name a private agent): a button, then a schedule again.
  await call(router.workflows.update, { id: created.id, name: "Hourly", def: created.def }, { context: bo });
  expect(await items()).toEqual([]);
  await call(router.workflows.update, { id: created.id, name: "Hourly", def: onSchedule(created.def, "0 * * * *") }, { context: bo });
  later(6 * 60_000);
  expect(await items()).toEqual([]);
});

test("a Private workflow's held schedule is in the Audit only for who may open the workflow", async () => {
  const { owner, bo, agent, created, scheduler, items } = await missedSchedule(true);
  const mia = await personContext(owner, "mia", "manager");
  await setAccess(bo, "workflow", created.id, "private");
  // Bo's own agent stays theirs to run: the closed one is the owner's, made private after.
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  await scheduler.tick();
  expect(await items()).toHaveLength(1);
  const held = async (context: typeof mia) =>
    (await call(router.audit.list, { action: "trigger.held" }, { context })).rows.filter((r) => r.resourceId === created.id).length;
  expect(await held(mia)).toBe(0);
  // Opened to the workspace, its row is every manager's to read.
  await owner.db.update(workflowsTable).set({ access: "workspace" }).where(eq(workflowsTable.id, created.id));
  expect(await held(mia)).toBe(1);
});

test("a Private workflow whose owner left waits for nothing and tells nobody: its fire is refused, as its owner left", async () => {
  const { owner, bo, created, scheduler, fires, items } = await missedSchedule();
  await setAccess(bo, "workflow", created.id, "private");
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "bo"));
  await scheduler.tick();
  expect((await fires()).map((f) => ({ status: f.status, message: f.message }))).toEqual([{ status: "refused", message: stored("workflows.ownerLeft") }]);
  expect(await items()).toEqual([]);
  expect(await owner.db.select({ id: runs.id }).from(runs).where(eq(runs.workflowId, created.id))).toEqual([]);
});

/** The trigger of `def` as a schedule on `cron`, Paris time. */
function onSchedule(def: WorkflowDef, cron: string): WorkflowDef {
  const { id } = def.trigger.field;
  return { ...def, trigger: { type: "schedule", field: { id, key: "start", type: "schedule", label: "Start", cron, timezone: "Europe/Paris" } } };
}

test("a Workspace workflow made Private: its runs so far stay read as they were, never under its name since", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: owner });

  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Bonuses", def: created.def }, { context: owner });
  expect((await call(router.runs.get, { runId }, { context: bo })).run.id).toBe(runId);
  const listed = (await call(router.runs.list, {}, { context: bo })).find((r) => r.id === runId);
  expect(listed?.workflowName).toBe("Private workflow");
  expect((await call(router.runs.list, {}, { context: owner })).find((r) => r.id === runId)?.workflowName).toBe("Bonuses");
});

test("an earlier version goes to whoever reads a run that started on it: one saved while the workflow was Private, to nobody else", async () => {
  const { owner, bo, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await call(router.runs.start, { workflowId: created.id }, { context: owner });
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  await call(router.workflows.update, { id: created.id, name: "Ship", def: created.def }, { context: owner });
  await setAccess(owner, "workflow", created.id, "workspace");
  const { version } = await call(router.workflows.get, { id: created.id }, { context: bo });

  expect((await call(router.workflows.get, { id: created.id, version: 1 }, { context: bo })).version).toBe(1);
  await expect(call(router.workflows.get, { id: created.id, version: version - 1 }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // No run started on it: it was only ever a step on the way, served to nobody.
  await expect(call(router.workflows.get, { id: created.id, version: version - 1 }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test('a member\'s failure of a workflow made Private since says "Private workflow" in their Inbox, never its new name', async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await owner.db.insert(runs).values({
    ...{ id: "run_bo_failed", workspaceId: owner.workspaceId, ownerId: bo.ownerId, source: "workflow" as const, workflowId: created.id },
    ...{ version: 1, status: "failed" as const, finishedAt: new Date(), trigger: { own: true, type: "manual" as const } },
  });
  expect((await call(router.runs.failures, undefined, { context: bo })).map((f) => f.workflow?.name)).toEqual(["Ship"]);

  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Bonuses", def: created.def }, { context: owner });
  expect((await call(router.runs.failures, undefined, { context: bo })).map((f) => f.workflow?.name)).toEqual(["Private workflow"]);
});

test("a page's form of a workflow made Private since keeps its place, untitled, for whoever may no longer open it", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const { id: pageId } = await call(router.pages.create, { title: "Desk" }, { context: owner });
  await call(router.widgets.create, { pageId, type: "workflow-form", workflowId: created.id }, { context: owner });
  await setAccess(owner, "page", pageId, "workspace");
  expect((await call(router.pages.get, { id: pageId }, { context: bo })).widgets.map((w) => w.title)).toEqual(["Ship"]);

  await setAccess(owner, "workflow", created.id, "private");
  expect((await call(router.pages.get, { id: pageId }, { context: bo })).widgets.map((w) => w.title)).toEqual([""]);
  expect((await call(router.pages.get, { id: pageId }, { context: owner })).widgets.map((w) => w.title)).toEqual(["Ship"]);
  // Nor told back by a change of its own.
  const [form] = (await call(router.pages.get, { id: pageId }, { context: owner })).widgets;
  expect(await call(router.widgets.update, { id: form!.id, title: "Run it" }, { context: bo })).toMatchObject({ title: "" });
});

test("no one reads an Audit row about a workflow they may not open, a Job nor its person, but the rows of their own", async () => {
  const { owner, bo } = await setup();
  const created = await call(router.workflows.create, { name: "Bo's plan" }, { context: bo });
  await setAccess(bo, "workflow", created.id, "private");
  const changed = (rows: { action: string; resourceId: string | null }[]) =>
    rows.filter((r) => r.action === "workflow.accessChanged" && r.resourceId === created.id);
  const job = await jobIdentity(owner);
  expect(changed((await listAudit(owner.db, { id: owner.ownerId, job }, owner.workspaceId, {})).rows)).toEqual([]);
  expect(changed((await listAudit(owner.db, owner.ownerId, owner.workspaceId, {})).rows)).toEqual([]);
  expect(changed((await listAudit(bo.db, bo.ownerId, bo.workspaceId, {})).rows)).toHaveLength(1);
});
