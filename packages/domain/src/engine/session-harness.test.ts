import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, harnesses, organizationMembers, runLimits, runners, runs, user, workflows, workspaceMembers, workspaces } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, jobIdentity, jobStepOf, ownerContext } from "../runners/test-support.ts";
import { runnerForRun, sessionHarness } from "./session-harness.ts";
import { STATE_UNREADABLE } from "./errors.ts";
import type { AgentSnapshot } from "../db/jsonb.ts";
import type { WorkflowNode } from "../workflows/model.ts";

/** A Job of the owner's agent, as a second member of the workspace would have started it. */
async function setup() {
  const context = await ownerContext();
  const { db, organizationId, workspaceId } = context;
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Help." }, { context });
  const { runId } = await jobIdentity(context, agent.id);
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.insert(organizationMembers).values({ organizationId, userId: "user_bo", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId, userId: "user_bo", role: "member" });
  await db.update(runs).set({ ownerId: "user_bo" }).where(eq(runs.id, runId));
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error(`no run ${runId}`);
  const step = await jobStepOf(db, runId);
  return { context, runnerId, harnessId: harness.id, run, step, node: { id: step.nodeId, agentId: agent.id } as WorkflowNode };
}

test("a member's Job runs on the workspace's harness and runner, whoever made them", async () => {
  const { context, runnerId, harnessId, run, step, node } = await setup();
  const resolved = await sessionHarness(context.db, run, node, step);
  expect("h" in resolved && resolved.h.id).toBe(harnessId);
  expect("h" in resolved && resolved.runnerRow?.id).toBe(runnerId);
  const [placed] = await context.db
    .select({ placed: runnerForRun(context.db, runnerId) })
    .from(runs)
    .where(eq(runs.id, run.id));
  expect(placed?.placed).toBe(true);
});

test("a workflow's agent step runs the agent as it is now, while everyone may open it: made private since, it is refused saying why", async () => {
  const { context, run, step, node } = await setup();
  const workflowRun = { ...run, source: "workflow" as const, agentId: null, snapshot: null };
  expect(await sessionHarness(context.db, workflowRun, node, step)).toHaveProperty("h");
  await context.db.update(agents).set({ access: "private" }).where(eq(agents.id, node.agentId!));
  expect(await sessionHarness(context.db, workflowRun, node, step)).toEqual({ problem: stored("agent.closed") });
  // Even in its owner's own workflow chat, which is no conversation of theirs alone: the workflow's runs are the workspace's.
  const ownChat = { ...workflowRun, ownerId: context.ownerId, conversationId: run.id, sharedAt: null };
  expect(await sessionHarness(context.db, ownChat, node, step)).toEqual({ problem: stored("agent.closed") });
  // A workflow run of its owner runs their own agent only as its start kept it (a Private workflow's, `limitWorkflowRun`):
  // one started while the agent was open runs it no more.
  await context.db.update(agents).set({ ownerId: context.ownerId }).where(eq(agents.id, node.agentId!));
  const theirRun = { ...workflowRun, workflowId: "wf_theirs", ownerId: context.ownerId };
  expect(await sessionHarness(context.db, theirRun, node, step)).toEqual({ problem: stored("agent.closed") });
  await context.db
    .insert(workflows)
    .values({ id: "wf_theirs", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "Theirs", access: "private", currentVersion: 1 });
  await context.db.insert(runLimits).values({ runId: run.id, itemType: "agent", itemId: node.agentId! });
  // Private now, but not when it started: no workflow limit, so its step doesn't run the agent.
  expect(await sessionHarness(context.db, theirRun, node, step)).toEqual({ problem: stored("agent.closed") });
  await context.db.insert(runLimits).values({ runId: run.id, itemType: "workflow", itemId: "wf_theirs" });
  expect(await sessionHarness(context.db, theirRun, node, step)).toHaveProperty("h");
});

test("a harness or runner of another workspace never runs a Job, even its starter's own", async () => {
  const { context, runnerId, harnessId, run, step, node } = await setup();
  const { db, organizationId } = context;
  const own = { ...run, ownerId: context.ownerId };
  // Inconsistent on purpose: a database whose keys don't carry the workspace lets the harness, then the
  // runner, leave the agent behind, and only sessionHarness's workspace checks refuse them then.
  await db.insert(workspaces).values({ id: "ws-b", organizationId });
  await db.update(harnesses).set({ workspaceId: "ws-b" }).where(eq(harnesses.id, harnessId));
  expect(await sessionHarness(db, own, node, step)).toEqual({ problem: expect.anything() });
  await db.update(harnesses).set({ workspaceId: run.workspaceId }).where(eq(harnesses.id, harnessId));
  await db.update(runners).set({ workspaceId: "ws-b" }).where(eq(runners.id, runnerId));
  expect(await sessionHarness(db, own, node, step)).toEqual({ problem: expect.anything() });
  const [placed] = await db
    .select({ placed: runnerForRun(db, runnerId) })
    .from(runs)
    .where(eq(runs.id, run.id));
  expect(placed?.placed).toBe(false);
});

test("a Job whose snapshot doesn't parse fails rather than run on a guess", async () => {
  const { context, run, step, node } = await setup();
  const snapshot = { ...run.snapshot!, skills: "all" } as unknown as AgentSnapshot;
  expect(await sessionHarness(context.db, { ...run, snapshot }, node, step)).toEqual({ problem: STATE_UNREADABLE });
});
