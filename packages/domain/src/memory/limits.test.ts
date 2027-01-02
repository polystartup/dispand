import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, runLimits, runs, triggers, workflows } from "../db/schema.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { refuseProposedWrite } from "./tools.ts";

const entry = (path: string) => ({ path, name: path, description: `About ${path}`, type: "fact", body: "Payroll" });
const LIMITED = expect.stringContaining("This Job used a restricted item, so it writes to no memory others read");

test("a run that used a restricted item writes no memory others read: only that item's own, when it is the only one", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", selfLearning: ["agent", "workspace"] }, { context });
  const job = await jobIdentity(context, agent.id);
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  // Its agent, the owner's own, is a limit of the Job.
  await context.db.update(agents).set({ access: "private", ownerId: context.ownerId }).where(eq(agents.id, job.agentId));
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "agent", itemId: job.agentId });

  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
  expect(await refuseProposedWrite(context, job, { scope: "workspace", ...entry("shared.md") })).toEqual(LIMITED);
  expect(await tool("memory_add", { scope: "agent", ...entry("own.md") })).toMatchObject({ ok: true });

  // A trigger open to everyone on its restricted agent holds that agent: its own memory still, not the workspace's.
  const [trigger] = await context.db.select({ id: triggers.id }).from(triggers).where(eq(triggers.agentId, job.agentId));
  await context.db.delete(runLimits).where(eq(runLimits.runId, job.runId));
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "trigger", itemId: trigger!.id });
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
  expect(await tool("memory_add", { scope: "agent", ...entry("by-trigger.md") })).toMatchObject({ ok: true });
  await context.db.delete(runLimits).where(eq(runLimits.runId, job.runId));
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "agent", itemId: job.agentId });

  // A second restricted item: not even its agent's own memory.
  await context.db.update(triggers).set({ access: "private", ownerId: context.ownerId }).where(eq(triggers.id, trigger!.id));
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "trigger", itemId: trigger!.id });
  expect(await tool("memory_add", { scope: "agent", ...entry("again.md") })).toEqual({ ok: false, error: LIMITED });

  // A later run of a conversation holds what its first run used.
  await context.db.delete(runLimits).where(eq(runLimits.runId, job.runId));
  const first = await jobIdentity(context, agent.id);
  await context.db.update(runs).set({ conversationId: first.runId, sharedAt: new Date() }).where(eq(runs.id, job.runId));
  await context.db.update(runs).set({ conversationId: first.runId, sharedAt: new Date() }).where(eq(runs.id, first.runId));
  // Its private agent it keeps as it starts; the trigger it read.
  await context.db.insert(runLimits).values({ runId: first.runId, itemType: "trigger", itemId: trigger!.id });
  expect(await tool("memory_add", { scope: "agent", ...entry("later.md") })).toEqual({ ok: false, error: LIMITED });

  // Open to everyone again (deleting the trigger would leave the run to its own person), the Job writes as any other.
  await context.db.delete(runLimits).where(eq(runLimits.itemType, "trigger"));
  await context.db.update(agents).set({ access: "workspace" }).where(eq(agents.id, job.agentId));
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toMatchObject({ ok: true });
});

test("a run that read a page not everyone may open writes no memory others read, nor its agent's own; deleted, the page still holds it", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", selfLearning: ["agent", "workspace"] }, { context });
  const job = await jobIdentity(context, agent.id);
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  // A page of widgets is its owner's alone until they open it.
  const page = await call(router.pages.create, { title: "Payroll" }, { context });
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "page", itemId: page.id });
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
  expect(await tool("memory_add", { scope: "agent", ...entry("own.md") })).toEqual({ ok: false, error: LIMITED });
  await call(router.pages.delete, { id: page.id }, { context });
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
});

test("a run that read a Private workflow writes no memory others read; deleted, the workflow still holds it", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", selfLearning: ["agent", "workspace"] }, { context });
  const job = await jobIdentity(context, agent.id);
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  const [workflow] = await context.db
    .insert(workflows)
    .values({ id: "wf_payroll", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "Payroll", currentVersion: 1, access: "private" })
    .returning();
  await context.db.insert(runLimits).values({ runId: job.runId, itemType: "workflow", itemId: workflow!.id });
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
  await context.db.delete(workflows).where(eq(workflows.id, workflow!.id));
  expect(await tool("memory_add", { scope: "workspace", ...entry("shared.md") })).toEqual({ ok: false, error: LIMITED });
});
