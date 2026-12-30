import { givePermissions } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, agentTools, audit, runners, tools, triggers, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, failingAudit, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import { isPollable, pollProblem } from "./pollable.ts";

const schema = { type: "object" };

/** A mail tool with a read-only search and a send, and an agent with it whose asking is set by `unasked`. */
async function setup(unasked?: string[]) {
  const context = await ownerContext();
  await context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
    actions: [
      { name: "search", description: "Searches.", inputSchema: schema, readOnly: true },
      { name: "send", description: "Sends.", inputSchema: schema },
    ],
  });
  if (unasked) {
    const { runnerId } = await runnerWithClis(context);
    const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
    await givePermissions(context.db, agent.id, "tool_mail", { unasked });
  }
  return context;
}

test("by default a poll reads what the server marks read-only, and nothing else", async () => {
  const context = await setup();
  expect(await call(router.tools.pollable, { id: "tool_mail" }, { context })).toEqual([
    { name: "search", readOnly: true, allowed: true, askedBy: [], pollable: true },
    { name: "send", readOnly: false, allowed: false, askedBy: [], pollable: false },
  ]);
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(true);
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "send")).toBe(false);
});

test("the owner's choice replaces the default, names only the tool's actions, and survives a new listing", async () => {
  const context = await setup();
  await call(router.tools.setPollable, { id: "tool_mail", action: "send", allowed: true }, { context });
  await call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: false }, { context });
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(false);
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "send")).toBe(true);
  await expect(call(router.tools.setPollable, { id: "tool_mail", action: "delete", allowed: true }, { context })).rejects.toThrow(
    "The tool has no action delete",
  );
  await expect(call(router.tools.setPollable, { id: "tool_other", action: "send", allowed: true }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** The Audit's rows of tools changed: the tool, who, what. */
const updated = async (context: Awaited<ReturnType<typeof setup>>) =>
  (await context.db.select().from(audit).where(eq(audit.action, "tool.updated")).orderBy(asc(audit.at), asc(audit.id))).map((r) => [
    r.resourceId,
    r.ownerId,
    r.details,
  ]);

test("a change of what polls may read leaves a row with the action's name in the change's transaction, and a repeat none", async () => {
  const context = await setup();
  const stored = async () => (await context.db.select().from(tools).where(eq(tools.id, "tool_mail")))[0]!.pollable;
  expect(await stored()).toBeNull();
  // `search` is polled by default: saying so freezes the defaults into a list, which is a change of what is stored.
  await call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: true }, { context });
  expect(await stored()).toEqual(["search"]);
  // `send` is not polled: once there is a list, saying so changes nothing, and so does a repeat.
  await call(router.tools.setPollable, { id: "tool_mail", action: "send", allowed: false }, { context });
  await call(router.tools.setPollable, { id: "tool_mail", action: "send", allowed: true }, { context });
  await call(router.tools.setPollable, { id: "tool_mail", action: "send", allowed: true }, { context });
  expect(await updated(context)).toEqual([
    ["tool_mail", context.ownerId, { polls: "changed", action: "search", status: "on" }],
    ["tool_mail", context.ownerId, { polls: "changed", action: "send", status: "on" }],
  ]);

  // The row fails: the choice is not made.
  const failing = failingAudit(context.db, "tool.updated");
  try {
    await expect(call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: false }, { context })).rejects.toThrow(
      "tool.updated not written",
    );
  } finally {
    failing.mockRestore();
  }
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(true);
  expect(await stored()).toEqual(["search", "send"]);
  expect(await updated(context)).toHaveLength(2);
  await call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: false }, { context });
  expect((await updated(context)).at(-1)).toEqual(["tool_mail", context.ownerId, { polls: "changed", action: "search", status: "off" }]);
});

test("an action an agent must ask before using is never polled, whatever the owner allowed", async () => {
  // The agent runs `search` unasked, and asks before `send`.
  const context = await setup(["search"]);
  await call(router.tools.setPollable, { id: "tool_mail", action: "send", allowed: true }, { context });
  const actions = await call(router.tools.pollable, { id: "tool_mail" }, { context });
  expect(actions.find((a) => a.name === "send")).toMatchObject({ allowed: true, askedBy: ["Clerk"], pollable: false });
  expect(actions.find((a) => a.name === "search")).toMatchObject({ pollable: true });
});

test("an agent that gets the tool only through a skill asks before every action, so none of them is polled", async () => {
  const context = await setup();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const { packageId } = await call(
    router.skills.create,
    { name: "triage", description: "Triages mail.", instructions: "x", requiredToolIds: ["tool_mail"] },
    { context },
  );
  await call(router.agents.create, { name: "Triager", harnessId: harness.id, systemPrompt: "", skillPackageIds: [packageId] }, { context });
  expect((await call(router.tools.pollable, { id: "tool_mail" }, { context })).find((a) => a.name === "search")).toMatchObject({
    askedBy: ["Triager"],
    pollable: false,
  });
});

test("a workspace-disabled action cannot be polled and enabling it restores poll settings", async () => {
  const context = await setup();
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "search", enabled: false }, { context });
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(false);
  await call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: true }, { context });
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(false);
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "search", enabled: true }, { context });
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(true);
});

test("a poll reads a tool of the agent's workspace whoever added it, never another workspace's", async () => {
  const context = await setup(["search"]);
  const [agent] = await context.db.select({ id: agents.id }).from(agents);
  await context.db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await context.db.update(tools).set({ ownerId: "user_bo" }).where(eq(tools.id, "tool_mail"));
  expect(await pollProblem(context.db, agent!.id, "tool_mail", "search")).toBeNull();
  // Another member's agent that asks before searching holds polls back too.
  await context.db.insert(agents).values({
    id: "agent_bo",
    ownerId: "user_bo",
    workspaceId: context.workspaceId,
    name: "Bo's clerk",
    harnessId: (await context.db.select().from(agents))[0]!.harnessId,
    systemPrompt: "",
  });
  await context.db.insert(agentTools).values({ agentId: "agent_bo", toolId: "tool_mail" });
  expect(await isPollable(context.db, context.workspaceId, "tool_mail", "search")).toBe(false);
  await context.db.delete(agentTools).where(eq(agentTools.agentId, "agent_bo"));
  // Another workspace's tool is none of the agent's.
  await secondWorkspace(context);
  await context.db.insert(tools).values({
    id: "tool_elsewhere",
    ownerId: context.ownerId,
    workspaceId: "ws_b",
    name: "Mail",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "search", description: "Searches.", inputSchema: schema, readOnly: true }],
  });
  expect(await pollProblem(context.db, agent!.id, "tool_elsewhere", "search")).toMatchObject({ key: "tools.poll.gone" });
});

test("a poll reads a tool on a runner only on a Workspace one whose registrant may open the agent", async () => {
  const context = await setup(["search"]);
  const { db } = context;
  const [agent] = await db.select({ id: agents.id }).from(agents);
  const [runner] = await db.select({ id: runners.id }).from(runners);
  await db.update(tools).set({ kind: "runner", runnerId: runner!.id, url: null, transport: null }).where(eq(tools.id, "tool_mail"));
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toBeNull();
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runner!.id));
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toMatchObject({ key: "tools.poll.notServed" });
  await db.update(runners).set({ access: "workspace" }).where(eq(runners.id, runner!.id));
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, agent!.id));
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toBeNull();
  await db.update(runners).set({ ownerId: "user_bo" }).where(eq(runners.id, runner!.id));
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toMatchObject({ key: "tools.poll.notServed" });
  // Its trigger too: a private one is no registrant's but its owner's.
  await db.update(agents).set({ access: "workspace" }).where(eq(agents.id, agent!.id));
  await db.insert(triggers).values({
    id: "trg_poll",
    ownerId: context.ownerId,
    agentId: agent!.id,
    kind: "manual",
    name: "Watch",
    instructions: "Go.",
    config: { kind: "manual", placement: "button" },
    access: "private",
  } as never);
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toBeNull();
  expect(await pollProblem(db, agent!.id, "tool_mail", "search", { triggerId: "trg_poll" })).toMatchObject({ key: "tools.poll.notServed" });
  // A tool of another workspace is gone, whatever runner it is on.
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runner!.id));
  await secondWorkspace(context);
  await db.update(tools).set({ workspaceId: "ws_b" }).where(eq(tools.id, "tool_mail"));
  expect(await pollProblem(db, agent!.id, "tool_mail", "search")).toMatchObject({ key: "tools.poll.gone" });
});

test("every name kept off or pollable stays, past as many as a tool may list, should its action come back", async () => {
  const context = await setup();
  const old = Array.from({ length: 200 }, (_, i) => `old_${i}`);
  await context.db.update(tools).set({ disabled: old, pollable: old }).where(eq(tools.id, "tool_mail"));
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context });
  await call(router.tools.setPollable, { id: "tool_mail", action: "search", allowed: true }, { context });
  const [row] = await context.db.select().from(tools).where(eq(tools.id, "tool_mail"));
  expect(row!.disabled).toEqual([...old, "send"]);
  expect(row!.pollable).toEqual([...old, "search"]);
});
