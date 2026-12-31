import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  accessGrants,
  agents,
  agentTables,
  audit,
  harnesses,
  pages,
  pageVersions,
  runners,
  runs,
  pollItems,
  teamMembers,
  teamPermissions,
  teams,
  triggers,
  workflows,
  workspaceMembers,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { servedFor } from "../runners/serves.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { calling, MINUTE } from "../triggers/test-support-private.ts";
import { ORGANIZATION_HEADER } from "./authorize.ts";
import { ensureBuiltinTeams } from "./permissions.ts";

// What a removed person owned: handed to someone who stays, or their private items deleted and the rest the remover's.

const NONE_LEFT = {
  private: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
  custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
  restricted: { agents: 0, triggers: 0, schedules: 0, pages: 0, workflows: 0 },
};
const BUTTON: TriggerConfig = { kind: "manual", placement: "button" };

/** Pat owns a workspace agent with a trigger, and a private agent with one; Sam is a member, Rea Read-only. */
async function setup() {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const sam = await personContext(owner, "sam", "member");
  await personContext(owner, "rea", "reader");
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const agent = (access: "private" | "workspace") =>
    call(router.agents.create, { name: `Pat's ${access}`, harnessId, systemPrompt: "", access }, { context: pat });
  const open = await agent("workspace");
  const mine = await agent("private");
  const trigger = (agentId: string, access: "private" | "workspace") =>
    call(router.triggers.create, { agentId, name: `On ${access}`, instructions: "Go.", config: BUTTON, access }, { context: pat });
  const triggered = { open: await trigger(open.id, "workspace"), mine: await trigger(mine.id, "private"), aside: await trigger(open.id, "private") };
  const remove = (items?: unknown) =>
    call(
      router.workspace.removePerson,
      { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "pat", ...(items ? { items } : {}) } as never,
      {
        context: owner,
      },
    );
  const owners = async () =>
    Object.fromEntries(
      [
        ...(await owner.db
          .select({ id: agents.id, ownerId: agents.ownerId })
          .from(agents)
          .where(inArray(agents.id, [open.id, mine.id]))),
        ...(await owner.db
          .select({ id: triggers.id, ownerId: triggers.ownerId })
          .from(triggers)
          .where(inArray(triggers.id, [triggered.open.id, triggered.mine.id, triggered.aside.id]))),
      ].map((r) => [r.id, r.ownerId]),
    );
  const removedRow = async () =>
    (await owner.db.select().from(audit).where(eq(audit.action, "workspace.memberRemoved")))[0]?.details as Record<string, unknown> | undefined;
  return { owner, pat, sam, open, mine, triggered, remove, owners, removedRow };
}

test("removing a person may hand everything they own to someone who stays: agents and triggers, private ones too", async () => {
  const s = await setup();
  expect(await s.remove({ to: "sam" })).toEqual({ removed: true, left: NONE_LEFT });
  expect(Object.values(await s.owners())).toEqual(["sam", "sam", "sam", "sam", "sam"]);
  expect(await s.removedRow()).toMatchObject({
    userId: "pat",
    handOver: "to",
    to: "sam",
    agents: 2,
    triggers: 3,
    deletedAgents: 0,
    deletedTriggers: 0,
    leftAgents: 0,
    leftTriggers: 0,
  });
  // On the workspace's key until Sam takes them over: none spends Sam's subscription.
  const keys = await s.owner.db.select({ key: triggers.workspaceKey }).from(triggers).where(eq(triggers.ownerId, "sam"));
  expect(keys.map((k) => k.key)).toEqual([true, true, true]);
});

test("an Admin making someone Read-only hands over what they own as chosen, as a removal does", async () => {
  const s = await setup();
  const made = await call(router.workspace.setRole, { userId: "pat", role: "reader", items: { to: "sam" } }, { context: s.owner });
  expect(made).toEqual({ changed: true, left: NONE_LEFT });
  expect(Object.values(await s.owners())).toEqual(["sam", "sam", "sam", "sam", "sam"]);
  const [row] = await s.owner.db.select().from(audit).where(eq(audit.action, "workspace.memberAssigned"));
  expect(row?.details).toMatchObject({ userId: "pat", role: "reader", handOver: "to", to: "sam", agents: 2, triggers: 3 });
});

test("an Admin making themself Read-only hands over their private items too: they still oversee them as they choose", async () => {
  const s = await setup();
  await call(router.workspace.updateAdmins, { add: ["pat"] }, { context: s.owner });
  await call(router.workspace.setRole, { userId: "pat", role: "reader", items: { to: "sam" } }, { context: s.pat });
  expect(Object.values(await s.owners())).toEqual(["sam", "sam", "sam", "sam", "sam"]);
});

test("made Read-only, what they own goes only to someone who keeps a role other than Read-only: otherwise nothing changes", async () => {
  const s = await setup();
  await expect(call(router.workspace.setRole, { userId: "pat", role: "reader", items: { to: "rea" } }, { context: s.owner })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  const [pat] = await s.owner.db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, s.owner.workspaceId), eq(workspaceMembers.userId, "pat")));
  expect(pat?.role).toBe("member");
  expect(Object.values(await s.owners())).toEqual(["pat", "pat", "pat", "pat", "pat"]);
});

test("a manager who removes themselves names someone else to take what they own", async () => {
  const s = await setup();
  const mia = await personContext(s.owner, "mia", "manager");
  const self = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "mia" };
  await expect(call(router.workspace.removePerson, { ...self, items: { deletePrivate: true } }, { context: mia })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(await call(router.workspace.removePerson, { ...self, items: { to: "sam" } }, { context: mia })).toMatchObject({ removed: true });
});

test("or delete their private items, the private agent with its triggers, the remover taking the rest", async () => {
  const s = await setup();
  await s.remove({ deletePrivate: true });
  expect(await s.owners()).toEqual({ [s.open.id]: s.owner.ownerId, [s.triggered.open.id]: s.owner.ownerId });
  expect(await s.removedRow()).toMatchObject({ handOver: "delete", to: s.owner.ownerId, agents: 1, triggers: 1, deletedAgents: 1, deletedTriggers: 1 });
  const deleted = await s.owner.db
    .select({ action: audit.action })
    .from(audit)
    .where(inArray(audit.action, ["agent.deleted", "trigger.deleted"]));
  expect(deleted.map((d) => d.action).sort()).toEqual(["agent.deleted", "trigger.deleted"]);
});

test("without a choice nothing changes owner, as before", async () => {
  const s = await setup();
  await s.remove();
  expect(Object.values(await s.owners())).toEqual(["pat", "pat", "pat", "pat", "pat"]);
  expect(await s.removedRow()).toEqual({ userId: "pat" });
});

test("the recipient keeps a role other than Read-only, and isn't the person removed: else nothing changes", async () => {
  const s = await setup();
  for (const to of ["rea", "pat", "nobody"])
    await expect(s.remove({ to })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("Read-only") });
  expect(Object.values(await s.owners())).toEqual(["pat", "pat", "pat", "pat", "pat"]);
  expect(await s.owner.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "pat"))).toHaveLength(1);
});

test("removed from the organization, they hand over in every workspace, to someone in each", async () => {
  const s = await setup();
  const { b } = await secondWorkspace(s.owner);
  await s.owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  const headers = new Headers([...s.owner.headers, [ORGANIZATION_HEADER, s.owner.organizationId]]);
  const removeMember = (items: unknown) => call(router.organization.removeMember, { userId: "pat", items } as never, { context: { ...s.owner, headers } });
  // Sam isn't in the second workspace.
  await expect(removeMember({ to: "sam" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await s.owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "sam", role: "member" });
  const { harnessId } = await harnessIn(s.owner.db, b.workspaceId, s.owner.ownerId);
  const there = await call(router.agents.create, { name: "Pat's other", harnessId, systemPrompt: "" }, { context: { ...s.owner, ...b } });
  await s.owner.db.update(agents).set({ ownerId: "pat" }).where(eq(agents.id, there.id));
  expect(await removeMember({ to: "sam" })).toEqual({ removed: true, left: NONE_LEFT });
  expect((await s.owner.db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, there.id)))[0]!.ownerId).toBe("sam");
  expect(Object.values(await s.owners())).toEqual(["sam", "sam", "sam", "sam", "sam"]);
  const rows = await s.owner.db
    .select({ workspaceId: audit.workspaceId, details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "workspace.organizationMemberRemoved")));
  expect(rows.map((r) => [r.workspaceId, (r.details as { agents?: number }).agents]).sort()).toEqual(
    [
      [s.owner.workspaceId, 2],
      ["ws_b", 1],
    ].sort(),
  );
});

test("made Read-only, they hand over what they own there as when removed; a role that keeps them working asks nothing", async () => {
  const s = await setup();
  const headers = new Headers([...s.owner.headers, [ORGANIZATION_HEADER, s.owner.organizationId]]);
  const assign = (role: string, items?: unknown) =>
    call(router.organization.assign, { userId: "pat", workspaceId: s.owner.workspaceId, role, ...(items ? { items } : {}) } as never, {
      context: { ...s.owner, headers },
    });
  await assign("manager", { to: "sam" });
  expect(Object.values(await s.owners())).toEqual(["pat", "pat", "pat", "pat", "pat"]);
  await assign("reader", { to: "sam" });
  expect(Object.values(await s.owners())).toEqual(["sam", "sam", "sam", "sam", "sam"]);
  const [row] = await s.owner.db
    .select()
    .from(audit)
    .where(
      and(
        eq(audit.action, "workspace.memberAssigned"),
        eq(audit.details, {
          userId: "pat",
          role: "reader",
          handOver: "to",
          to: "sam",
          agents: 2,
          triggers: 3,
          schedules: 0,
          pages: 0,
          deletedAgents: 0,
          deletedTriggers: 0,
          deletedPages: 0,
          leftAgents: 0,
          leftTriggers: 0,
          leftSchedules: 0,
          leftPages: 0,
          leftPrivateAgents: 0,
          leftPrivateTriggers: 0,
          leftPrivatePages: 0,
          workflows: 0,
          deletedWorkflows: 0,
          leftWorkflows: 0,
          leftPrivateWorkflows: 0,
          leftCustomAgents: 0,
          leftCustomTriggers: 0,
          leftCustomPages: 0,
          leftCustomWorkflows: 0,
        }),
      ),
    );
  expect(row).toBeDefined();
});

/** Sam, a member, given People by the built-in Members team, without Oversee unless named. */
async function samHasPeople(s: Awaited<ReturnType<typeof setup>>, also: "oversee"[] = []) {
  await ensureBuiltinTeams(s.owner.db, s.owner.workspaceId);
  const [members] = await s.owner.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, s.owner.workspaceId), eq(teams.builtin, "members")));
  await s.owner.db.insert(teamPermissions).values(["people" as const, ...also].map((permission) => ({ teamId: members!.id, permission })));
  return (items: unknown) =>
    call(router.workspace.removePerson, { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "pat", items } as never, {
      context: s.sam,
    });
}

test("someone with People but not Oversee removes them all the same: the Workspace items go, the private ones stay closed, counted", async () => {
  const s = await setup();
  const remove = await samHasPeople(s);
  expect(await remove({ deletePrivate: true })).toEqual({
    removed: true,
    left: {
      private: { agents: 1, triggers: 2, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 0, triggers: 0, schedules: 0, pages: 0, workflows: 0 },
    },
  });
  expect(await s.owners()).toEqual({
    [s.open.id]: "sam",
    [s.mine.id]: "pat",
    [s.triggered.open.id]: "sam",
    [s.triggered.mine.id]: "pat",
    [s.triggered.aside.id]: "pat",
  });
  expect(await s.removedRow()).toMatchObject({ handOver: "delete", to: "sam", deletedAgents: 0, deletedTriggers: 0, leftAgents: 1, leftTriggers: 2 });
  expect(await s.owner.db.select().from(teamMembers).where(eq(teamMembers.userId, "pat"))).toEqual([]);
});

test("whoever oversees may take them themselves: a private trigger comes without what it took for its former owner", async () => {
  const s = await setup();
  await s.owner.db
    .update(triggers)
    .set({ webhookFiltered: { push: { count: 2, at: new Date().toISOString() } } })
    .where(eq(triggers.id, s.triggered.aside.id));
  await s.owner.db
    .insert(pollItems)
    .values({ id: "item_1", triggerId: s.triggered.aside.id, itemId: "mail_1", content: "Pat's letter", firstSeen: new Date(), status: "deferred" });
  expect(await s.remove({ to: s.owner.ownerId })).toEqual({ removed: true, left: NONE_LEFT });
  expect(new Set(Object.values(await s.owners()))).toEqual(new Set([s.owner.ownerId]));
  const [aside] = await s.owner.db.select().from(triggers).where(eq(triggers.id, s.triggered.aside.id));
  expect(aside).toMatchObject({ access: "private", workspaceKey: true, webhookFiltered: {} });
  expect(await s.owner.db.select({ status: pollItems.status, content: pollItems.content }).from(pollItems).where(eq(pollItems.id, "item_1"))).toEqual([
    { status: "baseline", content: "" },
  ]);
});

test("an item naming a table only managers open is handed over only by a manager: else it stays the person's, counted left", async () => {
  const s = await setup();
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: s.owner });
  await s.owner.db.insert(agentTables).values({ agentId: s.open.id, tableId: salaries.id });
  const remove = await samHasPeople(s);
  // Its trigger names no table, but goes with its agent's: both stay.
  expect(await remove({ to: "sam" })).toEqual({
    removed: true,
    left: {
      private: { agents: 1, triggers: 2, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 1, triggers: 1, schedules: 0, pages: 0, workflows: 0 },
    },
  });
  expect((await s.owners())[s.open.id]).toBe("pat");
});

test("a built page whose powers name a managers-only table stays the person's when its remover isn't a manager, handed over or deleted", async () => {
  for (const items of [{ to: "sam" }, { deletePrivate: true }]) {
    const s = await setup();
    const salaries = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
    await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: s.owner });
    await s.owner.db.insert(pages).values({ id: "page_built", workspaceId: s.owner.workspaceId, ownerId: "pat", title: "Pay", access: "private" });
    await s.owner.db.insert(pageVersions).values({ pageId: "page_built", version: 1, code: "", powers: { read: [salaries.id] } });
    const remove = await samHasPeople(s, ["oversee"]);
    expect(await remove(items)).toMatchObject({ left: { restricted: { pages: 1 } } });
    expect(await s.owner.db.select({ ownerId: pages.ownerId }).from(pages)).toEqual([{ ownerId: "pat" }]);
  }
});

test("someone who oversees but isn't a manager: a private item naming a managers-only table stays for that table, not for being private", async () => {
  const s = await setup();
  const salaries = await call(router.tables.create, { name: "Salaries" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: salaries.id, managersOnly: true }, { context: s.owner });
  await s.owner.db.insert(agentTables).values({ agentId: s.mine.id, tableId: salaries.id });
  const remove = await samHasPeople(s, ["oversee"]);
  expect(await remove({ to: "sam" })).toEqual({
    removed: true,
    left: {
      private: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      custom: { agents: 0, triggers: 0, pages: 0, workflows: 0 },
      restricted: { agents: 1, triggers: 1, schedules: 0, pages: 0, workflows: 0 },
    },
  });
  expect((await s.owners())[s.mine.id]).toBe("pat");
});

test("a Workspace poll of the person's own account, handed over: what waits from it is refused, and it starts from the present", async () => {
  const s = await calling();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  await s.update(s.pat, id, { rateCap: 1 });
  const tick = async () => {
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  };
  await tick();
  s.mailbox.push({ id: "m1" }, { id: "m2" });
  await tick();
  expect(await s.itemsOf(id)).toEqual({ m1: "started", m2: "deferred" });
  const at = s.time.now().toISOString();
  await s.db
    .update(triggers)
    .set({ pollCursor: { lastPoll: at, startedAt: at, token: "next" } })
    .where(eq(triggers.id, id));
  const where = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "pat", items: { to: "sam" } };
  await call(router.workspace.removePerson, where, { context: s.owner });
  expect(await s.itemsOf(id)).toEqual({ m1: "started", m2: "refused" });
  expect(await s.row(id)).toMatchObject({ ownerId: "sam", access: "workspace", workspaceKey: true, pollCursor: null, lastCheckedAt: null });
});

test("before the question, what the person owns, by kind: counts alone, and whether the caller may touch the private ones", async () => {
  const s = await setup();
  // A mark of an opening it once had is no need of an account now: it uses no tool of private accounts.
  await s.owner.db.update(triggers).set({ privateOpenedBy: "pat" }).where(eq(triggers.id, s.triggered.open.id));
  const chat = { workspaceId: s.owner.workspaceId, ownerId: "pat", source: "workflow" as const, version: 1, status: "running" as const };
  await s.owner.db.insert(runs).values([
    { ...chat, id: "chat_1", conversationId: "chat_1" },
    { ...chat, id: "chat_2", conversationId: "chat_2", sharedAt: new Date() },
  ]);
  const owned = {
    agents: { workspace: 1, private: 1, custom: 0 },
    triggers: { workspace: 1, private: 2, custom: 0 },
    schedules: 0,
    pages: { workspace: 0, private: 0, custom: 0 },
    waiting: { workspace: 0, private: 0, custom: 0 },
    workflows: { workspace: 0, private: 0, custom: 0 },
    conversations: 1,
    runners: 0,
    harnesses: 0,
  };
  const where = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "pat" };
  expect(await call(router.workspace.ownedBy, where, { context: s.owner })).toEqual({ ...owned, oversees: true });
  await expect(call(router.workspace.ownedBy, where, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await samHasPeople(s);
  expect(await call(router.workspace.ownedBy, where, { context: s.sam })).toEqual({ ...owned, oversees: false });
  // Only of someone they may remove: not a manager.
  await personContext(s.owner, "mia", "manager");
  await expect(call(router.workspace.ownedBy, { ...where, userId: "mia" }, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const headers = new Headers([...s.owner.headers, [ORGANIZATION_HEADER, s.owner.organizationId]]);
  expect(await call(router.organization.ownedBy, { userId: "pat" }, { context: { ...s.owner, headers } })).toEqual({
    ...owned,
    workspaces: 1,
    oversees: true,
  });
});

test("a trigger that reads the person's own account is counted as waiting for its new owner's", async () => {
  const s = await calling();
  await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  await s.make(s.pat, s.poll("mail"), { access: "private" });
  const where = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId };
  expect(await call(router.workspace.ownedBy, { ...where, userId: "pat" }, { context: s.owner })).toMatchObject({
    waiting: { workspace: 1, private: 1, custom: 0 },
  });
  // Someone without Oversee isn't told which private triggers need an account.
  await samHasPeople(s as never);
  expect(await call(router.workspace.ownedBy, { ...where, userId: "pat" }, { context: s.sam })).toMatchObject({
    waiting: { workspace: 1, private: 0, custom: 0 },
  });
});

test("a removed person's pages go as their agents do: the Workspace ones to whoever takes them, the Private ones by whoever oversees them", async () => {
  const pagesOf = async (s: Awaited<ReturnType<typeof setup>>) => {
    const { db, workspaceId } = s.owner;
    await db.insert(pages).values([
      { id: "page_open", workspaceId, ownerId: "pat", title: "Open", access: "workspace" },
      { id: "page_mine", workspaceId, ownerId: "pat", title: "Mine", access: "private" },
    ]);
    await db.insert(accessGrants).values({ id: "grant_mine", workspaceId, itemType: "page", itemId: "page_mine", userId: "sam", level: "view" });
    return async () => Object.fromEntries((await db.select({ id: pages.id, ownerId: pages.ownerId }).from(pages)).map((p) => [p.id, p.ownerId]));
  };
  // Handed over by whoever oversees: both, as they are.
  let s = await setup();
  let owners = await pagesOf(s);
  const where = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "pat" };
  expect(await call(router.workspace.ownedBy, where, { context: s.owner })).toMatchObject({ pages: { workspace: 1, private: 1, custom: 0 } });
  await s.remove({ to: "sam" });
  expect(await owners()).toEqual({ page_open: "sam", page_mine: "sam" });
  expect(await s.removedRow()).toMatchObject({ pages: 2, deletedPages: 0, leftPages: 0 });
  // The Private ones deleted, with their lists: the others the remover's.
  s = await setup();
  owners = await pagesOf(s);
  await s.remove({ deletePrivate: true });
  expect(await owners()).toEqual({ page_open: s.owner.ownerId });
  expect(await s.owner.db.select().from(accessGrants)).toEqual([]);
  expect(await s.removedRow()).toMatchObject({ pages: 1, deletedPages: 1 });
  // Without Oversee: the Private one stays, closed, counted.
  s = await setup();
  owners = await pagesOf(s);
  const remove = await samHasPeople(s);
  expect(await remove({ deletePrivate: true })).toMatchObject({ left: { private: { pages: 1 }, restricted: { pages: 0 } } });
  expect(await owners()).toEqual({ page_open: "sam", page_mine: "pat" });
});

test("a removed person's Private runners are unpaired and their Private harnesses go, a key an agent still names erased; their Workspace runner stays", async () => {
  const s = await setup();
  const { db, workspaceId, organizationId } = s.owner;
  const { runnerId, harnessId } = await harnessIn(db, workspaceId, "pat", "harness_pat");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const key = (id: string) =>
    ({ id, workspaceId, ownerId: "pat", name: id, type: "cloud", kind: "anthropic", model: "m", apiKeySealed: "sealed", access: "private" }) as never;
  await db.insert(harnesses).values([key("harness_unused"), key("harness_named")]);
  // Pat's agents name two of them: their harness stays for whoever takes the agent, without a key.
  await db.update(agents).set({ harnessId }).where(eq(agents.id, s.mine.id));
  await db.update(agents).set({ harnessId: "harness_named" }).where(eq(agents.id, s.open.id));
  await db.insert(runners).values({ id: "runner_shared", workspaceId, ownerId: "pat", name: "Shared" });
  const where = { organizationId, workspaceId, userId: "pat" };
  expect(await call(router.workspace.ownedBy, where, { context: s.owner })).toMatchObject({ runners: 1, harnesses: 3 });

  await s.remove({ to: "sam" });
  const live = await db
    .select({ id: runners.id, revoked: runners.revokedAt, token: runners.tokenHash })
    .from(runners)
    .where(eq(runners.workspaceId, workspaceId));
  expect(live.find((r) => r.id === runnerId)).toMatchObject({ revoked: expect.any(Date), token: null });
  expect(live.find((r) => r.id === "runner_shared")).toMatchObject({ revoked: null });
  const left = await db.select({ id: harnesses.id, key: harnesses.apiKeySealed }).from(harnesses).where(eq(harnesses.ownerId, "pat"));
  expect(left.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: "harness_named", key: null },
    { id: harnessId, key: null },
  ]);
  const rows = await db
    .select({ action: audit.action, details: audit.details })
    .from(audit)
    .where(inArray(audit.action, ["workspace.runnerRevoked", "harness.deleted", "harness.updated"]));
  expect(rows).toEqual(
    expect.arrayContaining([
      { action: "workspace.runnerRevoked", details: { runnerId } },
      { action: "harness.deleted", details: { harnessName: "harness_unused", harnessKind: "anthropic", access: "private", userId: "pat" } },
      { action: "harness.updated", details: { harnessKind: "anthropic", apiKey: "changed" } },
    ]),
  );
  expect(rows).toHaveLength(3);
});

test("someone made Read-only keeps their Private runners and harnesses, which serve none of their work until the role comes back", async () => {
  const s = await setup();
  const { db, workspaceId } = s.owner;
  const { runnerId, harnessId } = await harnessIn(db, workspaceId, "pat", "harness_pat");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const next = { triggerId: s.triggered.mine.id, ownerId: "pat", workspaceId } as never;
  expect(await servedFor(db, next)).toBe("pat");
  // Still working in another workspace changes nothing here.
  const { a } = await secondWorkspace(s.owner);
  await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  await call(router.workspace.setRole, { userId: "pat", role: "reader" }, { context: a });
  expect(await servedFor(db, next)).toBeNull();
  expect(await db.select({ revoked: runners.revokedAt }).from(runners).where(eq(runners.id, runnerId))).toEqual([{ revoked: null }]);
  expect(await db.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.id, harnessId))).toEqual([{ id: harnessId }]);
  await call(router.workspace.setRole, { userId: "pat", role: "member" }, { context: a });
  expect(await servedFor(db, next)).toBe("pat");
});

/** Pat's private agent and a page of theirs put on a list naming Sam (Custom), set here as `access.set` writes them. */
async function listed(s: Awaited<ReturnType<typeof setup>>) {
  const { db, workspaceId } = s.owner;
  await db.update(agents).set({ access: "custom" }).where(eq(agents.id, s.mine.id));
  await db.insert(pages).values({ id: "page_listed", workspaceId, ownerId: "pat", title: "Plan", access: "custom" });
  await db.insert(accessGrants).values([
    { id: "grant_agent", workspaceId, itemType: "agent", itemId: s.mine.id, userId: "sam", level: "view" },
    { id: "grant_page", workspaceId, itemType: "page", itemId: "page_listed", userId: "sam", level: "view" },
  ]);
  const page = async () => (await db.select({ ownerId: pages.ownerId }).from(pages).where(eq(pages.id, "page_listed")))[0]?.ownerId;
  const grants = async () =>
    (await db.select({ id: accessGrants.id }).from(accessGrants).where(eq(accessGrants.workspaceId, workspaceId))).map((g) => g.id).sort();
  return { page, grants };
}

test("deleting the private items, the remover takes the Custom ones with their lists: none stays with someone who has left", async () => {
  const s = await setup();
  const l = await listed(s);
  const where = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId, userId: "pat" };
  // Asked first, they are counted apart from the private ones, which alone are deleted.
  expect(await call(router.workspace.ownedBy, where, { context: s.owner })).toMatchObject({
    agents: { workspace: 1, private: 0, custom: 1 },
    pages: { workspace: 0, private: 0, custom: 1 },
  });
  expect(await s.remove({ deletePrivate: true })).toEqual({ removed: true, left: NONE_LEFT });
  const me = s.owner.ownerId;
  // The Custom agent is the remover's; the private triggers, the one on it too, are deleted.
  expect(await s.owners()).toEqual({ [s.open.id]: me, [s.mine.id]: me, [s.triggered.open.id]: me });
  expect(await l.page()).toBe(me);
  expect(await l.grants()).toEqual(["grant_agent", "grant_page"]);
  expect(await s.removedRow()).toMatchObject({
    handOver: "delete",
    deletedAgents: 0,
    deletedTriggers: 2,
    agents: 2,
    pages: 1,
    leftCustomAgents: 0,
    leftCustomPages: 0,
    leftCustomWorkflows: 0,
  });
});

test("a Custom workflow goes as a Custom agent does: to the remover with its list, deleting the private items; without Oversee it stays, counted apart", async () => {
  for (const oversees of [true, false]) {
    const s = await setup();
    const { db, workspaceId } = s.owner;
    const flow = await call(router.workflows.create, { name: "Close" }, { context: s.pat });
    await db.update(workflows).set({ access: "custom" }).where(eq(workflows.id, flow.id));
    await db.insert(accessGrants).values({ id: "grant_flow", workspaceId, itemType: "workflow", itemId: flow.id, userId: "sam", level: "view" });
    const removed = oversees ? await s.remove({ deletePrivate: true }) : await (await samHasPeople(s))({ deletePrivate: true });
    expect(removed).toMatchObject({ removed: true, left: { custom: { workflows: oversees ? 0 : 1 }, restricted: { workflows: 0 } } });
    const [row] = await db.select({ ownerId: workflows.ownerId }).from(workflows).where(eq(workflows.id, flow.id));
    expect(row!.ownerId, String(oversees)).toBe(oversees ? s.owner.ownerId : "pat");
    expect(await db.select({ id: accessGrants.id }).from(accessGrants).where(eq(accessGrants.itemId, flow.id))).toEqual([{ id: "grant_flow" }]);
  }
});

test("without Oversee, a Custom item stays with its list, counted apart from the private ones and from those a table keeps", async () => {
  const s = await setup();
  const l = await listed(s);
  const remove = await samHasPeople(s);
  expect(await remove({ deletePrivate: true })).toEqual({
    removed: true,
    left: {
      // Its private triggers, the one on the Custom agent too, stay closed.
      private: { agents: 0, triggers: 2, pages: 0, workflows: 0 },
      custom: { agents: 1, triggers: 0, pages: 1, workflows: 0 },
      restricted: { agents: 0, triggers: 0, schedules: 0, pages: 0, workflows: 0 },
    },
  });
  expect(await l.page()).toBe("pat");
  expect(await l.grants()).toEqual(["grant_agent", "grant_page"]);
  expect(await s.removedRow()).toMatchObject({ leftCustomAgents: 1, leftCustomPages: 1, leftPrivateTriggers: 2 });
});
