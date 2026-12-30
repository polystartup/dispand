import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { escalationRights } from "../agents/escalations.ts";
import { openAttachment } from "../data/files.ts";
import {
  agentEscalations,
  agents,
  audit,
  connectorGrants,
  rows as rowsTable,
  runners,
  subscriptionEnrollments,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { buildPage } from "../pages/build.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { accessibleWorkspaces } from "./access.ts";
import { authorize, authorizeReading, hasRole, isManager, manages } from "./authorize.ts";

// A reader ("Read-only") opens tables, the files of their cells and built pages, and their own access tokens, and nothing else.

const missing = { code: "NOT_FOUND", data: { key: "workspace.membershipNotFound" } };
const readOnly = { code: "FORBIDDEN", data: { key: "workspace.readOnly" } };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

/** The owner's requests in their organization. */
const orgOf = (owner: Awaited<ReturnType<typeof ownerContext>>) => ({
  ...owner,
  headers: new Headers({ cookie: owner.headers.get("cookie")!, "dispand-organization": owner.organizationId }),
});

/** The owner's workspace with an agent, a table with a row and its file, a page the agent built, and Rae, a reader. */
async function setup() {
  const owner = await ownerContext();
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const agent = await call(router.agents.create, { name: "Books agent", harnessId, systemPrompt: "" }, { context: owner });
  const table = await call(router.tables.create, { name: "Books" }, { context: owner });
  const nameField = table.fields[0]!.id;
  const scans = await call(router.fields.create, { tableId: table.id, name: "Scans", type: "attachment" }, { context: owner });
  const file = await call(router.files.upload, { tableId: table.id, file: new File([PNG], "scan.png") }, { context: owner });
  const row = await call(router.rows.create, { tableId: table.id, values: { [nameField]: "March", [scans.id]: [file.id] } }, { context: owner });
  const page = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Books page",
      code: "<p>Books</p>",
      powers: { read: [table.id], changeRows: [table.id] },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const rae = await personContext(owner, "rae", "reader");
  return { owner, rae, agent, table, nameField, file, row, page };
}

test("a reader has no role by default, only when asked as a reader; the organization's owner keeps theirs", async () => {
  const { owner, rae } = await setup();
  const { db, organizationId, workspaceId } = owner;
  const holds = async (id: string, condition: typeof hasRole | typeof isManager) =>
    (
      await db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(condition(db, id, workspaceId))
    ).length === 1;
  expect(await authorize(db, "rae", organizationId, workspaceId)).toBeNull();
  expect(await authorizeReading(db, "rae", organizationId, workspaceId)).toBe("reader");
  expect(await manages(db, workspaceId, "rae")).toBe(false);
  expect(await holds("rae", hasRole)).toBe(false);
  expect(await holds("rae", isManager)).toBe(false);
  expect(await accessibleWorkspaces({ db, ownerId: "rae" })).toEqual([]);
  // A leftover reader row takes nothing from the owner.
  await db.insert(workspaceMembers).values({ workspaceId, userId: owner.ownerId, role: "reader" });
  expect(await authorize(db, owner.ownerId, organizationId, workspaceId)).toBe("owner");
  expect(await holds(owner.ownerId, hasRole)).toBe(true);
  expect(await accessibleWorkspaces({ db, ownerId: owner.ownerId })).toEqual([{ id: workspaceId }]);
  // The switcher lists the workspace, with the role.
  expect(await call(router.workspace.mine, undefined, { context: rae })).toEqual([expect.objectContaining({ workspaceId, role: "reader" })]);
  expect(await call(router.workspace.managed, undefined, { context: rae })).toEqual([]);
});

test("a reader is refused what members and managers do, and reads no run, agent, person or setting", async () => {
  const { owner, rae, agent, table, nameField, row, page } = await setup();
  const { organizationId, workspaceId } = owner;
  const refused = [
    () => call(router.agents.list, undefined, { context: rae }),
    () => call(router.agents.get, { id: agent.id }, { context: rae }),
    () => call(router.runs.conversations, {}, { context: rae }),
    () => call(router.questions.list, { status: "all" }, { context: rae }),
    () => call(router.pages.versions, { id: page.id }, { context: rae }),
    () => call(router.pages.setPinned, { id: page.id, pinned: true }, { context: rae }),
    () => call(router.pages.delete, { id: page.id }, { context: rae }),
    () => call(router.tables.create, { name: "Mine" }, { context: rae }),
    () => call(router.rows.create, { tableId: table.id, values: {} }, { context: rae }),
    () => call(router.rows.update, { id: row.id, values: { [nameField]: "April" } }, { context: rae }),
    () => call(router.rows.delete, { ids: [row.id] }, { context: rae }),
    () => call(router.files.upload, { tableId: table.id, file: new File([PNG], "x.png") }, { context: rae }),
    () => call(router.connectedApps.list, undefined, { context: rae }),
    () => call(router.accessTokens.create, { name: "Export", days: 30, groups: ["jobs"] }, { context: rae }),
    // A manager's procedure.
    () => call(router.workspace.rename, { name: "Mine" }, { context: rae }),
  ];
  for (const attempt of refused) await expect(attempt(), String(attempt)).rejects.toMatchObject(readOnly);
  // The workspace's directory has its own check, for its managers: to anyone else, it isn't there.
  const directory = [
    () => call(router.workspace.people, { organizationId, workspaceId }, { context: rae }),
    () => call(router.workspace.invite, { organizationId, workspaceId, email: "x@example.com", role: "reader" }, { context: rae }),
  ];
  for (const attempt of directory) await expect(attempt(), String(attempt)).rejects.toMatchObject(missing);
  // Someone outside the workspace is told nothing of it.
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "rae"));
  for (const attempt of refused) await expect(attempt(), String(attempt)).rejects.toMatchObject(missing);
});

test("a reader is no one an agent may ask", async () => {
  const { owner, agent } = await setup();
  await owner.db.update(user).set({ description: "Knows the books." }).where(eq(user.id, "rae"));
  expect((await call(router.agents.people, undefined, { context: owner })).map((p) => p.id)).toEqual([owner.ownerId]);
  // Every member with a profile (auto), and those a person picked.
  await owner.db.update(agents).set({ escalateMode: "auto" }).where(eq(agents.id, agent.id));
  expect(await escalationRights(owner.db, agent.id)).toEqual([]);
  await owner.db.insert(agentEscalations).values({ agentId: agent.id, userId: "rae" });
  await owner.db.update(agents).set({ escalateMode: "whitelist" }).where(eq(agents.id, agent.id));
  expect(await escalationRights(owner.db, agent.id)).toEqual([]);
});

test("a reader reads a table, its rows, a row and a cell's file, and hears of their changes until the role goes", async () => {
  const { owner, rae, table, nameField, file, row } = await setup();
  expect(await call(router.tables.list, undefined, { context: rae })).toEqual([expect.objectContaining({ id: table.id, rowCount: 1 })]);
  expect(await call(router.tables.get, { id: table.id }, { context: rae })).toMatchObject({ name: "Books" });
  const list = await call(router.rows.list, { tableId: table.id }, { context: rae });
  expect(list).toMatchObject({ total: 1, rows: [{ id: row.id, values: { [nameField]: "March" } }] });
  expect(Object.keys(list.attachments)).toEqual([file.id]);
  expect(await call(router.rows.get, { id: row.id }, { context: rae })).toMatchObject({ id: row.id });
  expect(await call(router.rows.summary, { tableId: table.id, measure: { op: "count" } }, { context: rae })).toMatchObject({ value: "1", rows: 1 });
  const opened = await openAttachment(owner.db, owner.files, "rae", file.id);
  expect(new Uint8Array(await new Response(opened!.body).arrayBuffer())).toEqual(PNG);

  const abort = new AbortController();
  const stream = await call(router.rows.stream, { tableIds: [table.id] }, { context: rae, signal: abort.signal });
  try {
    const next = stream.next();
    // Subscribed on its first read: a change published until it is heard.
    const publishing = setInterval(() => owner.dataEvents.publish({ type: "rows", tableId: table.id, rowIds: [row.id] }), 5);
    try {
      expect((await next).value).toEqual({ type: "rows", tableId: table.id, rowIds: [row.id] });
    } finally {
      clearInterval(publishing);
    }
    await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "rae"));
    owner.dataEvents.publish({ type: "rows", tableId: table.id, rowIds: [row.id] });
    await expect(
      (async () => {
        for (;;) if ((await stream.next()).done) return;
      })(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    abort.abort();
    await stream.return?.(undefined);
  }
  expect(await openAttachment(owner.db, owner.files, "rae", file.id)).toBeNull();
});

test("a reader opens no file attached in a chat", async () => {
  const { owner, rae } = await setup();
  const held = await call(router.files.hold, { file: new File([PNG], "chat.png") }, { context: owner });
  expect(await openAttachment(owner.db, owner.files, rae.ownerId, held.id)).toBeNull();
  // Nor one they uploaded themselves while they were a member.
  const pat = await personContext(owner, "pat", "member");
  const own = await call(router.files.hold, { file: new File([PNG], "mine.png") }, { context: pat });
  const opened = await openAttachment(owner.db, owner.files, "pat", own.id);
  expect(new Uint8Array(await new Response(opened!.body).arrayBuffer())).toEqual(PNG);
  await owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "pat"));
  expect(await openAttachment(owner.db, owner.files, "pat", own.id)).toBeNull();
});

test("a reader opens the built pages, told nothing of the agent; a page reads for them and changes nothing", async () => {
  const { owner, rae, agent, table, nameField, row, page } = await setup();
  const own = await call(router.pages.create, { title: "Widgets" }, { context: owner });
  const listed = await call(router.pages.list, undefined, { context: rae });
  expect(listed).toEqual([
    { id: page.id, title: "Books page", access: "workspace", built: true, builtBy: null, builtById: null, edits: false, pinnedAt: null },
  ]);
  const opened = await call(router.pages.get, { id: page.id }, { context: rae });
  expect(opened).toMatchObject({ title: "Books page", built: { version: 1, code: "<p>Books</p>" }, widgets: [] });
  expect(JSON.stringify([listed, opened])).not.toContain(agent.id);
  await expect(call(router.pages.get, { id: own.id }, { context: rae })).rejects.toMatchObject({ code: "NOT_FOUND" });

  const use = (name: string, input: Record<string, unknown>) => call(router.pages.use, { id: page.id, version: 1, call: name, input }, { context: rae });
  expect(await use("rows_list", { tableId: table.id })).toMatchObject({ total: 1 });
  await expect(use("rows_update", { id: row.id, values: { [nameField]: "April" } })).rejects.toMatchObject(readOnly);
  expect((await owner.db.select().from(rowsTable).where(eq(rowsTable.id, row.id)))[0]!.values[nameField]).toBe("March");
  expect(await owner.db.select({ result: audit.result }).from(audit).where(eq(audit.action, "page.used"))).toEqual([{ result: "refused" }]);
});

test("a member made a reader no longer opens the widget pages they made", async () => {
  const { owner } = await setup();
  const pat = await personContext(owner, "pat", "member");
  const own = await call(router.pages.create, { title: "Books of mine" }, { context: pat });
  await call(router.organization.assign, { userId: "pat", workspaceId: owner.workspaceId, role: "reader" }, { context: orgOf(owner) });
  expect((await call(router.pages.list, undefined, { context: pat })).map((p) => p.title)).toEqual(["Books page"]);
  await expect(call(router.pages.get, { id: own.id }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await call(router.search.resources, { query: "books" }, { context: pat })).pages.map((p) => p.name)).toEqual(["Books page"]);
});

test("a reader's search finds built pages and tables, and nothing else", async () => {
  const { owner, rae, table, page } = await setup();
  await call(router.workflows.create, { name: "Books flow" }, { context: owner });
  await call(router.fields.create, { tableId: table.id, name: "Books field", type: "text" }, { context: owner });
  const entry = { path: "books.md", type: "fact" as const, name: "Books fact", description: "Ledger", body: "Closed monthly." };
  await call(router.memories.write, { where: { scope: "workspace" }, entry }, { context: owner });
  const { pages, tables, ...others } = await call(router.search.resources, { query: "books" }, { context: rae });
  expect(pages).toEqual([{ id: page.id, name: "Books page" }]);
  expect(tables).toEqual([{ id: table.id, name: "Books" }]);
  expect(Object.values(others).flat()).toEqual([]);
  // What a member finds with the same words.
  const found = await call(router.search.resources, { query: "books" }, { context: owner });
  for (const group of ["agents", "workflows", "memories", "fields"] as const) expect(found[group], group).toHaveLength(1);
});

test("an invitation gives the reader role, to one workspace or several, and the owner changes a role to it", async () => {
  const { owner, rae } = await setup();
  const { b } = await secondWorkspace(owner);
  const pat = await personContext(owner, "pat", "member");
  const { organizationId, workspaceId } = owner;
  const roles = async (context: typeof pat) =>
    Object.fromEntries((await call(router.workspace.mine, undefined, { context })).map((w) => [w.workspaceId, w.role]));
  const one = await call(router.workspace.invite, { organizationId, workspaceId: b.workspaceId, email: "pat@example.com", role: "reader" }, { context: owner });
  expect(await call(router.workspace.invitation, { token: one.token }, { context: pat })).toMatchObject({ role: "reader" });
  await call(router.workspace.acceptInvitation, { token: one.token }, { context: pat });
  expect(await roles(pat)).toEqual({ [workspaceId]: "member", [b.workspaceId]: "reader" });
  const several = [{ workspaceId: b.workspaceId, role: "reader" as const }];
  const more = await call(router.organization.invite, { email: "rae@example.com", workspaces: several }, { context: orgOf(owner) });
  await call(router.workspace.acceptInvitation, { token: more.token }, { context: rae });
  expect(await roles(rae)).toEqual({ [workspaceId]: "reader", [b.workspaceId]: "reader" });
  await call(router.organization.assign, { userId: "pat", workspaceId, role: "reader" }, { context: orgOf(owner) });
  expect(await roles(pat)).toEqual({ [workspaceId]: "reader", [b.workspaceId]: "reader" });
  expect((await call(router.workspace.people, { organizationId, workspaceId }, { context: owner })).map((p) => [p.userId, p.role])).toContainEqual([
    "pat",
    "reader",
  ]);
});

/** A personal subscription `userId` holds on a runner of the workspace. */
async function enrolled(owner: Awaited<ReturnType<typeof ownerContext>>, userId: string) {
  const [runner] = await owner.db.select({ id: runners.id }).from(runners);
  await owner.db.insert(subscriptionEnrollments).values({
    id: `enr_${userId}`,
    workspaceId: owner.workspaceId,
    userId,
    runnerId: runner!.id,
    harness: "claude-code",
    identity: `identity-${userId}`,
  });
}

test("someone who becomes a reader loses the personal subscriptions they held there, by a changed role or a transfer", async () => {
  const { owner } = await setup();
  const { db, workspaceId } = owner;
  await personContext(owner, "pat", "manager");
  const held = async () => (await db.select({ userId: subscriptionEnrollments.userId }).from(subscriptionEnrollments)).map((e) => e.userId);
  await enrolled(owner, "pat");
  await call(router.organization.assign, { userId: "pat", workspaceId, role: "member" }, { context: orgOf(owner) });
  expect(await held()).toEqual(["pat"]);
  await call(router.organization.assign, { userId: "pat", workspaceId, role: "reader" }, { context: orgOf(owner) });
  expect(await held()).toEqual([]);
  // The owner stays one whatever role they are given, and keeps theirs.
  await enrolled(owner, owner.ownerId);
  await call(router.organization.assign, { userId: owner.ownerId, workspaceId, role: "reader" }, { context: orgOf(owner) });
  expect(await held()).toEqual([owner.ownerId]);
  // The former owner keeps only what their own role gives: a reader's gives none.
  await call(router.organization.transferOwnership, { userId: "pat" }, { context: orgOf(owner) });
  expect(await held()).toEqual([]);
});

test("a connection someone holds in a workspace where they became a reader is neither listed nor theirs to end from another one", async () => {
  const { owner, rae } = await setup();
  const { b } = await secondWorkspace(owner);
  await owner.db.insert(workspaceMembers).values({ workspaceId: b.workspaceId, userId: "rae", role: "member" });
  await owner.db.insert(connectorGrants).values({
    id: "g_rae",
    userId: "rae",
    organizationId: owner.organizationId,
    workspaceId: owner.workspaceId,
    clientId: "https://client.example/doc.json",
    label: "Client",
  });
  const inB = { ...rae, headers: new Headers(b.headers) };
  inB.headers.set("cookie", rae.headers.get("cookie")!);
  expect((await call(router.connectedApps.list, undefined, { context: inB })).mine).toEqual([]);
  await expect(call(router.connectedApps.disconnect, { grantId: "g_rae" }, { context: inB })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a Job comes through the reader gate as a member, even once the person behind it is a reader", async () => {
  const { owner, agent } = await setup();
  const pat = await personContext(owner, "pat", "member");
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: pat },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: pat });
  await owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "pat"));
  const job = { ...pat, headers: new Headers(), job: { runId, ownerId: "pat", workspaceId: owner.workspaceId, agentId: agent.id } };
  expect((await call(router.pages.list, undefined, { context: job })).map((p) => p.builtById)).toEqual([agent.id]);
});
