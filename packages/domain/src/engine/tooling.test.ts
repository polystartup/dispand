import { givePermissions } from "../agents/test-support.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { leftOut, runnerServers } from "./tooling.ts";
import { call } from "@orpc/server";
import { McpServerRef } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runs, tools, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import { serverName, toolingOf } from "./tooling.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  await context.db.insert(tools).values([
    {
      id: "tool_gh",
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: "GitHub",
      kind: "http",
      url: "https://example.com/mcp",
      transport: "streamable-http",
    },
    {
      id: "tool_fc",
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: "Firecrawl",
      kind: "http",
      url: "https://example.com/fc",
      transport: "streamable-http",
    },
    { id: "tool_fetch", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "Fetch", kind: "runner", runnerId, runnerTool: "fetch" },
  ]);
  const skill = async (name: string, requiredToolIds: string[] = []) =>
    (await call(router.skills.create, { name, description: `Does ${name}.`, instructions: "x", requiredToolIds }, { context })).packageId;
  const review = await skill("review", ["tool_fc"]);
  const base = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...base, skillPackageIds: [review], toolIds: ["tool_gh", "tool_fetch"] }, { context });
  const setAgent = (patch: { skillPackageIds?: string[]; toolIds?: string[] }) =>
    call(router.agents.update, { ...base, id: agent.id, skillPackageIds: [review], toolIds: ["tool_gh", "tool_fetch"], ...patch }, { context });
  return { context, runnerId, agent, review, skill, setAgent };
}

const summary = (t: Awaited<ReturnType<typeof toolingOf>>) => ({
  skills: t.skills.map((s) => s.name),
  runner: t.runnerTools.map((r) => `${r.name}:${r.tool}`),
  http: t.httpTools.map((h) => h.name).sort(),
});

test("a workflow run's session gets the agent's skills and tools as they are", async () => {
  const { context, runnerId, agent, review, skill, setAgent } = await setup();
  const run = { id: "run_none", ownerId: context.ownerId, workspaceId: context.workspaceId, snapshot: null };
  const tooling = await toolingOf(context.db, run, agent.id);
  expect(summary(tooling)).toEqual({ skills: ["review"], runner: ["Fetch:fetch"], http: ["Firecrawl", "GitHub"] });
  expect(tooling.skills).toEqual([{ packageId: review, name: "review" }]);
  expect(tooling.runnerTools[0]).toEqual({ id: "tool_fetch", name: "Fetch", tool: "fetch", runnerId, actions: [], unasked: [], denied: [] });
  const lint = await skill("lint");
  await setAgent({ skillPackageIds: [lint], toolIds: [] });
  expect(summary(await toolingOf(context.db, run, agent.id))).toEqual({ skills: ["lint"], runner: [], http: [] });
  expect(summary(await toolingOf(context.db, run, "agent_nobody"))).toEqual({ skills: [], runner: [], http: [] });
});

test("a Job's session gets its snapshot's skills and tools that the agent still has", async () => {
  const { context, agent, review, skill, setAgent } = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
  expect(summary(await toolingOf(context.db, run!, agent.id))).toEqual({ skills: ["review"], runner: ["Fetch:fetch"], http: ["Firecrawl", "GitHub"] });
  // Added to the agent after the Job was created: not the Job's.
  const lint = await skill("lint");
  await context.db.insert(tools).values({
    id: "tool_new",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "New",
    kind: "http",
    url: "https://example.com/new",
    transport: "streamable-http",
  });
  await setAgent({ skillPackageIds: [review, lint], toolIds: ["tool_gh", "tool_fetch", "tool_new"] });
  expect(summary(await toolingOf(context.db, run!, agent.id))).toEqual({ skills: ["review"], runner: ["Fetch:fetch"], http: ["Firecrawl", "GitHub"] });
  // Taken back from the agent: gone from its running Job at once (the skill's required tool with it).
  await setAgent({ skillPackageIds: [lint], toolIds: ["tool_gh"] });
  expect(summary(await toolingOf(context.db, run!, agent.id))).toEqual({ skills: [], runner: [], http: ["GitHub"] });
});

test("a member's run gets the workspace's tools whoever installed them, and never another workspace's", async () => {
  const { context, agent } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.update(tools).set({ ownerId: "user_other" }).where(eq(tools.id, "tool_gh"));
  const members = await toolingOf(context.db, { id: "run_none", workspaceId: context.workspaceId, snapshot: null }, agent.id);
  expect(summary(members).http).toEqual(["Firecrawl", "GitHub"]);
  // A tool of another workspace is none of this workspace's.
  await secondWorkspace(context);
  await context.db.insert(tools).values({
    id: "tool_elsewhere",
    ownerId: context.ownerId,
    workspaceId: "ws_b",
    name: "Elsewhere",
    kind: "http",
    url: "https://example.com/elsewhere",
    transport: "streamable-http",
  });
  const own = await toolingOf(context.db, { id: "run_none", workspaceId: context.workspaceId, snapshot: null }, agent.id);
  expect(summary(own).http).toEqual(["Firecrawl", "GitHub"]);
  expect(summary(await toolingOf(context.db, { id: "run_none", workspaceId: "ws_b", snapshot: null }, agent.id)).http).toEqual([]);
});

test("server names are unambiguous and never reserved", () => {
  const taken = new Set<string>();
  const names = ["job", "Dispand", "My  Tool!", "__", "GitHub", "GitHub", "a_b", "é", "x".repeat(80), "job_", "_job__x_"].map((n) => serverName(n, taken));
  expect(names).toEqual(["job_2", "dispand_2", "my_tool", "tool", "github", "github_2", "a_b", "tool_2", "x".repeat(64), "job_3", "job_x"]);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(McpServerRef.safeParse({ name, type: "runner", tool: "fetch" }).success, name).toBe(true);
});

test("a tool is never named like the Job's tools server", () => {
  const taken = new Set<string>();
  expect(["Job Tools", "job_tools", "job-tools"].map((n) => serverName(n, taken))).toEqual(["job_tools_2", "job_tools_3", "job-tools"]);
});

test("runner bindings survive alias collisions, removals and renames, but not retargeting", () => {
  const first = { id: "tool_a", name: "Mail!", runnerId: "runner_1", tool: "mail_a", actions: [], unasked: ["draft_email"], denied: [] };
  const second = { ...first, id: "tool_b", name: "Mail?", tool: "mail_b" };
  const before = runnerServers({ runnerTools: [first, second] }, "runner_1");
  const after = runnerServers({ runnerTools: [{ ...second, name: "New name" }] }, "runner_1");
  expect(after[0]!.server).toBe(before[1]!.server);
  expect(after[0]!.server).not.toBe(before[0]!.server);
  expect(runnerServers({ runnerTools: [{ ...second, tool: "replacement" }] }, "runner_1")[0]!.server).not.toBe(before[1]!.server);
});

test("workspace-disabled names are absent from effective grants as well as action schemas", async () => {
  const { context, agent } = await setup();
  await context.db
    .update(tools)
    .set({ actions: [{ name: "read", description: "", inputSchema: {}, readOnly: true }] })
    .where(eq(tools.id, "tool_fetch"));
  await call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_fetch", action: "read", permission: "run" }, { context });
  await call(router.tools.setActionEnabled, { toolId: "tool_fetch", action: "read", enabled: false }, { context });
  const current = await toolingOf(context.db, { id: "run_none", workspaceId: context.workspaceId, snapshot: null }, agent.id);
  expect(current.runnerTools[0]).toMatchObject({ actions: [], unasked: [], denied: ["read"] });
});

test.each(["tool_gh", "tool_fc", "tool_fetch"])("run memory applies only to current actions of %s and never adds tools", async (toolId) => {
  const s = await setup();
  const actions = ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} }));
  await s.context.db.update(tools).set({ actions }).where(eq(tools.id, toolId));
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, toolId));
  const subject = { kind: "tool" as const, agentId: s.agent.id, toolId, action: "read", target: toolPermissionTarget(tool!) };
  const remembered = { allow: [subject, { ...subject, toolId: "tool_not_chosen" }], deny: [{ ...subject, action: "send" }] };
  const run = { id: "run_none", ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, snapshot: null, remembered };
  const current = await toolingOf(s.context.db, run, s.agent.id);
  const given = [...current.httpTools, ...current.runnerTools];
  expect(given.find((t) => t.id === toolId)).toMatchObject({ actions: [actions[0]], unasked: ["read"] });
  expect(given.some((t) => t.id === "tool_not_chosen")).toBe(false);
  const another = await toolingOf(s.context.db, { id: "run_none", workspaceId: s.context.workspaceId, snapshot: null }, s.agent.id);
  expect([...another.httpTools, ...another.runnerTools].find((t) => t.id === toolId)).toMatchObject({ actions, unasked: [] });
  // Changing the target revision invalidates both kinds of remembered decision.
  await s.context.db.update(tools).set({ permissionRevision: 1 }).where(eq(tools.id, toolId));
  const changed = await toolingOf(s.context.db, run, s.agent.id);
  expect([...changed.httpTools, ...changed.runnerTools].find((t) => t.id === toolId)).toMatchObject({ actions, unasked: [] });
});

test("current agent Off and workspace disable take precedence over run allows", async () => {
  const s = await setup();
  const action = { name: "read", description: "Read", inputSchema: {} };
  await s.context.db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, "tool_fetch"));
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, "tool_fetch"));
  const run = {
    id: "run_none",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    snapshot: null,
    remembered: {
      allow: [{ kind: "tool" as const, agentId: s.agent.id, toolId: tool!.id, action: action.name, target: toolPermissionTarget(tool!) }],
      deny: [],
    },
  };
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: tool!.id, action: action.name, permission: "off" }, { context: s.context });
  expect((await toolingOf(s.context.db, run, s.agent.id)).runnerTools[0]).toMatchObject({ actions: [], unasked: [], denied: ["read"] });
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: tool!.id, action: action.name, permission: "ask" }, { context: s.context });
  await call(router.tools.setActionEnabled, { toolId: tool!.id, action: action.name, enabled: false }, { context: s.context });
  expect((await toolingOf(s.context.db, run, s.agent.id)).runnerTools[0]).toMatchObject({ actions: [], unasked: [], denied: ["read"] });
});

test("workflow run memory remains scoped to its agent and run denial beats a permanent Run", async () => {
  const s = await setup();
  const actions = ["read", "send"].map((name) => ({ name, description: name, inputSchema: {} }));
  await s.context.db.update(tools).set({ actions }).where(eq(tools.id, "tool_fetch"));
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, "tool_fetch"));
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: tool!.id, action: "send", permission: "run" }, { context: s.context });
  const other = await call(
    router.agents.create,
    { name: "Other", harnessId: s.agent.harnessId, systemPrompt: "", toolIds: [tool!.id] },
    { context: s.context },
  );
  await call(router.agents.setToolPermission, { agentId: other.id, toolId: tool!.id, action: "send", permission: "run" }, { context: s.context });
  const subject = { kind: "tool" as const, agentId: s.agent.id, toolId: tool!.id, action: "read", target: toolPermissionTarget(tool!) };
  const run = {
    id: "run_none",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    snapshot: null,
    remembered: { allow: [subject], deny: [{ ...subject, action: "send" }] },
  };
  expect((await toolingOf(s.context.db, run, s.agent.id)).runnerTools[0]).toMatchObject({ actions: [actions[0]], unasked: ["read"], denied: ["send"] });
  expect((await toolingOf(s.context.db, run, other.id)).runnerTools[0]).toMatchObject({ actions, unasked: ["send"], denied: [] });
});

test("a CLI session leaves out the skills past 50 and the runner tools past 20, in the order given; a skill whose name a runner refuses doesn't count", async () => {
  const named = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${String(i + 1).padStart(2, "0")}` }));
  const names = (out: ReturnType<typeof leftOut>) => [out.skills.names, out.runnerTools.names];
  expect(names(leftOut(named("s", 50), named("t", 20)))).toEqual([[], []]);
  expect(leftOut(named("s", 52), named("t", 21))).toEqual({ skills: { max: 50, names: ["s51", "s52"] }, runnerTools: { max: 20, names: ["t21"] } });
  expect(names(leftOut([{ name: "not a skill name" }, ...named("s", 50)], []))).toEqual([[], []]);
});

test("steered › a steered Job's tools ask before every action, whatever was saved or remembered, and offer no always", async () => {
  const { context, agent } = await setup();
  const actions = [{ name: "read", description: "", inputSchema: {} }];
  await context.db.update(tools).set({ actions }).where(eq(tools.id, "tool_gh"));
  await givePermissions(context.db, agent.id, "tool_gh", { unasked: ["read"] });
  const run = { id: "run_none", workspaceId: context.workspaceId, snapshot: null, remembered: { allow: [], deny: [] } };
  const gh = (t: Awaited<ReturnType<typeof toolingOf>>) => t.httpTools.find((h) => h.id === "tool_gh")!;
  expect(gh(await toolingOf(context.db, run, agent.id))).toMatchObject({ unasked: ["read"], chosen: true });
  expect(gh(await toolingOf(context.db, { ...run, steeredAt: new Date() }, agent.id))).toMatchObject({ unasked: [], chosen: false });
  const steered = await toolingOf(context.db, { ...run, steeredAt: new Date() }, agent.id);
  expect(steered.runnerTools.every((t) => t.unasked.length === 0 && !t.runUnasked?.length)).toBe(true);
});
