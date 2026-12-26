import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import type { Tx } from "../db/client.ts";
import {
  agentConsults,
  agentEscalations,
  agentNativePlugins,
  agents,
  agentSkills,
  agentTables,
  agentToolDecisions,
  agentTools,
  audit,
  memories,
  memoryRevisions,
  plugins,
  questions,
  runs,
  spendingLimits,
  stepRuns,
  toolSignInAgents,
  tools,
  triggers,
} from "../db/schema.ts";
import { forced, waitingSessions } from "../db/test-support.ts";
import { lockConsults } from "../engine/consults.ts";
import { removeMemoryById } from "../memory/store.ts";
import { removePlugin } from "../plugins/test-support.ts";
import { router } from "../rpc/router.ts";
import { secondWorkspace, stemOf } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { storedSentence } from "../messages/index.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import { calling, privateMail, type PrivateMail } from "../triggers/test-support-private.ts";

// A private copy of an agent (`copyAgent`): its configuration as it is, and of what stands on it only what the copier may read.

type Context = PrivateMail["pat"];
const NOT_FOUND = { code: "NOT_FOUND" };
const copy = async (by: Context, id: string, name = "Clerk (private copy)") => (await call(router.agents.privateCopy, { id, name }, { context: by })).id;

/** The tables that hold an agent's configuration, one row or many. */
const PARTS = { agentSkills, agentTools, agentToolDecisions, agentTables, agentConsults, agentEscalations };
/** An agent's configuration as its rows hold it, but which agent it is. */
async function configurationOf(db: PrivateMail["db"], id: string) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id));
  const parts = await Promise.all(
    Object.entries(PARTS).map(async ([name, table]) => {
      const rows = await db.select().from(table).where(eq(table.agentId, id));
      return [name, rows.map((r) => JSON.stringify({ ...r, agentId: "" })).sort()] as const;
    }),
  );
  return { row: row!, parts: Object.fromEntries(parts) };
}
/** What is the copy's own, by column: anything else is the original's, a column added later included. */
const OWN = ["id", "ownerId", "access", "name", "pluginId", "pluginComponent", "upstream", "overridden", "createdAt"];
const shared = (row: object) => Object.fromEntries(Object.entries(row).filter(([column]) => !OWN.includes(column)));

test("private copy › refuses who can't read the original, and Stem, and makes nothing", async () => {
  const s = await privateMail();
  const { id } = await call(router.agents.create, { name: "Notes", harnessId: s.harnessId, systemPrompt: "", access: "private" }, { context: s.pat });
  const before = await s.db.$count(agents);
  for (const context of [s.sam, s.mia, s.owner]) await expect(copy(context, id)).rejects.toMatchObject(NOT_FOUND);
  await expect(copy(s.pat, "agent_none")).rejects.toMatchObject(NOT_FOUND);
  const { b } = await secondWorkspace(s.owner);
  await expect(copy(b as never, s.agent.id)).rejects.toMatchObject(NOT_FOUND);
  expect(await s.db.$count(agents)).toBe(before);
  const stem = await stemOf(s.pat, s.harnessId);
  await expect(copy(s.pat, stem.agentId)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "agent.guard.copy" } });
  expect(await s.db.$count(agents)).toBe(before + 1);
  // Its owner copies their own.
  expect((await configurationOf(s.db, await copy(s.pat, id))).row).toMatchObject({ ownerId: "pat", access: "private" });
});

test("private copy › its instructions, skills, tools, rights and permissions are the original's as they are, which stays as it was; it is its maker's, private, in no plugin", async () => {
  const s = await privateMail();
  const { db } = s;
  await db.update(tools).set({ actions: ["list", "send", "drop", "new"].map((name) => ({ name, inputSchema: {}, readOnly: true })) as never });
  const skill = { name: "notes", description: "Notes", instructions: "Note it.", requiredToolIds: [s.toolIds.shared] };
  const { packageId } = await call(router.skills.create, skill, { context: s.owner });
  const fields = {
    ...s.clerk,
    id: s.agent.id,
    systemPrompt: "Mind the mail.",
    description: "Mail.",
    model: "opus",
    toolIds: [s.toolIds.shared, s.toolIds.mail],
  };
  await call(
    router.agents.update,
    {
      ...{ ...fields, skillPackageIds: [packageId], dataTables: [s.table.id], selfLearning: ["agent"], preferAgents: true },
      ...{ consultMode: "whitelist", consults: [], escalateMode: "whitelist", escalations: [{ userId: "sam" }] },
    },
    { context: s.owner },
  );
  const other = await call(router.agents.create, { name: "Ledger", harnessId: s.harnessId, systemPrompt: "" }, { context: s.owner });
  await db.insert(agentConsults).values({ agentId: s.agent.id, consultedId: other.id });
  // Run, Ask with limits, Off, one nobody decided, though it reads only, and a Run given for an earlier version of the tool.
  await db.delete(agentToolDecisions).where(eq(agentToolDecisions.agentId, s.agent.id));
  const decision = (action: string, decision: "run" | "ask" | "off", strictTarget: string | null = null) => ({
    ...{ agentId: s.agent.id, toolId: s.toolIds.shared, action, decision, strictTarget },
  });
  const limits = { runWhen: [{ argument: "amount", operator: "atMost" as const, value: 10 }], neverWhen: [], schema: "earlier", strictTarget: null };
  await db.insert(agentToolDecisions).values([decision("list", "run", "earlier"), { ...decision("send", "ask"), limits }, decision("drop", "off")]);
  await db
    .update(agents)
    .set({ cliRules: [{ cli: "codex", rule: "ls", decision: "allow" }], upstream: { name: "Clerk" }, pluginComponent: "Clerk", overridden: ["name"] })
    .where(eq(agents.id, s.agent.id));
  const original = await configurationOf(db, s.agent.id);
  for (const [name, rows] of Object.entries(original.parts)) expect(rows.length, name).toBeGreaterThan(0);

  const id = await copy(s.pat, s.agent.id, "Mine");
  const made = await configurationOf(db, id);
  expect(shared(made.row)).toEqual(shared(original.row));
  expect(made.parts).toEqual(original.parts);
  expect(made.row).toMatchObject({ name: "Mine", ownerId: "pat", access: "private", pluginId: null, pluginComponent: null, upstream: null, overridden: [] });
  expect(await configurationOf(db, s.agent.id)).toEqual(original);
  const asks = (agentId: string) => call(router.agents.toolAsk, { id: agentId }, { context: s.pat });
  expect(await asks(id)).toEqual(await asks(s.agent.id));
  expect((await asks(id)).find((t) => t.toolId === s.toolIds.shared)!.actions.map((a) => [a.name, a.permission])).toContainEqual(["new", "ask"]);
  await expect(call(router.agents.get, { id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
});

test("private copy › under strict permissions, a Run that holds on the original holds on the copy, and one that asks again asks", async () => {
  const s = await privateMail(["shared"]);
  const permit = () =>
    call(router.agents.setToolPermission, { agentId: s.agent.id, toolId: s.toolIds.shared, action: "list", permission: "run" }, { context: s.owner });
  await s.db.execute(sql`insert into workspace_settings (workspace_id, strict_permissions) values (${s.owner.workspaceId}, true)
    on conflict (workspace_id) do update set strict_permissions = true`);
  await permit();
  const list = async (id: string) => (await call(router.agents.toolAsk, { id }, { context: s.pat }))[0]!.actions[0]!.permission;
  expect([await list(s.agent.id), await list(await copy(s.pat, s.agent.id))]).toEqual(["run", "run"]);
  // Another save of the original: what was allowed before asks again.
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, systemPrompt: "More.", toolIds: [s.toolIds.shared] }, { context: s.owner });
  expect([await list(s.agent.id), await list(await copy(s.pat, s.agent.id))]).toEqual(["ask", "ask"]);
});

/** Clerk with the native plugin Forge, which Mia granted it. */
async function withForge(s: PrivateMail) {
  const { workspaceId, ownerId } = s.owner;
  const components = { skills: [], mcpServers: [], agents: [] };
  await s.db.insert(plugins).values({ id: "plugin_1", ownerId, workspaceId, name: "Forge", description: "", sha: "a".repeat(40), components });
  await call(router.agents.setNativePlugins, { agentId: s.agent.id, pluginIds: ["plugin_1"] }, { context: s.mia });
  return async (id: string) => (await s.db.select().from(agentNativePlugins).where(eq(agentNativePlugins.agentId, id))).map((p) => p.pluginId);
}

test("private copy › its native plugins come along only for who may grant them", async () => {
  const s = await privateMail();
  const granted = await withForge(s);
  const [pats, mias] = [await copy(s.pat, s.agent.id), await copy(s.mia, s.agent.id)];
  expect([await granted(pats), await granted(mias)]).toEqual([[], ["plugin_1"]]);
  const rows = await s.db.select().from(audit).where(eq(audit.action, "plugin.nativeGranted"));
  expect(rows.map((r) => r.resourceId).sort()).toEqual([s.agent.id, mias].sort());
});

test.skipIf(!onPostgres)("private copy › made as one of its native plugins is uninstalled, neither waits for the other for ever", async () => {
  const s = await privateMail();
  const granted = await withForge(s);
  let id!: string;
  const made = async () => void (id = await copy(s.mia, s.agent.id));
  const hold = (tx: Tx) => lockConsults(tx, s.owner.workspaceId);
  expect(await forced(s.db, hold, made, () => removePlugin(s.owner, "plugin_1"))).toEqual([null, null]);
  expect([await granted(id), await s.db.$count(plugins)]).toEqual([[], 0]);
});

/** A copy by Mia begun once `change`, by a colleague, is made and not yet there for everyone, which it then is. */
async function copiedDuring(s: PrivateMail, change: (tx: Tx) => Promise<unknown>) {
  let made!: Promise<string>;
  await s.db.transaction(async (tx) => {
    await change(tx);
    made = copy(s.mia, s.agent.id);
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1), { timeout: 10_000 });
  });
  return made;
}

test.skipIf(!onPostgres)("private copy › a native plugin taken from the original as the copy waits for it isn't in it", async () => {
  const s = await privateMail();
  const granted = await withForge(s);
  const none = { agentId: s.agent.id, pluginIds: [] };
  const id = await copiedDuring(s, (tx) => call(router.agents.setNativePlugins, none, { context: { ...s.owner, db: tx as never } }));
  expect(await granted(id)).toEqual([]);
});

test.skipIf(!onPostgres)("private copy › a save of the original that ends as the copy waits is in it whole", async () => {
  const s = await privateMail();
  const saved = { ...s.clerk, id: s.agent.id, systemPrompt: "As saved.", toolIds: [s.toolIds.shared], dataTables: [s.table.id] };
  const id = await copiedDuring(s, (tx) => call(router.agents.update, saved, { context: { ...s.owner, db: tx as never } }));
  const [original, copied] = [await configurationOf(s.db, s.agent.id), await configurationOf(s.db, id)];
  expect(copied.row.systemPrompt).toBe("As saved.");
  expect([shared(copied.row), copied.parts]).toEqual([shared(original.row), original.parts]);
});

test.skipIf(!onPostgres)("private copy › nobody changes the original while its copy is being made", async () => {
  const s = await privateMail();
  const rule = { cli: "codex" as const, rule: "ls" };
  await s.db
    .update(agents)
    .set({ cliRules: [{ ...rule, decision: "allow" }] })
    .where(eq(agents.id, s.agent.id));
  let id!: string;
  const made = async () => void (id = await copy(s.pat, s.agent.id));
  // The copy waits for a tool it names, past the original's row.
  const hold = (tx: Tx) => tx.select().from(tools).where(eq(tools.id, s.toolIds.shared)).for("update");
  const change = () => call(router.agents.removeCliRule, { id: s.agent.id, ...rule }, { context: s.sam });
  expect(await forced(s.db, hold, made, change)).toEqual([null, null]);
  const rules = async (of: string) => (await configurationOf(s.db, of)).row.cliRules.length;
  expect([await rules(id), await rules(s.agent.id)]).toEqual([1, 0]);
});

test("private copy › the original's budget and limit per Job stay its own", async () => {
  const s = await privateMail();
  const subject = { scope: "agent" as const, agentId: s.agent.id };
  await call(router.spending.setBudget, { ...subject, budget: { period: "month", cents: 900 } }, { context: s.mia });
  await call(router.spending.setJobLimit, { ...subject, cents: 90 }, { context: s.mia });
  const limitsOf = (agentId: string) => s.db.select().from(spendingLimits).where(eq(spendingLimits.agentId, agentId));
  const id = await copy(s.pat, s.agent.id);
  expect([(await limitsOf(id)).length, (await limitsOf(s.agent.id)).length]).toEqual([0, 2]);
  expect(await call(router.spending.agent, { agentId: id }, { context: s.pat })).toMatchObject({ budget: null, jobLimit: { cents: null } });
});

test("private copy › the Audit says who chose its model by tags, in counts, and nothing for a fixed one", async () => {
  const s = await privateMail();
  const chosen = async (id: string) =>
    (
      await s.db
        .select()
        .from(audit)
        .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, id)))
    ).map((r) => [r.actor, r.details]);
  expect(await chosen(await copy(s.pat, s.agent.id))).toEqual([]);
  const modelRule = { v: 1 as const, effort: null, class: ["premium" as const], provider: ["openai" as const, "anthropic" as const], billing: [], harness: [] };
  await s.db.update(agents).set({ modelRule }).where(eq(agents.id, s.agent.id));
  const details = { modelMode: "tags", classTags: 1, providerTags: 2, billingTags: 0, harnessTags: 0 };
  expect(await chosen(await copy(s.pat, s.agent.id))).toEqual([[{ type: "user", userId: "pat" }, details]]);
});

/** Notes on Clerk: its own, accepted, changed since it was first written; one removed; and Pat's and Sam's private ones. */
async function notes(s: PrivateMail) {
  const entry = (name: string, body = name) => ({ path: `${name}.md`, name, description: name, type: "fact" as const, body });
  const own = { scope: "agent" as const, agentId: s.agent.id };
  const write = (by: Context, name: string, body?: string, revision?: number) =>
    call(router.memories.write, { where: own, entry: entry(name, body), revision }, { context: by });
  await write(s.sam, "shared", "First words");
  const kept = await write(s.sam, "shared", "Last words", 1);
  const removed = await write(s.sam, "removed");
  await call(router.memories.remove, { id: removed.id }, { context: s.sam });
  // As a chat of theirs keeps one.
  for (const personId of ["pat", "sam"]) {
    const row = { id: `mem_${personId}`, workspaceId: s.owner.workspaceId, ownerId: personId, scope: "person" as const, personId, agentId: s.agent.id };
    const author = { type: "agent" as const, agentId: s.agent.id, runId: `run_${personId}`, configure: false };
    await s.db.insert(memories).values({ ...row, ...entry(`only ${personId}`), author, acceptedAt: new Date(0), revision: 1 });
    await s.db
      .insert(memoryRevisions)
      .values({ id: `memrev_${personId}`, memoryId: row.id, revision: 1, ...entry(`only ${personId}`), author, removed: false });
  }
  return { kept: kept.id };
}
const remembered = async (s: PrivateMail, agentId: string) =>
  (await s.db.select().from(memories).where(eq(memories.agentId, agentId)).orderBy(memories.path)).map((m) => [m.scope, m.personId, m.body, m.acceptedAt]);

test("private copy › it remembers only what its maker may read of the original's memory, as it is now, and nothing of what it said before", async () => {
  const s = await privateMail();
  await notes(s);
  const before = await remembered(s, s.agent.id);
  const id = await copy(s.pat, s.agent.id);
  expect(await remembered(s, id)).toEqual([
    ["person", "pat", "only pat", new Date(0)],
    ["agent", null, "Last words", null],
  ]);
  const ofCopy = s.db.select({ id: memories.id }).from(memories).where(eq(memories.agentId, id));
  const past = await s.db
    .select({ body: memoryRevisions.body, revision: memoryRevisions.revision })
    .from(memoryRevisions)
    .where(sql`${memoryRevisions.memoryId} in ${ofCopy}`)
    .orderBy(memoryRevisions.body);
  expect(past).toEqual([
    { body: "Last words", revision: 1 },
    { body: "only pat", revision: 1 },
  ]);
  expect(await remembered(s, s.agent.id)).toEqual(before);
  // Each is a write of its maker's, told in ids and kinds.
  const written = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "memory.written"), sql`${audit.details}->>'agentId' = ${id}`));
  expect(written.map((r) => [r.actor, (r.details as { operation: string }).operation])).toEqual(Array(2).fill([{ type: "user", userId: "pat" }, "add"]));
  expect(JSON.stringify(written)).not.toContain("words");
});

test.skipIf(!onPostgres)("private copy › a note that goes while the copy is made isn't in it", async () => {
  const s = await privateMail();
  const { kept } = await notes(s);
  let made!: Promise<string>;
  await s.db.transaction(async (tx) => {
    await removeMemoryById(tx, "sam", s.owner.workspaceId, kept, { type: "user" });
    // Begun while the note was there for everyone: it waits for what goes on with it.
    made = copy(s.pat, s.agent.id);
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1), { timeout: 10_000 });
  });
  expect((await remembered(s, await made)).map(([, , body]) => body)).toEqual(["only pat"]);
});

test("private copy › the shared account serves it, of private ones its maker's own alone, once they allow the copy, whoever the original asked before", async () => {
  const s = await calling();
  await signInOwn(s.owner, s.toolIds.mail, "sam");
  await s.allowAgent("pat");
  await s.allowAgent("sam");
  const id = await copy(s.pat, s.agent.id);
  expect(await s.db.select().from(toolSignInAgents).where(eq(toolSignInAgents.agentId, id))).toEqual([]);
  const { triggerId } = await call(router.agents.chat, { agentId: id }, { context: s.pat });
  const runId = await s.owner.engine.startJob(triggerId, "pat");
  const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools);
  const says = async (toolId: string) => {
    const [tool] = await s.db.select().from(tools).where(eq(tools.id, toolId));
    const called = await installed.call(tool!, { runId, agentId: id }, "list", {}, { signal: AbortSignal.timeout(5000) });
    return called.ok ? called.result.text : storedSentence(called.error);
  };
  expect(await says(s.toolIds.shared)).toBe("read");
  expect(await says(s.toolIds.mail)).not.toBe("read");
  await s.allowAgent("pat", s.toolIds.mail, id);
  expect(await says(s.toolIds.mail)).toBe("read");
  // Nobody else reaches it.
  await expect(call(router.agents.chat, { agentId: id }, { context: s.sam })).rejects.toMatchObject(NOT_FOUND);
});

test("private copy › it has no trigger, Job, conversation or question of the original's, which goes on with them", async () => {
  const s = await privateMail();
  await s.make(s.owner, s.CONFIGS.schedule, { access: "workspace" });
  const { triggerId } = await call(router.agents.chat, { agentId: s.agent.id }, { context: s.pat });
  const runId = await s.owner.engine.startJob(triggerId, "pat");
  const [step] = await s.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
  const payload = { kind: "permission" as const, toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
  await s.owner.engine.onHarnessEvent(step!.sessionId!, { type: "question", questionId: "rq", payload }, { runnerId: step!.runnerId!, seq: 1 });
  const standing = async () => [await s.db.select().from(triggers), await s.db.select().from(runs), await s.db.select().from(questions)];
  const before = await standing();
  expect(before.map((rows) => rows.length)).toEqual([2, 1, 1]);
  const id = await copy(s.pat, s.agent.id);
  expect(await standing()).toEqual(before);
  expect(await call(router.triggers.list, { agentId: id }, { context: s.pat })).toEqual([]);
  expect(await call(router.runs.list, { agentId: id }, { context: s.pat })).toEqual([]);
});
