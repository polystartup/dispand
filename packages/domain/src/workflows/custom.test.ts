import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { checked, setAccess } from "../access/test-support.ts";
import { sessionHarness } from "../engine/session-harness.ts";
import { agents, runLimits, runners, runs, stepRuns, workflows as workflowsTable } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { addStep, type AgentStep, nodesOf, type WorkflowDef } from "./model.ts";
import { workflowNameFor } from "./names.ts";

// A Custom workflow is open to its owner and its list, at each one's level, as a Custom agent is (`access/check.ts`).

type Grant = { subject: { userId: string } | { everyone: true }; level: "view" | "edit" | "manage" };

async function setup() {
  const owner = await ownerContext();
  const bo = await personContext(owner, "bo", "member");
  const cleo = await personContext(owner, "cleo", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const listed = async (by: typeof owner, id: string, grants: Grant[]) =>
    call(router.access.set, await checked(by, { kind: "workflow", id, access: "custom", grants }), { context: by });
  return { owner, bo, cleo, agent, runnerId, listed };
}

function withStep(def: WorkflowDef, agentId: string): WorkflowDef {
  const next = addStep(def, { after: def.trigger.field.id }, "n_step", "agent");
  (next.steps[0] as AgentStep).agentId = agentId;
  (next.steps[0] as AgentStep).prompt = "Write.";
  return next;
}

test("custom workflow › its list opens it at each one's level; anyone else finds nothing, and reads it as a restricted workflow", async () => {
  const { owner, bo, cleo, listed } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  expect(await listed(owner, created.id, [{ subject: { userId: "bo" }, level: "view" }])).toEqual({ version: expect.any(String) });
  const names = async (context: typeof owner) => (await call(router.workflows.list, undefined, { context })).map((w) => w.name);
  expect([await names(owner), await names(bo), await names(cleo)]).toEqual([["Ship"], ["Ship"], []]);
  // View starts it, Edit changes it.
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: bo });
  await expect(call(router.workflows.update, { id: created.id, name: "Mine", def: created.def }, { context: bo })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const notThere = { code: "NOT_FOUND", data: { key: "workflows.notFound" } };
  await expect(call(router.workflows.get, { id: created.id }, { context: cleo })).rejects.toMatchObject(notThere);
  await expect(call(router.runs.start, { workflowId: created.id }, { context: cleo })).rejects.toMatchObject(notThere);
  await expect(call(router.runs.get, { runId }, { context: cleo })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const nameTo = async (context: typeof owner) =>
    (
      await owner.db
        .select({ name: workflowNameFor<string>({ db: owner.db, ownerId: context.ownerId }) })
        .from(workflowsTable)
        .where(eq(workflowsTable.id, created.id))
    )[0]!.name;
  expect([await nameTo(bo), await nameTo(cleo)]).toEqual(["Ship", "A restricted workflow"]);
  // Private, it is called so.
  await setAccess(owner, "workflow", created.id, "private");
  expect(await nameTo(cleo)).toBe("Private workflow");
});

test("custom workflow › who oversees sees that it is there, whose and since when, never its name, and may delete it", async () => {
  const { owner, bo, listed } = await setup();
  const created = await call(router.workflows.create, { name: "Bo's plan" }, { context: bo });
  await listed(bo, created.id, [{ subject: { userId: "cleo" }, level: "view" }]);
  const closed = await call(router.workflows.closed, undefined, { context: owner });
  expect(closed).toEqual([{ id: created.id, owner: { name: expect.any(String) }, createdAt: expect.any(Date), running: false, restricted: true }]);
  expect(JSON.stringify(closed)).not.toContain("Bo's plan");
  await call(router.workflows.delete, { id: created.id }, { context: owner });
  expect(await call(router.workflows.list, undefined, { context: bo })).toEqual([]);
});

test("custom workflow › it takes no private agent, its owner's included: Private is what fits", async () => {
  const { owner, agent, listed } = await setup();
  await owner.db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agent.id));
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await setAccess(owner, "workflow", created.id, "private");
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  for (const grants of [[], [{ subject: { userId: "bo" }, level: "view" }]] as Grant[][])
    expect(await listed(owner, created.id, grants)).toMatchObject({
      refused: { items: [{ kind: "agent", id: agent.id }], fit: { access: "private", grants: [] } },
    });
  const [row] = await owner.db.select({ access: workflowsTable.access }).from(workflowsTable).where(eq(workflowsTable.id, created.id));
  expect(row!.access).toBe("private");
});

test("custom workflow › a run keeps it as a limit, even while its list names everyone: narrowed, the run closes to whom it leaves out", async () => {
  const { owner, bo, runnerId, listed } = await setup();
  await owner.db.update(runners).set({ ownerId: bo.ownerId }).where(eq(runners.id, runnerId));
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await listed(owner, created.id, [{ subject: { everyone: true }, level: "view" }]);
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: bo });
  const limits = await owner.db.select({ itemType: runLimits.itemType, itemId: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId));
  expect(limits).toEqual([{ itemType: "workflow", itemId: created.id }]);
  expect(await call(router.runs.get, { runId }, { context: bo })).toMatchObject({ run: { id: runId } });
  await listed(owner, created.id, []);
  await expect(call(router.runs.get, { runId }, { context: bo })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("custom workflow › its run keeps its owner's agent only to close the run to readers: made private since, the step doesn't run it", async () => {
  const { owner, agent, listed } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  await call(router.workflows.update, { id: created.id, name: "Ship", def: withStep(created.def, agent.id) }, { context: owner });
  await call(
    router.access.set,
    await checked(owner, { kind: "agent", id: agent.id, access: "custom", grants: [{ subject: { everyone: true }, level: "view" }] }),
    {
      context: owner,
    },
  );
  await listed(owner, created.id, [{ subject: { everyone: true }, level: "view" }]);
  // Both the workflow and the agent are limits of the run, as a Private workflow's run keeps them: the workflow isn't Private.
  const { runId } = await call(router.runs.start, { workflowId: created.id }, { context: owner });
  const limits = await owner.db.select({ itemType: runLimits.itemType }).from(runLimits).where(eq(runLimits.runId, runId));
  expect(limits.map((l) => l.itemType).sort()).toEqual(["agent", "workflow"]);
  await owner.engine.idle();
  await owner.db.update(agents).set({ access: "private" }).where(eq(agents.id, agent.id));
  const [run] = await owner.db.select().from(runs).where(eq(runs.id, runId));
  const [step] = await owner.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_step")));
  const def = (await call(router.workflows.get, { id: created.id }, { context: owner })).def;
  const node = nodesOf(def).find((n) => n.id === step!.nodeId)!;
  expect(await sessionHarness(owner.db, run!, node, step!)).toEqual({ problem: stored("agent.closed") });
  // Nor once the workflow is made Private too: a Custom one started it.
  await owner.db.update(workflowsTable).set({ access: "private" }).where(eq(workflowsTable.id, created.id));
  expect(run!.privateStart).toBe(false);
  expect(await sessionHarness(owner.db, run!, node, step!)).toEqual({ problem: stored("agent.closed") });
});

test("custom workflow › its page says who may change it: its owner and Can edit, never Can view; on Workspace every member", async () => {
  const { owner, bo, cleo, listed } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context: owner });
  const edits = async (context: typeof owner) => (await call(router.workflows.get, { id: created.id }, { context })).edits;
  expect(await edits(bo)).toBe(true);
  await listed(owner, created.id, [
    { subject: { userId: "bo" }, level: "view" },
    { subject: { userId: "cleo" }, level: "edit" },
  ]);
  expect([await edits(owner), await edits(bo), await edits(cleo)]).toEqual([true, false, true]);
});
