import { call } from "@orpc/server";
import { eq, getTableColumns, getTableName, isTable } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test } from "vitest";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { agents, plugins, tools } from "../db/schema.ts";
import type { LimitRule } from "../agents/limits.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, testDb } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { printOf } from "./agent-print.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

// A chat says that its agent was updated since its person's last message: whoever updated it, whatever of it changed.

const ROW = "which row it is, whose, since when, and where it came from";
const NAME = "a name or a description: cosmetic";
const MOVED = "where it runs: a line of its own says it (`movedOf`)";
const WORK = "when and how much it works";
const LISTED = "when its actions were listed: what was listed is in";
const CALLER = "who may call a webhook's URL: never told to a Job";
const SIGN_IN = "the state of a sign-in, refreshed on its own: who signed it in is in (`signed_in_at`)";

/** What of those tables the hash leaves out, with why. A new column fails until it is in one or the other. */
const LEFT_OUT: Partial<Record<keyof typeof schema, Record<string, string>>> = {
  agents: {
    ownerId: ROW,
    access: "who may open it, not what it is told",
    name: NAME,
    description: NAME,
    pluginId: ROW,
    pluginComponent: ROW,
    builtIn: ROW,
    createdAt: ROW,
  },
  harnesses: {
    ...{ workspaceId: ROW, ownerId: ROW, name: NAME, type: ROW, runnerId: MOVED, kind: MOVED, baseUrl: MOVED, addressChangedAt: MOVED, createdAt: ROW },
    ...{ apiKeySealed: "the workspace's account with the model's provider", maxWorking: WORK, access: "who may have work run on it, not what it runs" },
  },
  tools: {
    ...{ workspaceId: ROW, ownerId: ROW, name: NAME, kind: ROW, catalogId: ROW, pluginComponent: ROW, upstream: ROW, overridden: ROW, createdAt: ROW },
    ...{ refreshedAt: LISTED, pollable: WORK, openCalls: WORK, actionsLeftOut: "actions too large to be called: those that can be are in" },
    ...{ oauthSealed: SIGN_IN, oauthStatus: SIGN_IN, oauthStateHash: SIGN_IN, oauthGrant: SIGN_IN, signedInBy: SIGN_IN, connectedBy: SIGN_IN },
    signInMode: "whose account it signs in with: fixed as the tool is made",
    access: "who may use its account, not what it is",
  },
  triggers: {
    ...{
      ownerId: ROW,
      changedBy: ROW,
      access: "who may open it, not what its agent is told",
      privateOpenedBy: WORK,
      privateOpenedFor: WORK,
      workspaceKey: WORK,
      takes: "whether `config` keeps a Take next list: generated from it, which is in",
      kind: ROW,
      enabled: "its instructions are the chat's, on or off",
      name: NAME,
      concurrency: WORK,
      rateCap: WORK,
      nextFireAt: WORK,
      heldAt: WORK,
      heldBy: ROW,
      heldByAgent: WORK,
    },
    ...{ lastCheckedAt: WORK, pollCursor: WORK, pluginId: ROW, pluginComponent: ROW, upstream: ROW, overridden: ROW, createdAt: ROW, updatedAt: ROW },
    ...{ webhookSecretHash: CALLER, webhookUrlAt: CALLER, webhookSignature: CALLER, webhookSigningSecretSealed: CALLER, webhookFiltered: CALLER },
    doneWhen: "a check the server runs on what a Job left once it ends, never told to the Job",
  },
  skillPackages: {
    workspaceId: ROW,
    access: "who may open it, not what it tells the agent",
    ownerId: ROW,
    name: NAME,
    pluginId: ROW,
    builtIn: ROW,
    createdAt: ROW,
    updatedAt: ROW,
  },
  plugins: {
    ...{
      workspaceId: ROW,
      ownerId: ROW,
      name: NAME,
      description: NAME,
      source: ROW,
      marketplaceId: ROW,
      entryName: ROW,
      url: ROW,
      nativeRoot: ROW,
      layout: ROW,
    },
    ...{
      components: "what it offers: what was made of it is in",
      notImported: ROW,
      definitions: ROW,
      created: ROW,
      nativeSha: ROW,
      contentDigest: ROW,
      autoUpdateBy: ROW,
      version: ROW,
      availableSha: ROW,
      checkedAt: ROW,
      nativeScanDigest: ROW,
    },
    ...{ nativeWanted: ROW, nativeDeclined: ROW, installedAt: ROW, updatedAt: ROW },
  },
  workspaceSettings: { checkpoint: WORK, budgetTimeZone: WORK, releaseNotesBy: WORK },
  agentTools: {},
  agentToolDecisions: {},
  agentSkills: {},
  agentNativePlugins: {},
  agentTables: { templateName: "the template's name for a table it gave: where it came from, not what the agent may do" },
  agentConsults: {},
  agentEscalations: {},
  skillPackageTools: {},
};
/** The other tables with a row for an agent: what it did, keeps or may spend, and whose sign-ins it may use. */
const NOT_OF_IT = ["cases", "memories", "pageVersions", "publishedBranches", "questions", "runs", "spendingLimits", "toolSignInAgents"];

test("everything an agent is made of is in the hash, or says why not", async () => {
  const text = printOf(await testDb(), "agent_1").toSQL().sql;
  const others: string[] = [];
  for (const [name, table] of Object.entries<unknown>(schema)) {
    if (!isTable(table)) continue;
    const left = LEFT_OUT[name as keyof typeof schema];
    const out = Object.entries(getTableColumns(table)).filter(([, column]) => !text.includes(`"${getTableName(table)}"."${column.name}"`));
    if (left) expect(out.map(([key]) => key).sort(), name).toEqual(Object.keys(left).sort());
    else if (getTableConfig(table as PgTable).foreignKeys.some((key) => key.reference().foreignTable === agents)) others.push(name);
  }
  expect(others.sort()).toEqual(NOT_OF_IT);
});

async function quill() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const engine = new Engine(owner.db, new FakeAdapter(), undefined, undefined, undefined, owner.secrets);
  onTestFinished(() => engine.stop());
  const ben = { ...owner, engine };
  const carol = { ...(await personContext(owner, "carol", "member")), engine };
  const cli = { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" } as const;
  const harness = await call(router.harnesses.create, cli, { context: ben });
  const listed: { name: string; inputSchema?: Record<string, unknown> }[] = [
    { name: "post", inputSchema: { type: "object", properties: { to: { type: "string" } } } },
    { name: "read" },
  ];
  const server = await startFakeMcp(listed);
  onTestFinished(() => server.close());
  const tool = await call(router.tools.create, { name: "Blog", url: server.url, transport: "streamable-http", headers: {} }, { context: ben });
  const skill = { name: "house-style", description: "How we write.", instructions: "Be brief.", requiredToolIds: [] as string[] };
  const { packageId } = await call(router.skills.create, skill, { context: ben });
  const rule = { cli: "claude-code", rule: "Bash(git push)" } as const;
  const fields = { name: "Quill", harnessId: harness.id, systemPrompt: "Write.", skillPackageIds: [packageId], toolIds: [tool.id] };
  const agent = await call(router.agents.create, fields, { context: ben });
  await ben.db
    .update(agents)
    .set({ cliRules: [{ ...rule, decision: "deny" }] })
    .where(eq(agents.id, agent.id));
  const { triggerId } = await call(router.agents.chat, { agentId: agent.id }, { context: ben });
  type As = typeof ben | typeof carol;
  // `seen`: from a page that said the update it read just before, if any.
  const write = async (runId: string, seen = false, context: As = carol) => {
    const updateSeen = seen ? ((await call(router.runs.agentUpdated, { runId }, { context })) ?? undefined) : undefined;
    return call(router.runs.sendChat, { runId, text: "Hello.", updateSeen }, { context });
  };
  const start = async (context: As = carol) => (await call(router.jobs.start, { triggerId }, { context })).runId;
  const updated = async (runId: string, context: As = carol) => (await call(router.runs.agentUpdated, { runId }, { context })) !== null;
  const save = (changes: Partial<typeof fields> & { model?: string | null; description?: string; dataTables?: string[] }, context: As = ben) =>
    call(router.agents.update, { ...fields, id: agent.id, ...changes }, { context });
  const ask = (permission: "run" | "ask" | "off", context: As = ben) =>
    call(router.agents.setToolPermission, { agentId: agent.id, toolId: tool.id, action: "post", permission }, { context });
  const saySkill = (changes: Partial<typeof skill>, context: As = ben) => call(router.skills.update, { ...skill, packageId, ...changes }, { context });
  const setHarness = (permissionMode: "default" | "plan", context: As = ben, more: { model?: string; name?: string } = {}) =>
    call(router.harnesses.update, { ...cli, id: harness.id, permissionMode, ...more }, { context });
  return {
    ben,
    carol,
    engine,
    harness,
    listed,
    server,
    tool,
    skill,
    packageId,
    rule,
    agent,
    triggerId,
    write,
    start,
    updated,
    save,
    ask,
    saySkill,
    setHarness,
  };
}

test("what an agent is made of is said once changed, and no more once put back; its names are not", { timeout: 120_000 }, async () => {
  const q = await quill();
  const open = await q.start();
  await q.write(open);
  const other = await startFakeMcp(q.listed);
  onTestFinished(() => other.close());
  const second = await call(router.tools.create, { name: "Mail", url: other.url, transport: "streamable-http", headers: {} }, { context: q.ben });
  const more = await call(router.skills.create, { ...q.skill, name: "filing" }, { context: q.ben });
  const tool = (changes: object) => call(router.tools.update, { id: q.tool.id, ...changes }, { context: q.ben });
  const enable = (enabled: boolean) => call(router.tools.setActionEnabled, { toolId: q.tool.id, action: "read", enabled }, { context: q.ben });
  const strict = (on: boolean) => call(router.workspace.setStrictPermissions, { strict: on }, { context: q.ben });
  const native = (pluginIds: string[]) => call(router.agents.setNativePlugins, { agentId: q.agent.id, pluginIds }, { context: q.ben });
  const chat = (instructions: string) => call(router.triggers.update, { id: q.triggerId, instructions }, { context: q.ben });
  const relist = () => call(router.tools.refresh, { id: q.tool.id }, { context: q.ben });
  const limit = async (neverWhen: LimitRule[]) => {
    const [listing] = await call(router.agents.toolAsk, { id: q.agent.id }, { context: q.ben });
    const { schema } = listing!.actions.find((a) => a.name === "post")!.limits!;
    return call(router.agents.setToolLimits, { agentId: q.agent.id, toolId: q.tool.id, action: "post", schema, runWhen: [], neverWhen }, { context: q.ben });
  };
  const failRelist = async () => {
    await other.close();
    await relist();
    const [row] = await q.ben.db.select({ error: tools.actionsError }).from(tools).where(eq(tools.id, q.tool.id));
    expect(row!.error).not.toBeNull();
  };
  const set = (values: Partial<typeof tools.$inferInsert>) => q.ben.db.update(tools).set(values).where(eq(tools.id, q.tool.id));
  const components = { skills: [], mcpServers: [], agents: [] };
  await q.ben.db.insert(plugins).values({ id: "guard", workspaceId: q.ben.workspaceId, name: "guard", description: "", nativeDigest: "a", components });
  const changes: [string, () => Promise<unknown>, (() => Promise<unknown>) | "kept"][] = [
    ["its instructions", () => q.save({ systemPrompt: "Write, and tell Ben." }), () => q.save({})],
    ["its chat's instructions", () => chat("Greet."), () => chat("")],
    ["its model", () => q.save({ model: "opus" }), () => q.save({ model: null })],
    ["its harness's model", () => q.setHarness("default", q.ben, { model: "opus" }), () => q.setHarness("default")],
    ["its harness's permission mode", () => q.setHarness("plan"), () => q.setHarness("default")],
    ["a skill given", () => q.save({ skillPackageIds: [q.packageId, more.packageId] }), () => q.save({})],
    ["what a skill says", () => q.saySkill({ instructions: "Be long." }), () => q.saySkill({})],
    ["a tool a skill brings", () => q.saySkill({ requiredToolIds: [second.id] }), () => q.saySkill({})],
    ["a tool taken away", () => q.save({ toolIds: [] }), () => q.save({})],
    ["an action it may run unasked", () => q.ask("run"), () => q.ask("ask")],
    ["a limit on an action", () => limit([{ argument: "to", operator: "endsWith", value: "@acme.test" }]), () => limit([])],
    ["an action turned off for it", () => q.ask("off"), () => q.ask("ask")],
    ["an action turned off for all", () => enable(false), () => enable(true)],
    ["the tables it may use", () => q.save({ dataTables: [] }), () => q.save({ dataTables: "all" as never })],
    ["strict permissions", () => strict(true), () => strict(false)],
    ["a native plugin", () => native(["guard"]), () => native([])],
    // What its server lists, found by a refresh.
    ["an action its server added", async () => (q.listed.push({ name: "drop" }), relist()), async () => (q.listed.pop(), relist())],
    ["a command rule removed", () => call(router.agents.removeCliRule, { id: q.agent.id, ...q.rule }, { context: q.ben }), "kept"],
    ["the key a tool signs in with", () => tool({ headers: { authorization: "Bearer one" } }), "kept"],
    ["where a tool sends its calls", () => tool({ url: other.url }), "kept"],
    ["someone's sign-in to a tool", () => set({ signedInAt: new Date() }), "kept"],
  ];
  for (const [what, change, back] of changes) {
    await change();
    expect(await q.updated(open), what).toBe(true);
    if (back === "kept") await q.write(open, true);
    else await back();
    expect(await q.updated(open), `${what}, after`).toBe(false);
  }
  const silent: [string, () => Promise<unknown>][] = [
    ["the same settings saved again", () => q.save({})],
    ["its name", () => q.save({ name: "Feather" })],
    ["its description", () => q.save({ description: "Writes." })],
    ["its tool's name", () => tool({ name: "Journal" })],
    ["its harness's name", () => q.setHarness("default", q.ben, { name: "Other" })],
    ["a listing that found nothing new", relist],
    ["a listing that failed", failRelist],
    ["a token refreshed", () => set({ oauthSealed: "another", oauthStatus: "reauthorize" })],
    ["a skill it doesn't have", () => q.saySkill({ packageId: more.packageId, name: "filing", instructions: "File it." } as never)],
  ];
  for (const [what, change] of silent) {
    await change();
    expect(await q.updated(open), what).toBe(false);
  }
  // With strict permissions, any save of the agent ends what it ran unasked, as does an action of its tool turned off and on.
  await strict(true);
  await q.write(open, true);
  for (const enabled of [false, true]) await enable(enabled);
  expect(await q.updated(open)).toBe(true);
  await q.write(open, true);
  await q.save({ name: "Quill again" });
  expect(await q.updated(open)).toBe(true);
});

test("it is said in each conversation until its person writes there from a page that says it, whoever made the change", async () => {
  const q = await quill();
  const [open, other, unwritten, his] = [await q.start(), await q.start(), await q.start(), await q.start(q.ben)];
  for (const runId of [open, other]) await q.write(runId);
  await q.write(his, false, q.ben);
  await q.save({ systemPrompt: "Write, and tell Ben." });
  // Ben's own change is said to him too; a conversation with no message of hers has nothing to compare with.
  expect(await Promise.all([q.updated(open), q.updated(other), q.updated(unwritten), q.updated(his, q.ben)])).toEqual([true, true, false, true]);
  // A message from a page that hadn't said it yet goes, and the line shows after it.
  await q.write(open);
  expect(await q.updated(open)).toBe(true);
  await q.write(open, true);
  expect(await Promise.all([q.updated(open), q.updated(other)])).toEqual([false, true]);
  // Updated again since a page said it: that message is for what it said, and the line shows after it.
  const updateSeen = (await call(router.runs.agentUpdated, { runId: other }, { context: q.carol }))!;
  await q.ask("run");
  await call(router.runs.sendChat, { runId: other, text: "Hello.", updateSeen }, { context: q.carol });
  expect(await q.updated(other)).toBe(true);
  await expect(q.updated(other, q.ben)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("first messages sent from two tabs at once: an update between them shows", async () => {
  const q = await quill();
  const open = await q.start();
  // The second tab finds the agent updated, and is done before the first tab's message goes.
  const replyChat: Engine["replyChat"] = async (...args) => {
    await q.save({ systemPrompt: "Write, and tell Ben." });
    await q.write(open);
    return q.engine.replyChat(...args);
  };
  const engine = new Proxy(q.engine, { get: (of, key) => (key === "replyChat" ? replyChat : Reflect.get(of, key)) });
  await q.write(open, false, { ...q.carol, engine });
  expect(await q.updated(open)).toBe(true);
});

test("a workflow's chat says it of the agent it is with", async () => {
  const q = await quill();
  const workflow = await call(router.workflows.create, { name: "Draft" }, { context: q.ben });
  const field = { type: "chat", id: "chat", key: "brief", label: "Brief", agentId: q.agent.id, prompt: "Gather." };
  await call(
    router.workflows.update,
    { id: workflow.id, name: "Draft", def: { trigger: { type: "manual", field }, steps: [], edges: [] } as never },
    { context: q.ben },
  );
  const { runId } = await call(router.runs.start, { workflowId: workflow.id }, { context: q.carol });
  await q.write(runId);
  expect(await q.updated(runId)).toBe(false);
  await q.ask("run");
  expect(await q.updated(runId)).toBe(true);
});

test("a tool a skill brings, pointed elsewhere and back, says so: what it ran unasked asks", async () => {
  const q = await quill();
  await q.saySkill({ requiredToolIds: [q.tool.id] });
  await q.save({ toolIds: [] });
  await q.ask("run");
  const open = await q.start();
  await q.write(open);
  for (const url of ["http://127.0.0.1:1/mcp", q.server.url]) await call(router.tools.update, { id: q.tool.id, url }, { context: q.ben });
  expect(await q.updated(open)).toBe(true);
});

// A message against an edit at the same time: whatever the order, the line shows after it. Only a PostgreSQL server runs the two at
// once (`DISPAND_TEST_DATABASE_URL`).
const pooled = !!process.env.DISPAND_TEST_DATABASE_URL;

/** `db` whose next transaction has written all it writes, and waits to commit: `written` once it has, `commit` lets it. */
function held(db: Db) {
  let wrote!: () => void;
  let commit!: () => void;
  const written = new Promise<void>((resolve) => (wrote = resolve));
  const gate = new Promise<void>((resolve) => (commit = resolve));
  const transaction: Db["transaction"] = (work, config) =>
    db.transaction(async (tx) => {
      const result = await work(tx);
      wrote();
      await gate;
      return result;
    }, config);
  const slow = new Proxy(db, { get: (of, key) => (key === "transaction" ? transaction : Reflect.get(of, key)) });
  return { db: slow, written, commit };
}

for (const kind of ["permission", "skill", "harness"] as const) {
  const edits = (q: Awaited<ReturnType<typeof quill>>) => {
    let n = 0;
    return (context = q.ben) =>
      ({
        permission: () => q.ask(++n % 2 ? "run" : "ask", context),
        skill: () => q.saySkill({ instructions: `${++n}` }, context),
        harness: () => q.setHarness(++n % 2 ? "plan" : "default", context),
      })[kind]();
  };

  test.skipIf(!pooled)(`${kind}: an edit still being saved as the message goes shows after it`, async () => {
    const q = await quill();
    const open = await q.start();
    await q.write(open);
    const save = edits(q);
    await save();
    const slow = held(q.ben.db);
    const edit = save({ ...q.ben, db: slow.db });
    await slow.written;
    await q.write(open, true);
    slow.commit();
    await edit;
    expect(await q.updated(open)).toBe(true);
  });

  test(`${kind}: an edit saved once the message is on its way shows after it`, async () => {
    const q = await quill();
    const open = await q.start();
    await q.write(open);
    const save = edits(q);
    await save();
    const replyChat: Engine["replyChat"] = async (...args) => {
      await save();
      return q.engine.replyChat(...args);
    };
    const engine = new Proxy(q.engine, { get: (of, key) => (key === "replyChat" ? replyChat : Reflect.get(of, key)) });
    await q.write(open, true, { ...q.carol, engine });
    expect(await q.updated(open)).toBe(true);
  });

  test.skipIf(!pooled)(`${kind}: at once with a message from a page that hadn't said it, in any order, it shows after it`, async () => {
    const q = await quill();
    const [open, edit] = [await q.start(), edits(q)];
    await q.write(open);
    let silent = 0;
    for (let round = 0; round < 25; round++) {
      const sent = new Promise((resolve) => setTimeout(resolve, round % 12)).then(() => q.write(open));
      await Promise.all([edit(), sent]);
      if (!(await q.updated(open))) silent++;
      await q.write(open, true);
      expect(await q.updated(open)).toBe(false);
    }
    expect(silent).toBe(0);
  });
}
