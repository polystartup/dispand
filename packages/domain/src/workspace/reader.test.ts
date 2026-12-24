import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { escalationRights } from "../agents/escalations.ts";
import { agentEscalations, agents, connectorGrants, runners, subscriptionEnrollments, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { buildPage } from "../pages/build.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { accessibleWorkspaces } from "./access.ts";
import { authorize, authorizeReading, hasRole, isManager, manages } from "./authorize.ts";

// A reader ("Read-only") opens tables, the files of their cells and built pages, and nothing else.

const missing = { code: "NOT_FOUND", data: { key: "workspace.membershipNotFound" } };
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
    () => call(router.workspace.people, { organizationId, workspaceId }, { context: rae }),
    () => call(router.workspace.invite, { organizationId, workspaceId, email: "x@example.com", role: "reader" }, { context: rae }),
  ];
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
  // The former owner keeps only what their own role gives: a reader's gives none.
  await enrolled(owner, owner.ownerId);
  await db.insert(workspaceMembers).values({ workspaceId, userId: owner.ownerId, role: "reader" });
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
