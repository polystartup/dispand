import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { hasLevel } from "../access/items.ts";
import { missingAccess } from "../access/missing.ts";
import { accessGrants, agents, agentTools, audit, runLimits, runs, tools, triggers, workspaceMembers } from "../db/schema.ts";
import { limitsOpenTo } from "../access/limits.ts";
import { limitUsed } from "../access/limit-writes.ts";
import { callPlatformTool } from "../platform/call.ts";
import { idsIn } from "../platform/tool-items.ts";
import { groupedAudit } from "../audit/grouped.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, recordingDb } from "../runners/test-support.ts";
import { storedSentence } from "../messages/index.ts";
import { editsAccount, usableFor } from "./access.ts";
import { InstalledTools } from "./executor.ts";
import { toolingOf } from "../engine/tooling.ts";

// Who may use a tool's shared account goes through the one check (kind `account`): Workspace gives everyone its use, and
// changing it takes Set up tools, or having connected it. Never Private: one's own account is a sign-in on a tool of private
// accounts. No account may be Custom yet (its column's check), so these tests lift that check to try a list.

async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const pat = await personContext(owner, "pat", "member");
  const sam = await personContext(owner, "sam", "member");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  await db.execute(sql`alter table tools drop constraint if exists tools_access_check`);
  // Put back as 0385 has it, for the tests after this one: its rows Workspace first, since every check must hold for every row.
  onTestFinished(async () => {
    await db.execute(sql`update tools set access = 'workspace' where access <> 'workspace'`);
    await db.execute(sql`alter table tools drop constraint if exists tools_access_check`);
    await db.execute(sql`alter table tools add constraint tools_access_check check ("tools"."access" in ('workspace'))`);
  });
  let n = 0;
  const tool = async (values: Partial<typeof tools.$inferInsert> = {}) => {
    const id = `tool_${++n}`;
    await db.insert(tools).values({
      id,
      workspaceId,
      ownerId: owner.ownerId,
      name: `Tool ${n}`,
      kind: "http",
      url: `https://mcp${n}.example.com/mcp`,
      transport: "streamable-http",
      ...values,
    });
    return id;
  };
  /** Custom, with these people given View. */
  const custom = async (id: string, ...userIds: string[]) => {
    await db
      .update(tools)
      .set({ access: "custom" as never })
      .where(eq(tools.id, id));
    for (const userId of userIds)
      await db.insert(accessGrants).values({ id: `grant_${id}_${userId}`, workspaceId, itemType: "account", itemId: id, userId, level: "view" });
  };
  const agent = async (name: string) => {
    const id = `agent_${name}`;
    await db.insert(agents).values({ id, workspaceId, ownerId: owner.ownerId, name, harnessId, systemPrompt: "" });
    return id;
  };
  const views = (userId: string, id: string) => hasLevel({ db, ownerId: userId }, workspaceId, { kind: "account", id }, "view");
  return { owner, pat, sam, tool, custom, agent, views, harnessId };
}

test("account access › the dialog reads a shared account as Workspace, and a tool of private accounts, a runner's or a plugin's never changes", async () => {
  const s = await setup();
  const { db } = s.owner;
  const shared = await s.tool();
  const read = await call(router.access.get, { kind: "account", id: shared }, { context: s.owner });
  expect(read).toMatchObject({ name: "Tool 1", access: "workspace", gives: "view", settings: ["workspace"], manage: true });
  // Never Private: one's own account is a sign-in on a tool of private accounts.
  await expect(
    call(router.access.set, { kind: "account", id: shared, access: "private", grants: [], version: read.version }, { context: s.owner }),
  ).rejects.toThrow();
  for (const fixed of [await s.tool({ signInMode: "private", auth: "oauth" }), await s.tool({ kind: "runner", url: null, transport: null })]) {
    const got = await call(router.access.get, { kind: "account", id: fixed }, { context: s.owner });
    expect(got.settings).toEqual([]);
    await expect(
      call(router.access.set, { kind: "account", id: fixed, access: "workspace", grants: [], version: got.version }, { context: s.owner }),
    ).rejects.toThrow(/can't be changed|fixed/i);
  }
  // Each change is in the Audit, as who made it, on the tool; a save that changes nothing writes none. A save takes the version its check gave.
  const save = async (id: string) => {
    const change = { kind: "account" as const, id, access: "workspace" as const, grants: [] };
    const { items } = await call(router.access.preview, change, { context: s.owner });
    expect(await call(router.access.set, { ...change, version: items[0]!.version }, { context: s.owner })).toHaveProperty("version");
  };
  const rows = () =>
    db.select({ type: audit.resourceType, id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "tool.accessChanged"));
  await save(shared);
  expect(await rows()).toEqual([]);
  // Back from a Custom list (set here, as Custom isn't open yet) to Workspace: a change, on the tool.
  const listed = await s.tool();
  await s.custom(listed);
  await save(listed);
  expect(await rows()).toEqual([
    { type: "tool", id: listed, details: { access: "workspace", peopleAdded: 2, peopleRemoved: 0, addedUserIds: ["pat", "sam"] } },
  ]);
});

test("account access › a Workspace account is everyone's to use; a Custom one only its list's, and changing one takes its use first", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const open = await s.tool();
  const listed = await s.tool();
  await s.custom(listed, "pat");
  expect([await s.views("pat", open), await s.views("sam", open)]).toEqual([true, true]);
  expect([await s.views("pat", listed), await s.views("sam", listed)]).toEqual([true, false]);
  // Changing it: Set up tools (the owner), or who connected it, never a member who merely uses it.
  expect(await editsAccount(db, workspaceId, s.owner.ownerId, open)).toBe(true);
  expect(await editsAccount(db, workspaceId, "pat", open)).toBe(false);
  await db.update(tools).set({ connectedBy: "pat" }).where(eq(tools.id, open));
  expect(await editsAccount(db, workspaceId, "pat", open)).toBe(true);
  // Who connected it, once off its list, changes it no more.
  await db.update(tools).set({ connectedBy: "sam" }).where(eq(tools.id, listed));
  expect(await editsAccount(db, workspaceId, "sam", listed)).toBe(false);
});

test("account access › an agent or a poll trigger names its accounts: opened to people who can't use one, it misses them", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const listed = await s.tool();
  await s.custom(listed, "pat");
  const agentId = await s.agent("Clerk");
  await db.insert(agentTools).values({ agentId, toolId: listed });
  expect(await missingAccess(db, workspaceId, { kind: "agent", id: agentId }, ["pat", "sam"])).toEqual({
    people: ["sam"],
    items: [{ kind: "account", id: listed }],
  });
  // A preview names only what the change would stop: the agent already misses Sam, and saving the account as it is stops nothing new.
  const other = await s.tool();
  await db.insert(agentTools).values({ agentId, toolId: other });
  const preview = await call(router.access.preview, { kind: "account", id: other, access: "workspace", grants: [] }, { context: s.owner });
  expect(preview.items[0]!.using).toEqual({ names: [], restricted: 0 });
  const poller = await s.agent("Poller");
  await db.insert(triggers).values({
    id: "trigger_poll",
    agentId: poller,
    ownerId: s.owner.ownerId,
    name: "New mail",
    kind: "poll",
    config: { toolId: listed, action: "search", arguments: {}, itemsPath: "items", idPath: "id" } as never,
  });
  const missing = await missingAccess(db, workspaceId, { kind: "trigger", id: "trigger_poll" }, ["sam"]);
  expect(missing.items).toContainEqual({ kind: "account", id: listed });
  // A poll whose account is gone misses it for everyone.
  await db.insert(triggers).values({
    id: "trigger_gone",
    agentId: poller,
    ownerId: s.owner.ownerId,
    name: "Old mail",
    kind: "poll",
    config: { toolId: "tool_gone", action: "search", arguments: {}, itemsPath: "items", idPath: "id" } as never,
  });
  expect((await missingAccess(db, workspaceId, { kind: "trigger", id: "trigger_gone" }, ["pat"])).items).toContainEqual({ kind: "account", id: "tool_gone" });
});

test(
  "account access › an account open to everyone is missing to no one: checking an agent reads no more for ten of them than for one",
  { tags: ["pglite-only"] },
  async () => {
    // First: it empties the database, which the context below shares.
    const recording = await recordingDb();
    const s = await setup();
    const { workspaceId } = s.owner;
    const statements = async (agentId: string) => {
      recording.statements.length = 0;
      expect(await missingAccess(recording.db, workspaceId, { kind: "agent", id: agentId }, ["pat", "sam"])).toEqual({ people: [], items: [] });
      return recording.statements.length;
    };
    const one = await s.agent("One");
    await s.owner.db.insert(agentTools).values({ agentId: one, toolId: await s.tool() });
    const ten = await s.agent("Ten");
    for (let i = 0; i < 10; i++) await s.owner.db.insert(agentTools).values({ agentId: ten, toolId: await s.tool() });
    expect(await statements(ten)).toBe(await statements(one));
  },
);

test("account access › one who can't use an account doesn't find it: not in the list, not to open, change or newly put on an agent or a skill", async () => {
  const s = await setup();
  const { db } = s.owner;
  const open = await s.tool();
  const listed = await s.tool();
  await s.custom(listed, "pat");
  const names = async (context: typeof s.pat) => (await call(router.tools.list, undefined, { context })).map((t) => t.id);
  expect(await names(s.pat)).toEqual([open, listed]);
  expect(await names(s.sam)).toEqual([open]);
  const missing = { code: "NOT_FOUND" };
  await expect(call(router.tools.get, { id: listed }, { context: s.sam })).rejects.toMatchObject(missing);
  await expect(call(router.tools.pollable, { id: listed }, { context: s.sam })).rejects.toMatchObject(missing);
  await expect(call(router.tools.setActionEnabled, { toolId: listed, action: "search", enabled: false }, { context: s.sam })).rejects.toMatchObject(missing);
  // Who connected it renames it while on its list; once off it, it is missing to them.
  await db.update(tools).set({ connectedBy: "pat" }).where(eq(tools.id, listed));
  await call(router.tools.update, { id: listed, name: "Support" }, { context: s.pat });
  // Its owner renames it too, but where its calls go stays with who sets up tools.
  const owned = await s.tool({ ownerId: "pat" });
  // As the page sends it, with an empty header map.
  await call(router.tools.update, { id: owned, name: "Pat's", headers: {} }, { context: s.pat });
  await expect(call(router.tools.update, { id: owned, url: "https://elsewhere.example.com/mcp" }, { context: s.pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workspace.managerOnly" },
  });
  await db.update(tools).set({ connectedBy: "sam" }).where(eq(tools.id, listed));
  await expect(call(router.tools.update, { id: listed, name: "Mine" }, { context: s.sam })).rejects.toMatchObject(missing);
  await expect(call(router.tools.delete, { id: listed }, { context: s.sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // An agent: newly named, refused; one it has already stays through Sam's save.
  const agentId = await s.agent("Clerk");
  const save = (toolIds: string[]) =>
    call(router.agents.update, { id: agentId, name: "Clerk", harnessId: s.harnessId, systemPrompt: "", skillPackageIds: [], toolIds }, { context: s.sam });
  await expect(save([open, listed])).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.toolNotFound" } });
  await db.insert(agentTools).values({ agentId, toolId: listed });
  await save([open, listed]);
  // Its decisions stay as they are: Sam changes none of them, in a save or one by one.
  await expect(
    call(
      router.agents.update,
      {
        id: agentId,
        name: "Clerk",
        harnessId: s.harnessId,
        systemPrompt: "",
        skillPackageIds: [],
        toolIds: [open, listed],
        toolPermissions: [{ toolId: listed, unasked: [] }],
      },
      { context: s.sam },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.toolNotFound" } });
  await expect(
    call(router.agents.setToolPermission, { agentId, toolId: listed, action: "search", permission: "off" }, { context: s.sam }),
  ).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.toolNotFound" } });
  // The agent's page keeps it by its id, unnamed; a copy by Sam would be a new agent with it, so there is none.
  const shown = async (context: typeof s.pat) => (await call(router.agents.get, { id: agentId }, { context })).tools.map((t) => t.name).sort();
  expect(await shown(s.sam)).toEqual(["A restricted item", "Tool 1"]);
  expect(await shown(s.pat)).toEqual(["Support", "Tool 1"]);
  await expect(call(router.agents.duplicate, { id: agentId, name: "Clerk 2" }, { context: s.sam })).rejects.toMatchObject({
    code: "NOT_FOUND",
    data: { key: "agent.toolNotFound" },
  });
  await call(router.agents.duplicate, { id: agentId, name: "Clerk 2" }, { context: s.pat });
  // Its permissions on the agent's page don't name it to Sam either.
  const asked = async (context: typeof s.pat) => (await call(router.agents.toolAsk, { id: agentId }, { context })).map((t) => t.toolId);
  expect(await asked(s.sam)).toEqual([open]);
  expect((await asked(s.pat)).sort()).toEqual([listed, open].sort());
  expect((await db.select().from(agentTools).where(eq(agentTools.agentId, agentId))).map((t) => t.toolId).sort()).toEqual([listed, open].sort());
  // A skill requires it only from one who can use it.
  const skill = (context: typeof s.pat) =>
    call(router.skills.create, { name: `tidy-${context.ownerId}`, description: "Tidy", instructions: "Tidy", requiredToolIds: [listed] }, { context });
  await expect(skill(s.sam)).rejects.toMatchObject(missing);
  const { packageId } = await skill(s.pat);
  // Nor brings one through a skill onto an agent that hadn't it.
  const other = await s.agent("Other");
  const give = (skillPackageIds: string[]) =>
    call(router.agents.update, { id: other, name: "Other", harnessId: s.harnessId, systemPrompt: "", skillPackageIds, toolIds: [] }, { context: s.sam });
  await expect(give([packageId])).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "agent.toolNotFound" } });
  await db.insert(agentTools).values({ agentId: other, toolId: listed });
  await give([packageId]);
});

test("account access › who sets up tools sees each account they can't use, unnamed, with its owner and date, and may remove it", async () => {
  const s = await setup();
  await s.tool();
  const listed = await s.tool({ name: "Payroll" });
  await s.custom(listed, "pat");
  const max = await personContext(s.owner, "max", "manager");
  const closed = await call(router.tools.closed, undefined, { context: max });
  expect(closed).toEqual([{ id: listed, owner: expect.any(String), createdAt: expect.any(Date) }]);
  expect(JSON.stringify(closed)).not.toContain("Payroll");
  // The owner uses it: nothing is closed to them.
  expect(await call(router.tools.closed, undefined, { context: s.owner })).toEqual([]);
  await expect(call(router.tools.closed, undefined, { context: s.sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Its Audit rows hold back its name from who can't use it; its deletion says it was restricted, so they stay held once it is gone.
  const names = async (context: typeof max) =>
    (await call(router.audit.list, { resourceType: "tool", resourceId: listed }, { context })).rows.map((r) => (r.details as { toolName?: string }).toolName);
  await s.owner.db.insert(audit).values({
    id: "audit_made",
    workspaceId: s.owner.workspaceId,
    actor: { type: "user", userId: s.owner.ownerId },
    action: "tool.created",
    resourceType: "tool",
    resourceId: listed,
    result: "ok",
    details: { toolName: "Payroll" },
  } as never);
  expect(await names(max)).toEqual(["A restricted item"]);
  expect(await names(s.owner)).toEqual(["Payroll"]);
  await call(router.tools.delete, { id: listed }, { context: max });
  expect(await names(max)).toEqual(["A restricted item", "A restricted item"]);
});

test("account access › search and a skill's required tools don't name an account the reader can't use", async () => {
  const s = await setup();
  const listed = await s.tool({ name: "Payroll" });
  await s.custom(listed, "pat");
  const found = async (context: typeof s.pat) => (await call(router.search.resources, { query: "payroll" }, { context })).tools.map((t) => t.name);
  expect(await found(s.pat)).toEqual(["Payroll"]);
  expect(await found(s.sam)).toEqual([]);
  // The skill keeps it, by its id: a save by Sam keeps it too.
  await call(router.skills.create, { name: "pay", description: "Pay", instructions: "Pay", requiredToolIds: [listed] }, { context: s.pat });
  const required = async (context: typeof s.pat) => (await call(router.skills.list, undefined, { context })).find((p) => p.name === "pay")!.requiredTools;
  expect(await required(s.pat)).toEqual([{ id: listed, name: "Payroll" }]);
  expect(await required(s.sam)).toEqual([{ id: listed, name: null }]);
});

test("account access › at each use, the person the work is for must use the account: a run's person, a poll's owner; Stem only one open to all", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const open = await s.tool();
  const listed = await s.tool();
  await s.custom(listed, "pat");
  const poller = await s.agent("Poller");
  const poll = async (id: string, ownerId: string) => {
    await db.insert(triggers).values({
      id,
      agentId: poller,
      ownerId,
      name: id,
      kind: "poll",
      config: { toolId: listed, action: "search", arguments: {}, itemsPath: "items", idPath: "id" } as never,
    });
    return { triggerId: id };
  };
  expect(await usableFor(db, listed, await poll("trigger_pat", "pat"))).toBe(true);
  expect(await usableFor(db, listed, await poll("trigger_sam", "sam"))).toBe(false);
  // A poll read before it is saved: for who previews it.
  expect(await usableFor(db, listed, { triggerId: "", previewer: "pat" })).toBe(true);
  expect(await usableFor(db, listed, { triggerId: "", previewer: "sam" })).toBe(false);
  // A run with nobody behind it uses only what everyone may.
  const nobody = { runId: "run_none", agentId: null };
  expect([await usableFor(db, open, nobody), await usableFor(db, listed, nobody)]).toEqual([true, false]);
  // A run of Pat's uses it; Stem's, even chatting with Pat, uses one open to all alone.
  await db.insert(runs).values({ id: "run_pat", workspaceId, ownerId: "pat", version: 1, status: "running", source: "agent", agentName: "Poller" } as never);
  expect(await usableFor(db, listed, { runId: "run_pat", agentId: poller })).toBe(true);
  await db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, poller));
  expect(await usableFor(db, listed, { runId: "run_pat", agentId: poller })).toBe(false);
  expect(await usableFor(db, open, { runId: "run_pat", agentId: poller })).toBe(true);
  // Nor is it offered to the session of a run whose person can't use it.
  const clerk = await s.agent("Clerk");
  await db.insert(agentTools).values([
    { agentId: clerk, toolId: open },
    { agentId: clerk, toolId: listed },
  ]);
  const offered = await toolingOf(db, { id: "run_none", workspaceId, snapshot: null }, clerk);
  expect(offered.httpTools.map((t) => t.id)).toEqual([open]);
  // A call is refused before it goes anywhere, without naming the account.
  const installed = new InstalledTools(db, s.owner.secrets, s.owner.tools);
  const row = (await installed.find(workspaceId, listed))!;
  const called = await installed.call(row, nobody, "search", {}, { signal: new AbortController().signal });
  expect(called).toMatchObject({ ok: false });
  expect(storedSentence((called as { error: string }).error)).toBe("The person this work runs for can't use one of its tool accounts.");
});

test("account access › a call with an account not everyone may use keeps it as a limit of its run and conversation: who can't use it reads neither", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const open = await s.tool();
  const listed = await s.tool({ name: "Payroll", ownerId: "pat" });
  await s.custom(listed, s.owner.ownerId);
  const clerk = await s.agent("Clerk");
  const run = (id: string, conversationId: string | null) =>
    db
      .insert(runs)
      .values({ id, workspaceId, ownerId: "pat", version: 1, status: "running", source: "agent", agentName: "Clerk", agentId: clerk, conversationId } as never);
  await run("run_first", null);
  await run("run_next", "run_first");
  const installed = new InstalledTools(db, s.owner.secrets, s.owner.tools);
  const work = { runId: "run_next", agentId: clerk };
  // The action isn't one it offers: the call ends there, after its account was kept.
  for (const id of [open, listed]) await installed.call((await installed.find(workspaceId, id))!, work, "search", {}, { signal: new AbortController().signal });
  const limits = await db.select({ run: runLimits.runId, type: runLimits.itemType, id: runLimits.itemId }).from(runLimits).orderBy(runLimits.runId);
  expect(limits).toEqual([
    { run: "run_first", type: "account", id: listed },
    { run: "run_next", type: "account", id: listed },
  ]);
  const reads = async (userId: string, runId: string) =>
    (
      await db
        .select({ ok: sql<boolean>`${limitsOpenTo(db, userId, runId)}` })
        .from(runs)
        .where(eq(runs.id, runId))
    )[0]!.ok;
  expect([await reads("pat", "run_next"), await reads("pat", "run_first"), await reads("sam", "run_next"), await reads("sam", "run_first")]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  // What the run did, counted on its page: the account's name and the action called held back from who can't use it.
  await db.insert(audit).values({
    id: "audit_call",
    workspaceId,
    actor: { type: "user", userId: "pat" },
    action: "tool.call",
    resourceType: "tool",
    resourceId: listed,
    result: "ok",
    jobId: "run_next",
    details: { toolId: listed, toolName: "Payroll", action: "search" },
  } as never);
  const counted = async (id: string) => (await groupedAudit(db, { id }, workspaceId, eq(audit.jobId, "run_next"))).map((g) => [g.toolName, g.toolAction]);
  expect(await counted(s.owner.ownerId)).toEqual([["Payroll", "search"]]);
  await db.delete(accessGrants).where(eq(accessGrants.userId, s.owner.ownerId));
  expect(await counted(s.owner.ownerId)).toEqual([["A restricted item", "A restricted item"]]);
});

test("account access › a Job told an account's details keeps it as a limit; its id alone, or a hidden name, keeps nothing", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const listed = await s.tool({ name: "Payroll", ownerId: "pat" });
  await s.custom(listed);
  const clerk = await s.agent("Clerk");
  await db
    .update(agents)
    .set({ bundles: ["configure"] })
    .where(eq(agents.id, clerk));
  await db.insert(agentTools).values({ agentId: clerk, toolId: listed });
  await call(router.skills.create, { name: "pay", description: "Pay", instructions: "Pay", requiredToolIds: [listed] }, { context: s.pat });
  await db.insert(audit).values({
    id: "audit_made",
    workspaceId,
    actor: { type: "user", userId: "pat" },
    action: "tool.created",
    resourceType: "tool",
    resourceId: listed,
    result: "ok",
    details: { toolName: "Payroll" },
  } as never);
  const job = async (runId: string, ownerId: string) => {
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      ownerId,
      version: 1,
      status: "running",
      source: "agent",
      agentName: "Clerk",
      agentId: clerk,
      snapshot: { bundles: ["configure"] },
      cause: { kind: "user" },
    } as never);
    return { runId, ownerId, workspaceId, agentId: clerk };
  };
  const limitsOf = async (runId: string) => (await db.select({ id: runLimits.itemId }).from(runLimits).where(eq(runLimits.runId, runId))).map((l) => l.id);
  // Sam's Job sees it by its id only: on its agent, in the Audit, on a skill.
  const sams = await job("run_sam", "sam");
  expect(JSON.stringify(await callPlatformTool(s.owner, sams, "agents_get", { id: clerk }))).toContain(listed);
  // What a call gives is kept as a platform call keeps it (`callPlatformTool`): the Audit's rows and a skill's, as Sam reads them.
  const max = await personContext(s.owner, "max", "manager");
  for (const shown of [
    await call(router.audit.list, { resourceType: "tool", resourceId: listed }, { context: max }),
    await call(router.skills.list, undefined, { context: s.sam }),
  ]) {
    expect(JSON.stringify(shown)).toContain(listed);
    expect(JSON.stringify(shown)).not.toContain("Payroll");
    await limitUsed(db, sams, { input: [], answer: idsIn(shown) });
  }
  expect(await limitsOf("run_sam")).toEqual([]);
  // Pat's Job is told its address and actions, by the list or by itself: each run keeps it.
  for (const [runId, name, input] of [
    ["run_list", "tools_list", {}],
    ["run_get", "tools_get", { id: listed }],
  ] as const) {
    const told = await callPlatformTool(s.owner, await job(runId, "pat"), name, input);
    expect(JSON.stringify(told)).toContain("mcp1.example.com");
    expect(await limitsOf(runId)).toEqual([listed]);
  }
  // Pat's Job reading the agent is told its name: whichever read shows it, the run keeps it. One open to all keeps nothing.
  await db.insert(agentTools).values({ agentId: clerk, toolId: await s.tool({ name: "Notes" }) });
  const agentRead = await callPlatformTool(s.owner, await job("run_agent", "pat"), "agents_get", { id: clerk });
  expect(JSON.stringify(agentRead)).toContain("Payroll");
  expect(JSON.stringify(agentRead)).toContain("Notes");
  expect(await limitsOf("run_agent")).toEqual([listed]);
  // An account left with its connector's own name: the catalog shows that name to all, so only its id alongside counts.
  const gmail = await s.tool({ name: "Gmail", ownerId: "pat", catalogId: "gmail" });
  await s.custom(gmail);
  const catalog = await callPlatformTool(s.owner, await job("run_catalog", "pat"), "tools_catalog", {});
  expect(JSON.stringify(catalog)).toContain("Gmail");
  expect(await limitsOf("run_catalog")).toEqual([]);
  await callPlatformTool(s.owner, await job("run_gmail", "pat"), "tools_get", { id: gmail });
  expect(await limitsOf("run_gmail")).toEqual([gmail]);
  // The Audit, as a Job reads it: a row whose details it is told keeps the account; one held back from it, nothing.
  const mia = await personContext(s.owner, "mia", "manager");
  await db.insert(accessGrants).values({ id: "grant_mia", workspaceId, itemType: "account", itemId: listed, userId: "mia", level: "view" });
  for (const [runId, reader, kept] of [
    ["run_max", max, []],
    ["run_mia", mia, [listed]],
  ] as const) {
    const told = await callPlatformTool(s.owner, await job(runId, reader.ownerId), "audit_list", { resourceType: "tool", resourceId: listed });
    const read = (told as { output: { rows: { action: string; details: unknown }[] } }).output;
    expect(read.rows.filter((r) => r.action === "tool.created").map((r) => (r.details as { toolName?: string }).toolName)).toEqual([
      kept.length ? "Payroll" : "A restricted item",
    ]);
    expect(await limitsOf(runId)).toEqual(kept);
  }
  // Renamed since, its earlier rows still tell its old name: kept by the row's account.
  await db.update(tools).set({ name: "Payroll 2" }).where(eq(tools.id, listed));
  await callPlatformTool(s.owner, await job("run_renamed", "mia"), "audit_list", { action: "tool.created", resourceId: listed });
  expect(await limitsOf("run_renamed")).toEqual([listed]);
  // A hidden account's name in an answer about something else keeps nothing: Sam's Job was never shown it.
  const namesake = await s.agent("Payroll 2");
  await db
    .update(agents)
    .set({ bundles: ["configure"] })
    .where(eq(agents.id, namesake));
  const other = await callPlatformTool(s.owner, await job("run_namesake", "sam"), "agents_get", { id: namesake });
  expect(JSON.stringify(other)).toContain("Payroll 2");
  expect(await limitsOf("run_namesake")).toEqual([]);
  // A row with its id alone (a sign-in's) tells nothing of it, even to one who may use it.
  await db.insert(audit).values({
    id: "audit_signed",
    workspaceId,
    actor: { type: "user", userId: "pat" },
    action: "tool.signedIn",
    resourceType: "tool",
    resourceId: listed,
    result: "ok",
    details: {},
  } as never);
  const signed = await callPlatformTool(s.owner, await job("run_signed", "mia"), "audit_list", { action: "tool.signedIn", resourceId: listed });
  expect((signed as { output: { rows: { id: string }[] } }).output.rows.map((r) => r.id)).toEqual(["audit_signed"]);
  expect(await limitsOf("run_signed")).toEqual([]);
  // What a Job did, read by another (`jobs_did`): its calls name the account and the action to one who may use it alone.
  for (const [reader, kept] of [
    [max, []],
    [mia, [listed]],
  ] as const) {
    const source = await job(`run_used_${reader.ownerId}`, reader.ownerId);
    await db.insert(audit).values({
      id: `audit_call_${reader.ownerId}`,
      workspaceId,
      actor: { type: "job", runId: source.runId },
      action: "tool.call",
      resourceType: "tool",
      resourceId: listed,
      result: "ok",
      jobId: source.runId,
      details: { toolId: listed, toolName: "Payroll", action: "search" },
    } as never);
    const reading = await job(`run_did_${reader.ownerId}`, reader.ownerId);
    const did = await callPlatformTool(s.owner, reading, "jobs_did", { runId: source.runId });
    expect(JSON.stringify(did).includes("Payroll")).toBe(kept.length > 0);
    expect(await limitsOf(reading.runId)).toEqual(kept);
  }
  // What a Job did with an account left with its catalog name names it without its id: kept all the same.
  const gmailUser = await job("run_gmail_used", "pat");
  await db.insert(audit).values({
    id: "audit_gmail",
    workspaceId,
    actor: { type: "job", runId: gmailUser.runId },
    action: "tool.call",
    resourceType: "tool",
    resourceId: gmail,
    result: "ok",
    jobId: gmailUser.runId,
    details: { toolId: gmail, toolName: "Gmail", action: "send" },
  } as never);
  const gmailReader = await job("run_gmail_did", "pat");
  expect(JSON.stringify(await callPlatformTool(s.owner, gmailReader, "jobs_did", { runId: gmailUser.runId }))).toContain("Gmail");
  expect(await limitsOf(gmailReader.runId)).toEqual([gmail]);
});

test("account access › who manages a trigger or an agent refused an account reads whom to ask: its connector, then who sets up tools", async () => {
  const s = await setup();
  const { db } = s.owner;
  const listed = await s.tool({ name: "Payroll", ownerId: "pat", connectedBy: "pat" });
  await s.custom(listed);
  const poller = await s.agent("Poller");
  const poll = async (id: string, ownerId: string, toolId = listed) =>
    db.insert(triggers).values({
      id,
      agentId: poller,
      ownerId,
      name: id,
      kind: "poll",
      config: { toolId, action: "search", arguments: {}, itemsPath: "items", idPath: "id" } as never,
    });
  await poll("trigger_sam", "sam");
  await poll("trigger_pat", "pat");
  const ask = (context: typeof s.sam, id: string, toolId = listed) => call(router.tools.askFor, { toolId, item: { kind: "trigger", id } }, { context });
  // Sam's trigger can't use it: Sam reads whom to ask, the account unnamed.
  const asked = await ask(s.sam, "trigger_sam");
  expect(asked.account).toBeNull();
  expect(asked.people.map((p) => p.userId)).toEqual(["pat", s.owner.ownerId]);
  expect((await ask(s.pat, "trigger_pat")).account).toBe("Payroll");
  // Only who manages the trigger, and only for the account it reads.
  const missing = { code: "NOT_FOUND" };
  await expect(ask(s.pat, "trigger_sam")).rejects.toMatchObject(missing);
  await expect(ask(s.sam, "trigger_sam", await s.tool())).rejects.toMatchObject(missing);
  // An agent's, the same; and once its connector has left the workspace, who sets up tools alone.
  await db.insert(agentTools).values({ agentId: poller, toolId: listed });
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  const forAgent = await call(router.tools.askFor, { toolId: listed, item: { kind: "agent", id: poller } }, { context: s.owner });
  expect(forAgent.people.map((p) => p.userId)).toEqual([s.owner.ownerId]);
});
