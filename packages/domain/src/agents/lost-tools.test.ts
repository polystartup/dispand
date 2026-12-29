import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, plugins, type ProposalItem, skillPackages, tools, workspaceSettings } from "../db/schema.ts";
import { snapshotToolPermissions } from "../platform/proposals.ts";
import { removePlugin } from "../plugins/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { callOf, owner, parse, where } from "../test-support-source.ts";
import { CATALOG, defaultUnasked } from "../tools/catalog.ts";
import { pollableActions } from "../tools/pollable.ts";
import { refreshActions } from "../tools/store.ts";
import { type FakeAction, startFakeMcp } from "../tools/test-server.ts";
import { savedPermissions } from "./tool-ask.ts";
import { givePermissions, permissionsNow, permissionsOf } from "./test-support.ts";

// A Run ends with what it was given for: the agent's hold on the tool, the action in its server's list, the tool's address.
// The first two tests list every place that can take one of these, so that a new one says how its Runs end.

const SRC = join(import.meta.dirname, "..");
const LINKS = ["agentTools", "agentSkills", "skillPackageTools", "skillPackages"];
/** A tool's columns that say which server it is, and the one that holds its listing. */
const ADDRESS = ["url", "urlSealed", "transport", "runnerId", "runnerTool", "actions"];

/** Each function that deletes what gives an agent a tool, and why no Run outlives it. */
const TAKES: Record<string, [tables: string, why: string]> = {
  "agents/procedures.ts#attach": ["agentSkills", "the agent's save, whose `saveChosenTools` comes after it"],
  "agents/tool-ask.ts#saveChosenTools": ["agentTools", "`endLostRuns` for the agent"],
  "plugins/update-procedures.ts#keptTemplateTools": ["agentTools", "`endRunsLostOf` the agents that lose it, in that same transaction"],
  "plugins/uninstall-procedures.ts#removeElements": ["agentSkills agentTools skillPackageTools skillPackages", "`endRunsLostIn` the workspace, once all went"],
  "skills/procedures.ts#remove": ["agentSkills skillPackages", "`endRunsLostIn` the workspace, for the private agents that lose it"],
  "skills/procedures.ts#setRequiredTools": ["skillPackageTools", "the package's save, whose `endRunsLostWith` comes after it"],
  "tools/procedures.ts#deleteTool": ["agentTools", "the tool goes, and every decision about it by cascade"],
};
/** Each function that writes a tool's address or its listing without asking again (`askAgain`), and why its Runs are right. */
const KEEPS: Record<string, string> = {
  "secrets-reseal.ts#WORKSPACE_COLUMNS[2].rewrite": "the same address, sealed another way",
  "tools/oauth-store.ts#oauthStore": "its sign-in's sealed state alone (`sealState`)",
  "tools/oauth-store.ts#personStore": "the entered client's server alone, in that sealed state",
  "tools/oauth.ts#takeFlow": "its sign-in's sealed state alone (`sealState`)",
  "tools/reseal.ts#sealOne": "the same address, its secret sealed, and that secret taken out of its listing",
  "tools/store.ts#storeListing": "`endUnlistedRuns` in that same transaction",
};

/** The columns an update sets, with the text of what it spreads; `?` for a value that isn't written there. */
function columns(update: ts.Node): string[] {
  const chained = callOf(update)!.parent;
  const set = ts.isPropertyAccessExpression(chained) && chained.name.text === "set" ? callOf(chained.name)?.arguments?.[0] : undefined;
  if (!set || !ts.isObjectLiteralExpression(set)) return ["?"];
  return set.properties.map((p) => (ts.isSpreadAssignment(p) ? p.expression.getText() : p.name.getText()));
}

/** Calls `visit` with each `delete(table)` and `update(table)` on the tables of the schema a file imports. */
function writes(visit: (key: string, verb: string, table: string, node: ts.Node) => void) {
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.(test|eval)\.ts$|test-support|^db\//.test(file)) continue;
    const text = readFileSync(join(SRC, file), "utf8");
    if (!text.includes("db/schema.ts")) continue;
    const tables = new Map<string, string>();
    const walk = (node: ts.Node) => {
      if (ts.isImportSpecifier(node)) tables.set(node.name.text, (node.propertyName ?? node.name).text);
      if (ts.isIdentifier(node) && ["update", "delete"].includes(node.text) && ts.isPropertyAccessExpression(node.parent)) {
        const table = tables.get(callOf(node)?.arguments?.[0]?.getText() ?? "");
        if (table) visit(`${file}#${owner(node)?.path ?? `? (${where(node)})`}`, node.text, table, node);
      }
      ts.forEachChild(node, walk);
    };
    walk(parse(join(SRC, file), text));
  }
}

test("every function that takes a tool from an agent says how its Runs end", () => {
  const found = new Map<string, Set<string>>();
  writes((key, verb, table) => {
    if (verb === "delete" && LINKS.includes(table)) found.set(key, (found.get(key) ?? new Set()).add(table));
  });
  expect(Object.fromEntries([...found].map(([key, of]) => [key, [...of].sort().join(" ")]))).toEqual(
    Object.fromEntries(Object.entries(TAKES).map(([key, [of]]) => [key, of])),
  );
});

test("every function that gives a tool another address ends its Runs", () => {
  const without: string[] = [];
  const asks: string[] = [];
  writes((key, verb, table, node) => {
    if (verb !== "update" || table !== "tools") return;
    if (!columns(node).some((c) => c === "?" || c.split(/\W+/).some((word) => ADDRESS.includes(word)))) return;
    (/\b(askAgain|repointed)\(/.test(owner(node)!.node.getText()) ? asks : without).push(key);
  });
  expect(without.sort()).toEqual(Object.keys(KEEPS).sort());
  expect(asks.sort()).toEqual([
    "runners/move-tools.ts#moveRunnerTools",
    "tools/procedures.ts#update",
    "tools/procedures.ts#updateRunnerTool",
    "tools/store.ts#retarget",
  ]);
});

/** An agent that has Notes with the skill "notes" alone, its action `note` on Run and `erase` Off. */
async function setup() {
  const context = await ownerContext();
  const actions: FakeAction[] = ["note", "erase"].map((name) => ({ name, inputSchema: { type: "object" }, call: () => ({ content: [] }) }));
  const server = await startFakeMcp(actions);
  onTestFinished(() => server.close().catch(() => {}));
  const tool = await call(router.tools.create, { name: "Notes", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const skill = (name: string) => ({ name, description: "Takes notes.", instructions: "Write it down.", requiredToolIds: [tool.id] });
  const { packageId } = await call(router.skills.create, skill("notes"), { context });
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context },
  );
  const fields = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...fields, skillPackageIds: [packageId] }, { context });
  await givePermissions(context.db, agent.id, tool.id, { unasked: ["note"], denied: ["erase"], chosen: false });
  const save = (has: { skillPackageIds?: string[]; toolIds?: string[]; toolPermissions?: { toolId: string; unasked: string[] }[] }) =>
    call(router.agents.update, { id: agent.id, ...fields, ...has }, { context });
  const now = () => permissionsNow(context, agent.id, tool.id);
  const saved = () => permissionsOf(context.db, agent.id, tool.id);
  return { context, actions, tool, skill, packageId, agent, save, now, saved };
}

const KEPT = { unasked: ["note"], denied: ["erase"] };
const ENDED = { unasked: [], denied: ["erase"] };

test("a plugin uninstalled with the skill that brought a tool ends its Run, and the tool brought back asks", async () => {
  const s = await setup();
  const { db, ownerId, workspaceId } = s.context;
  await db
    .insert(plugins)
    .values({ id: "plugin_1", ownerId, workspaceId, name: "Forge", description: "", components: { skills: [], mcpServers: [], agents: [] } });
  await db.update(skillPackages).set({ pluginId: "plugin_1" }).where(eq(skillPackages.id, s.packageId));
  expect(await s.now()).toEqual(KEPT);
  await removePlugin(s.context, "plugin_1", { remove: [s.packageId] });
  expect(await s.saved()).toEqual(ENDED);
  const { packageId } = await call(router.skills.create, s.skill("again"), { context: s.context });
  await s.save({ skillPackageIds: [packageId] });
  expect(await s.now()).toEqual(ENDED);
});

test("an action its server stops listing loses its Run, in open sessions too, with its Audit row; one turned off for everyone doesn't", async () => {
  const s = await setup();
  const narrow = vi.spyOn(s.context.engine, "narrowWorkspaceSessions");
  const ended = () => s.context.db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.resourceId, s.agent.id)).orderBy(audit.at);
  const before = (await ended()).length;
  const refresh = () => call(router.tools.refresh, { id: s.tool.id }, { context: s.context });
  const [note] = s.actions.splice(0, 1);
  await s.context.db
    .update(tools)
    .set({ disabled: ["note"] })
    .where(eq(tools.id, s.tool.id));
  await refresh();
  expect(await s.saved()).toEqual(KEPT);
  expect((await ended()).slice(before)).toEqual([]);
  await s.context.db.update(tools).set({ disabled: [] }).where(eq(tools.id, s.tool.id));
  narrow.mockClear();
  await refresh();
  expect(await s.saved()).toEqual(ENDED);
  expect(narrow).toHaveBeenCalledWith(s.context.workspaceId, s.context.db);
  expect((await ended()).slice(before)).toEqual([{ actor: { type: "scheduler" }, details: { toolId: s.tool.id, reason: "unlisted" } }]);
  // A list frozen before that, approved now, gives no Run for it either.
  await s.save({ toolIds: [s.tool.id], toolPermissions: [{ toolId: s.tool.id, unasked: ["note"] }] });
  s.actions.push(note!);
  await refresh();
  expect(await s.now()).toEqual(ENDED);
});

test("an action its server drops and lists again while a proposal waits asks: the proposal, approved, is refused", async () => {
  const s = await setup();
  const { db, workspaceId } = s.context;
  await s.save({ skillPackageIds: [s.packageId], toolIds: [s.tool.id] });
  const input = { id: s.agent.id, name: "Clerk", harnessId: s.agent.harnessId, systemPrompt: "", skillPackageIds: [s.packageId], toolIds: [s.tool.id] };
  const freeze = async () => (await snapshotToolPermissions(db, workspaceId, [], { tool: "agents_update", input })) as ProposalItem;
  // As `callPlatformTool` makes an approved item: its frozen list, and the tools it was frozen for.
  const apply = async (item: ProposalItem) => {
    const permissions = item.toolPermissions as { toolId: string; unasked: string[]; target: string }[];
    const context = { ...s.context, approvedToolTargets: permissions.map(({ toolId, target }) => ({ toolId, target })) };
    return call(router.agents.update, { ...input, toolPermissions: permissions }, { context });
  };
  const refresh = () => call(router.tools.refresh, { id: s.tool.id }, { context: s.context });
  // A listing that drops nothing changes nothing of a frozen list.
  const same = await freeze();
  expect(same.toolPermissions).toMatchObject([{ toolId: s.tool.id, unasked: ["note"] }]);
  await refresh();
  await apply(same);
  expect(await s.now()).toEqual(KEPT);
  // Dropped and listed again while it waits: the action asks, and the list frozen before can't make it run.
  const waiting = await freeze();
  const [note] = s.actions.splice(0, 1);
  await refresh();
  s.actions.unshift(note!);
  await refresh();
  expect(await s.saved()).toEqual(ENDED);
  await expect(apply(waiting)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.now()).toEqual(ENDED);
});

test("a listing that fails ends nothing", async () => {
  const s = await setup();
  await s.context.db.update(tools).set({ url: "http://127.0.0.1:1/mcp" }).where(eq(tools.id, s.tool.id));
  expect((await call(router.tools.refresh, { id: s.tool.id }, { context: s.context })).actionsError).toBeTruthy();
  expect(await s.saved()).toEqual(KEPT);
});

test("a listing asked at an address the tool has left changes nothing", async () => {
  const s = await setup();
  const [old] = await s.context.db.select().from(tools).where(eq(tools.id, s.tool.id));
  const elsewhere = await startFakeMcp([...s.actions]);
  onTestFinished(() => elsewhere.close());
  await call(router.tools.update, { id: s.tool.id, url: elsewhere.url }, { context: s.context });
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "note", permission: "run" }, { context: s.context });
  s.actions.length = 0;
  const now = await refreshActions(s.context.db, s.context.secrets, s.context.tools, old!);
  expect(now.actions.map((a) => a.name)).toEqual(["note", "erase"]);
  expect(await s.now()).toEqual(KEPT);
});

test("a listing that answers once another action was turned off still ends what its server dropped", async () => {
  const s = await setup();
  const { db, secrets, tools: connector } = s.context;
  const [asked] = await db.select().from(tools).where(eq(tools.id, s.tool.id));
  await call(router.tools.setActionEnabled, { toolId: s.tool.id, action: "erase", enabled: false }, { context: s.context });
  s.actions.splice(0, 1);
  await refreshActions(db, secrets, connector, asked!);
  expect(await s.saved()).toEqual(ENDED);
});

test("a Run given for the server a tool was pointed at doesn't hold for its row as read before", async () => {
  const s = await setup();
  const { db, workspaceId } = s.context;
  const before = await db.select().from(tools).where(eq(tools.id, s.tool.id));
  const elsewhere = await startFakeMcp([...s.actions]);
  onTestFinished(() => elsewhere.close());
  await call(router.tools.update, { id: s.tool.id, url: elsewhere.url }, { context: s.context });
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "note", permission: "run" }, { context: s.context });
  expect(await s.now()).toEqual(KEPT);
  expect((await savedPermissions(db, { workspaceId, agentId: s.agent.id, toolRows: before })).get(s.tool.id)).toMatchObject(ENDED);
});

test("a listing asked before the last one stored changes nothing, though it answers after", async () => {
  const s = await setup();
  const { db, secrets, tools: connector } = s.context;
  const [row] = await db.select().from(tools).where(eq(tools.id, s.tool.id));
  let answer = () => {};
  const slow = refreshActions(db, secrets, { ...connector, listActions: () => new Promise((resolve) => (answer = () => resolve([]))) }, row!);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await call(router.tools.refresh, { id: s.tool.id }, { context: s.context });
  answer();
  expect((await slow).actions.map((a) => a.name)).toEqual(["note", "erase"]);
  expect(await s.now()).toEqual(KEPT);
});

test("a tool chosen in the save that drops the skill bringing it keeps its Runs", async () => {
  const s = await setup();
  await s.save({ toolIds: [s.tool.id] });
  expect(await s.now()).toEqual(KEPT);
});

test("a tool pointed elsewhere asks, and still does once pointed back", async () => {
  const s = await setup();
  const elsewhere = await startFakeMcp(s.actions);
  onTestFinished(() => elsewhere.close());
  for (const url of [elsewhere.url, s.tool.url!]) {
    await call(router.tools.update, { id: s.tool.id, url }, { context: s.context });
    expect(await s.saved()).toEqual(ENDED);
  }
});

test("two skills that bring a tool drop it at the same time: no Run outlives the second", async () => {
  const s = await setup();
  const { packageId: other } = await call(router.skills.create, s.skill("filing"), { context: s.context });
  await s.save({ skillPackageIds: [s.packageId, other] });
  const drop = (name: string, packageId: string) => call(router.skills.update, { ...s.skill(name), packageId, requiredToolIds: [] }, { context: s.context });
  await Promise.all([drop("notes", s.packageId), drop("filing", other)]);
  expect(await s.saved()).toEqual(ENDED);
});

test("an action someone set to Ask keeps asking when its tool is taken away and added again, though its server calls it read-only", async () => {
  const s = await setup();
  const readOnly = (name: string) => ({ name, description: "", inputSchema: { type: "object" }, readOnly: true as const });
  await s.context.db
    .update(tools)
    .set({ actions: ["note", "erase", "list"].map(readOnly) })
    .where(eq(tools.id, s.tool.id));
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "note", permission: "ask" }, { context: s.context });
  await s.save({});
  await s.save({ toolIds: [s.tool.id] });
  // Nobody had decided on `list`: it starts with the default.
  expect(await s.now()).toEqual({ unasked: ["list"], denied: ["erase"] });
});

test("a Run that ended with its tool asks when the tool is added again, though it is a default", async () => {
  const s = await setup();
  const note = { name: "note", description: "", inputSchema: { type: "object" }, readOnly: true as const };
  await s.context.db
    .update(tools)
    .set({ actions: [note] })
    .where(eq(tools.id, s.tool.id));
  await s.save({});
  await s.save({ toolIds: [s.tool.id] });
  expect(await s.now()).toEqual(ENDED);
});

test("a proposal that gives the agent a tool one of its skills brings keeps what was decided, and adds the defaults nobody decided on", async () => {
  const s = await setup();
  const { db, workspaceId } = s.context;
  const readOnly = (name: string) => ({ name, description: "", inputSchema: { type: "object" }, readOnly: true as const });
  await db
    .update(tools)
    .set({ actions: ["note", "erase", "list", "count"].map(readOnly) })
    .where(eq(tools.id, s.tool.id));
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "count", permission: "ask" }, { context: s.context });
  const propose = (toolPermissions?: { toolId: string; unasked: string[] }[]) =>
    snapshotToolPermissions(db, workspaceId, [], {
      tool: "agents_update",
      input: { id: s.agent.id, skillPackageIds: [s.packageId], toolIds: [s.tool.id], ...(toolPermissions ? { toolPermissions } : {}) },
    });
  expect(await propose()).toMatchObject({ toolPermissions: [{ toolId: s.tool.id, unasked: ["note", "list"] }] });
  // One that names an action which is Off is refused as it is made.
  expect(await propose([{ toolId: s.tool.id, unasked: ["erase"] }])).toMatch(/disabled/);
  // Under strict permissions, its Run was reviewed with the skill's files, which the frozen list isn't tied to.
  await db.insert(workspaceSettings).values({ workspaceId, strictPermissions: true });
  await call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.tool.id, action: "note", permission: "run" }, { context: s.context });
  expect(await s.now()).toEqual(KEPT);
  expect(await propose()).toMatchObject({ toolPermissions: [{ toolId: s.tool.id, unasked: ["list"] }] });
});

test("a proposal whose earlier item takes a tool away gives it back asking", async () => {
  const s = await setup();
  await s.save({ toolIds: [s.tool.id] });
  const { db, workspaceId } = s.context;
  const item = (toolIds: string[]) => ({ tool: "agents_update", input: { id: s.agent.id, toolIds } });
  const back = (prior: ReturnType<typeof item>[]) => snapshotToolPermissions(db, workspaceId, prior, item([s.tool.id]));
  expect(await back([])).toMatchObject({ toolPermissions: [{ unasked: ["note"] }] });
  expect(await back([item([])])).toMatchObject({ toolPermissions: [{ unasked: [] }] });
});

test("a runner's tool from the catalog starts with the entry's actions it lists, once it listed some", () => {
  const entry = CATALOG.find((e) => e.kind === "runner" && (e.unasked?.length ?? 0) > 1)!;
  const [first] = entry.unasked!;
  const tool = { catalogId: entry.id, actions: [] };
  expect(defaultUnasked(tool)).toEqual(entry.unasked);
  expect(defaultUnasked({ ...tool, actions: [{ name: first! }], refreshedAt: new Date() })).toEqual([first]);
});

test("a list that names an action which is Off leaves it Off on a tool the agent gains, and is refused on one it has", async () => {
  const s = await setup();
  await s.save({});
  const chosen = { toolIds: [s.tool.id], toolPermissions: [{ toolId: s.tool.id, unasked: ["note", "erase"] }] };
  await s.save(chosen);
  expect(await s.now()).toEqual(KEPT);
  await expect(s.save(chosen)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "agent.actionDenied" } });
});

test("a poll doesn't read through a tool the agent has only with a skill, even an action it has a Run for", async () => {
  const s = await setup();
  await s.context.db
    .update(tools)
    .set({ pollable: ["note"] })
    .where(eq(tools.id, s.tool.id));
  const note = async () => (await pollableActions(s.context.db, s.context.workspaceId, s.tool.id))!.find((a) => a.name === "note");
  expect(await s.now()).toEqual(KEPT);
  expect(await note()).toMatchObject({ pollable: false, askedBy: ["Clerk"] });
  // Chosen for the agent, the same Run lets it.
  await s.save({ skillPackageIds: [s.packageId], toolIds: [s.tool.id] });
  expect(await note()).toMatchObject({ pollable: true, askedBy: [] });
});

test("only a Run is tied to what was reviewed", async () => {
  const s = await setup();
  await expect(s.context.db.execute(sql`update agent_tool_decisions set strict_target = 'x' where decision = 'off'`)).rejects.toThrow();
});
