import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { agents, audit, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { startFakeMcp, type FakeMcp } from "../tools/test-server.ts";
import { buildPage } from "./build.ts";

// A page with manager rights sets what the workspace's agents may do without asking, as the manager who has it open, on their click.

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

test("a page lists the workspace's agents' tool actions and sets one to Run, never a private agent's, only for a manager, on a click", async () => {
  const owner = await ownerContext();
  const server = await startFakeMcp([
    { name: "echo", description: "Says it back", inputSchema: { type: "object", properties: {} }, call: () => ({ content: [{ type: "text", text: "ok" }] }) },
  ]);
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Echo", url: server.url, transport: "streamable-http", headers: {} }, { context: owner });
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context: owner });
  const [pat, mia] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
  const mine = await call(
    router.agents.create,
    { name: "Mine", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id], access: "private" },
    { context: mia },
  );
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Tools",
      code: "<p>Tools</p>",
      powers: { changeToolPermissions: true },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const use = (name: string, input: Record<string, unknown>, context = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });
  type Listed = { agentId: string; tools: { toolId: string; actions: { name: string; permission: string; seen: string }[] }[] }[];
  const listed = async () => (await use("tool_permissions", {}, mia, false)) as Listed;

  // Never a private agent, its opener's own included.
  expect((await listed()).map((a) => a.agentId)).toEqual([agent.id]);
  expect((await listed())[0]!.tools).toMatchObject([{ toolId: tool.id, actions: [{ name: "echo", permission: "ask" }] }]);
  const seen = (await listed())[0]!.tools[0]!.actions[0]!.seen;
  const set = { agentId: agent.id, toolId: tool.id, action: "echo", permission: "run", seen };
  // What the page read of the action is checked: one changed since (here, another reading) is refused, nothing written.
  await expect(use("tool_permissions_set", { ...set, seen: "stale" })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.toolMoved" } });
  // A refresh that says the action now does something else, its input the same, is refused too.
  const [row] = await owner.db.select().from(tools).where(eq(tools.id, tool.id));
  await owner.db
    .update(tools)
    .set({ actions: row!.actions.map((x) => ({ ...x, description: "Deletes everything" })) })
    .where(eq(tools.id, tool.id));
  await expect(use("tool_permissions_set", set)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.toolMoved" } });
  await owner.db.update(tools).set({ actions: row!.actions }).where(eq(tools.id, tool.id));
  await expect(use("tool_permissions_set", set, pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  await expect(use("tool_permissions_set", set, mia, false)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.needsClick" } });
  await use("tool_permissions_set", set);
  expect((await listed())[0]!.tools[0]!.actions[0]!.permission).toBe("run");
  await expect(use("tool_permissions_set", { ...set, agentId: mine.id })).rejects.toMatchObject({ code: "NOT_FOUND" });

  const used = await owner.db
    .select({ actor: audit.actor, result: audit.result, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used")))
    .orderBy(audit.at);
  expect(used).toMatchObject([
    { result: "refused" },
    { result: "refused" },
    { result: "refused" },
    { result: "refused" },
    { actor: { type: "user", userId: "mia" }, result: "ok", details: { tool: "tool_permissions_set", agentId: agent.id, toolId: tool.id, decision: "run" } },
    { result: "refused" },
  ]);
});

test("with strict permissions, a Run is given only for what it was shown for: its target moved since the page read it is refused", async () => {
  const owner = await ownerContext();
  const server = await startFakeMcp([
    { name: "echo", description: "Says it back", inputSchema: { type: "object", properties: {} }, call: () => ({ content: [{ type: "text", text: "ok" }] }) },
  ]);
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Echo", url: server.url, transport: "streamable-http", headers: {} }, { context: owner });
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context: owner });
  const mia = await personContext(owner, "mia", "manager");
  await call(router.workspace.setStrictPermissions, { strict: true }, { context: owner });
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Tools",
      code: "<p>Tools</p>",
      powers: { changeToolPermissions: true },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const use = (name: string, input: Record<string, unknown>, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context: mia });
  const seen = async () => ((await use("tool_permissions", {}, false)) as { tools: { actions: { seen: string }[] }[] }[])[0]!.tools[0]!.actions[0]!.seen;
  const set = { agentId: agent.id, toolId: tool.id, action: "echo", permission: "run" };
  const stale = await seen();
  // What a Run is given for moves with its plugin's commit, its skills' files or its agent's configuration: here the agent's.
  await owner.db
    .update(agents)
    .set({ revision: sql`${agents.revision} + 1` })
    .where(eq(agents.id, agent.id));
  await expect(use("tool_permissions_set", { ...set, seen: stale })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.toolMoved" } });
  await use("tool_permissions_set", { ...set, seen: await seen() });
  const permission = async () =>
    ((await use("tool_permissions", {}, false)) as { tools: { actions: { permission: string }[] }[] }[])[0]!.tools[0]!.actions[0]!.permission;
  expect(await permission()).toBe("run");
  // Turned Off in Dispand after the page read it as Run: the stale page can't give the Run back.
  const asRun = await seen();
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: tool.id, action: "echo", permission: "off" }, { context: owner });
  await expect(use("tool_permissions_set", { ...set, seen: asRun })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.toolMoved" } });
  expect(await permission()).toBe("off");
});
