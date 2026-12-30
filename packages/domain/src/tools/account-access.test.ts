import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { hasLevel } from "../access/items.ts";
import { missingAccess } from "../access/missing.ts";
import { accessGrants, agents, agentTools, audit, tools, triggers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext } from "../runners/test-support.ts";
import { editsAccount } from "./access.ts";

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
  // Each change is in the Audit, as who made it, on the tool.
  await call(router.access.set, { kind: "account", id: shared, access: "workspace", grants: [], version: read.version }, { context: s.owner });
  const rows = await db
    .select({ type: audit.resourceType, id: audit.resourceId, details: audit.details })
    .from(audit)
    .where(eq(audit.action, "tool.accessChanged"));
  expect(rows).toEqual([{ type: "tool", id: shared, details: { access: "workspace" } }]);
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
  expect(preview.using).toEqual({ names: [], restricted: 0 });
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
});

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
