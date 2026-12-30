import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "@orpc/server";
import { asc, eq, like } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { accessGrants, audit, organizationMembers, organizations, teamMembers, teams, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { settled, waitingSessions } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ORGANIZATION_HEADER } from "./authorize.ts";
import { holdPeople } from "./teams.ts";

type Person = Awaited<ReturnType<typeof ownerContext>>;

/** The owner (Ada, with no `workspace_members` row), Mia who manages the workspace, and Lea and Sam, members of it. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  await personContext(owner, "sam", "member");
  const { db, organizationId, workspaceId } = owner;
  const as = {
    list: (context: Person = lea) => call(router.workspace.teams, undefined, { context }),
    create: (input: { name: string; description?: string; people: string[] }, context: Person = mia) => call(router.workspace.createTeam, input, { context }),
    update: (input: { id: string; name?: string; description?: string | null; add?: string[]; remove?: string[] }, context: Person = mia) =>
      call(router.workspace.updateTeam, input, { context }),
    remove: (id: string, context: Person = mia) => call(router.workspace.deleteTeam, { id }, { context }),
  };
  /** The owner's calls on the organization, which name it in their headers. */
  const org = { ...owner, headers: new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: organizationId }) };
  /** The people rows as stored, whatever a read shows. */
  const stored = async () => (await db.select({ userId: teamMembers.userId }).from(teamMembers).orderBy(asc(teamMembers.userId))).map((r) => r.userId);
  const rows = () =>
    db
      .select({ action: audit.action, resourceType: audit.resourceType, resourceId: audit.resourceId, actor: audit.actor, details: audit.details })
      .from(audit)
      .where(like(audit.action, "team.%"))
      .orderBy(asc(audit.id));
  return { owner, mia, lea, org, db, organizationId, workspaceId, ...as, stored, rows };
}

const forbidden = { code: "FORBIDDEN", data: { key: "workspace.managerOnly" } };

test("a member reads the workspace's teams, by name and without e-mails, and writes none", async () => {
  const s = await setup();
  const support = await s.create({ name: "  support ", description: "Answers customers", people: ["sam", "lea"] });
  const { id } = await s.create({ name: "Finance", people: [] });
  expect(await s.list()).toEqual([
    { id, name: "Finance", description: null, permissions: [], people: [] },
    {
      id: support.id,
      name: "support",
      description: "Answers customers",
      permissions: [],
      people: [
        { userId: "lea", name: "lea" },
        { userId: "sam", name: "sam" },
      ],
    },
  ]);
  await expect(s.create({ name: "Mine", people: [] }, s.lea)).rejects.toMatchObject(forbidden);
  await expect(s.update({ id, name: "Mine" }, s.lea)).rejects.toMatchObject(forbidden);
  await expect(s.remove(id, s.lea)).rejects.toMatchObject(forbidden);
  expect((await s.list()).map((t) => t.name)).toEqual(["Finance", "support"]);
});

test("a manager adds and removes people, renames, clears the description and deletes, each with its Audit row", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", description: "Answers customers", people: ["lea"] });
  await s.update({ id, add: ["sam", "lea"], remove: ["mia"] });
  await s.update({ id, name: "Care", remove: ["lea"] });
  await s.update({ id, description: null });
  // Nothing changes: no row.
  await s.update({ id, name: "Care", add: ["sam"], remove: ["lea"] });
  expect(await s.list()).toEqual([{ id, name: "Care", description: null, permissions: [], people: [{ userId: "sam", name: "sam" }] }]);
  await s.remove(id);
  expect(await s.list()).toEqual([]);
  expect(await s.stored()).toEqual([]);
  // Its people keep their access.
  expect(await s.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "sam"))).toHaveLength(1);
  const by = { actor: { type: "user", userId: "mia" }, resourceType: "team", resourceId: id };
  expect(await s.rows()).toEqual([
    { ...by, action: "team.created", details: { teamName: "Support", peopleAdded: 1, addedUserIds: ["lea"] } },
    { ...by, action: "team.updated", details: { teamName: "Support", peopleAdded: 1, peopleRemoved: 0, addedUserIds: ["sam"] } },
    { ...by, action: "team.updated", details: { teamName: "Care", previousName: "Support", peopleAdded: 0, peopleRemoved: 1, removedUserIds: ["lea"] } },
    { ...by, action: "team.updated", details: { teamName: "Care", peopleAdded: 0, peopleRemoved: 0 } },
    { ...by, action: "team.deleted", details: { teamName: "Care" } },
  ]);
});

test("a name is 1 to 80 characters and unique in its workspace, whatever the case", async () => {
  const s = await setup();
  await s.create({ name: "Support", people: [] });
  const { id } = await s.create({ name: "Finance", people: [] });
  const taken = { code: "CONFLICT", data: { key: "workspace.teamNameTaken", values: { name: "SUPPORT" } } };
  await expect(s.create({ name: "SUPPORT", people: ["lea"] })).rejects.toMatchObject(taken);
  await expect(s.update({ id, name: "SUPPORT", add: ["lea"] })).rejects.toMatchObject(taken);
  expect(await s.stored()).toEqual([]);
  // Its own name in another case is a rename.
  await s.update({ id, name: "FINANCE" });
  for (const name of ["  ", "x".repeat(81)]) await expect(s.create({ name, people: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(s.create({ name: "Long", description: "x".repeat(501), people: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await s.list()).map((t) => t.name)).toEqual(["FINANCE", "Support"]);
  // Another workspace may use the name; its teams are its own.
  const { a, b } = await secondWorkspace(s.owner);
  const other = await s.create({ name: "Support", people: [] }, b);
  expect(await s.list(b)).toEqual([{ id: other.id, name: "Support", description: null, permissions: [], people: [] }]);
  await expect(s.update({ id: other.id, name: "Taken" }, a)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "workspace.teamNotFound" } });
  await expect(s.remove(other.id, a)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "workspace.teamNotFound" } });
});

test("one change names at most 500 people: a team made, a team changed or Admins changed", async () => {
  const s = await setup();
  const many = Array.from({ length: 501 }, (_, i) => `person_${i}`);
  const { id } = await s.create({ name: "Support", people: [] });
  await expect(s.create({ name: "Finance", people: many })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(s.update({ id, add: many })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(s.update({ id, remove: many })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.workspace.updateAdmins, { add: many }, { context: s.owner })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a built-in team's name is kept, in English and in French, whatever the case and the spaces around it", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", people: [] });
  const kept = { code: "CONFLICT", data: { key: "workspace.teamNameKept" } };
  for (const name of ["Admins", "managers", "  MEMBERS ", "Read-only", "Administrateurs", "gestionnaires", "Membres", "LECTURE SEULE"]) {
    await expect(s.create({ name, people: [] })).rejects.toMatchObject(kept);
    await expect(s.update({ id, name })).rejects.toMatchObject(kept);
  }
  expect((await s.list()).map((t) => t.name)).toEqual(["Support"]);
  // A name that only contains one is free.
  await s.update({ id, name: "Members of support" });
});

test("a Read-only person can be in a team, and neither reads nor changes the teams", async () => {
  const s = await setup();
  const rae = await personContext(s.owner, "rae", "reader");
  const { id } = await s.create({ name: "Support", people: ["rae", "lea"] });
  expect(await s.list(s.mia)).toEqual([
    {
      id,
      name: "Support",
      description: null,
      permissions: [],
      people: [
        { userId: "lea", name: "lea" },
        { userId: "rae", name: "rae" },
      ],
    },
  ]);
  const readOnly = { code: "FORBIDDEN", data: { key: "workspace.readOnly" } };
  await expect(s.list(rae)).rejects.toMatchObject(readOnly);
  await expect(s.create({ name: "Finance", people: [] }, rae)).rejects.toMatchObject(readOnly);
  await expect(s.update({ id, remove: ["lea"] }, rae)).rejects.toMatchObject(readOnly);
  await expect(s.remove(id, rae)).rejects.toMatchObject(readOnly);
  // Made Read-only, a member stays in their teams.
  await s.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "lea"));
  expect((await s.list(s.mia))[0]!.people.map((p) => p.userId)).toEqual(["lea", "rae"]);
});

test("only people who can open the workspace now are added, the organization's owner included: another refuses the whole write", async () => {
  const s = await setup();
  const { db, organizationId, owner } = s;
  // Of the organization, but not of this workspace; and of another organization.
  await db.insert(user).values([
    { id: "out", name: "out", email: "out@example.com" },
    { id: "far", name: "far", email: "far@example.com" },
  ]);
  await db.insert(organizationMembers).values({ organizationId, userId: "out", role: "member" });
  await db.insert(organizations).values({ id: "org_far" });
  await db.insert(organizationMembers).values({ organizationId: "org_far", userId: "far", role: "owner" });
  const gone = { code: "BAD_REQUEST", data: { key: "workspace.teamPersonGone" } };
  const { id } = await s.create({ name: "Support", people: [owner.ownerId] });
  for (const outsider of ["out", "far", "nobody"]) {
    await expect(s.create({ name: "Finance", people: ["lea", outsider] })).rejects.toMatchObject(gone);
    await expect(s.update({ id, name: "Care", add: ["lea", outsider] })).rejects.toMatchObject(gone);
  }
  expect(await s.list()).toEqual([{ id, name: "Support", description: null, permissions: [], people: [{ userId: owner.ownerId, name: "Ada" }] }]);
  expect(await s.rows()).toHaveLength(1);
});

test("a person removed from the workspace, or from the organization, leaves its teams for good", async () => {
  const s = await setup();
  const { db, org, organizationId, workspaceId } = s;
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "sam", role: "member" });
  await db.insert(teams).values({ id: "team_b", workspaceId: "ws_b", name: "Elsewhere" });
  await db.insert(teamMembers).values({ teamId: "team_b", userId: "sam" });
  const people = ["lea", "sam"];
  await db.insert(teams).values({ id: "team_a", workspaceId, name: "Support" });
  await db.insert(teamMembers).values(people.map((userId) => ({ teamId: "team_a", userId })));
  const scope = { organizationId, workspaceId };
  // A role change keeps them.
  await call(router.organization.assign, { workspaceId, userId: "sam", role: "manager" }, { context: org });
  expect(await s.stored()).toEqual(["lea", "sam", "sam"]);
  await call(router.workspace.removePerson, { ...scope, userId: "lea" }, { context: s.mia });
  expect(await s.stored()).toEqual(["sam", "sam"]);
  // Off one workspace, a person keeps the teams of another.
  await call(router.organization.unassign, { workspaceId, userId: "sam" }, { context: org });
  expect(await db.select().from(teamMembers)).toEqual([{ teamId: "team_b", userId: "sam" }]);
  await call(router.organization.removeMember, { userId: "sam" }, { context: org });
  expect(await s.stored()).toEqual([]);
  // Archived, then back in the workspace: in no team.
  await call(router.organization.assign, { workspaceId, userId: "lea", role: "member" }, { context: org });
  await db.insert(teamMembers).values({ teamId: "team_a", userId: "lea" });
  await call(router.organization.archiveMember, { userId: "lea" }, { context: org });
  expect(await s.stored()).toEqual([]);
  expect(await s.rows()).toEqual([]);
});

test("a former owner keeps the teams of the workspaces they are still assigned to, and no other", async () => {
  const s = await setup();
  const { db, org, owner, organizationId, workspaceId } = s;
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: owner.ownerId, role: "member" });
  await db.insert(teams).values([
    { id: "team_a", workspaceId, name: "Support" },
    { id: "team_b", workspaceId: "ws_b", name: "Support" },
  ]);
  await db.insert(teamMembers).values([
    { teamId: "team_a", userId: owner.ownerId },
    { teamId: "team_b", userId: owner.ownerId },
  ]);
  await call(router.organization.transferOwnership, { userId: "mia" }, { context: org });
  expect(await db.select().from(teamMembers)).toEqual([{ teamId: "team_b", userId: owner.ownerId }]);
});

test("a former owner stays on the lists of the workspaces they are still assigned to, and no other", async () => {
  const { db, org, owner, organizationId, workspaceId } = await setup();
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: owner.ownerId, role: "member" });
  const grant = (id: string, ws: string) => ({
    id,
    workspaceId: ws,
    itemType: "page" as const,
    itemId: `page_${id}`,
    userId: owner.ownerId,
    level: "view" as const,
  });
  await db.insert(accessGrants).values([grant("a", workspaceId), grant("b", "ws_b")]);
  await call(router.organization.transferOwnership, { userId: "mia" }, { context: org });
  expect((await db.select({ id: accessGrants.id }).from(accessGrants)).map((g) => g.id)).toEqual(["b"]);
});

test("a person who can no longer open the workspace is never read in a team, even with a row left", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", people: ["lea"] });
  await s.db.insert(user).values({ id: "ghost", name: "Ghost", email: "ghost@example.com" });
  await s.db.insert(teamMembers).values({ teamId: id, userId: "ghost" });
  expect((await s.list())[0]!.people).toEqual([{ userId: "lea", name: "lea" }]);
});

test("the people list says each person's teams of that workspace", async () => {
  const s = await setup();
  const { db, organizationId, workspaceId } = s;
  const support = await s.create({ name: "Support", people: ["lea", "sam"] });
  const finance = await s.create({ name: "finance", people: ["lea"] });
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await db.insert(teams).values({ id: "team_b", workspaceId: "ws_b", name: "Elsewhere" });
  await db.insert(teamMembers).values({ teamId: "team_b", userId: "lea" });
  const people = await call(router.workspace.people, { organizationId, workspaceId }, { context: s.mia });
  expect(Object.fromEntries(people.map((p) => [p.userId, p.teams]))).toEqual({
    [s.owner.ownerId]: [],
    mia: [],
    lea: [
      { id: finance.id, name: "finance" },
      { id: support.id, name: "Support" },
    ],
    sam: [{ id: support.id, name: "Support" }],
  });
});

// On PostgreSQL only: PGlite's one connection never waits on another.
test.skipIf(!onPostgres)("a person whose removal is under way when they are added is refused, and leaves no row", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", people: [] });
  let added!: Promise<unknown>;
  // As a removal does: the person's row, then their hold (`leaveTeams`).
  await s.db.transaction(async (tx) => {
    await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, "lea"));
    await holdPeople(tx, ["lea"], "alone");
    added = settled(s.update({ id, add: ["lea"] }));
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1));
  });
  expect(await added).toMatchObject({ code: "BAD_REQUEST" });
  expect(await s.stored()).toEqual([]);
});

test.skipIf(!onPostgres)("a removal of a person waits for an add of the same person under way, then ends their teams", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", people: [] });
  let removed!: Promise<unknown>;
  // As an add does: the person's hold, then the team's row.
  await s.db.transaction(async (tx) => {
    await holdPeople(tx, ["lea"], "share");
    await tx.insert(teamMembers).values({ teamId: id, userId: "lea" });
    removed = settled(call(router.workspace.removePerson, { organizationId: s.organizationId, workspaceId: s.workspaceId, userId: "lea" }, { context: s.mia }));
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1));
  });
  expect(await removed).toBeNull();
  expect(await s.stored()).toEqual([]);
});

// On PostgreSQL only, as above. The owner has no `workspace_members` row: their membership of the organization is what the add holds.
test.skipIf(!onPostgres)("an ownership transfer waits for an add of the owner under way, then takes them out of the team", async () => {
  const s = await setup();
  const { id } = await s.create({ name: "Support", people: [] });
  let transferred!: Promise<unknown>;
  await s.db.transaction(async (tx) => {
    await s.update({ id, add: [s.owner.ownerId, "mia"] }, { ...s.mia, db: tx as unknown as Person["db"] });
    transferred = settled(call(router.organization.transferOwnership, { userId: "mia" }, { context: s.org }));
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1));
  });
  expect(await transferred).toBeNull();
  expect(await s.stored()).toEqual(["mia"]);
});

/** The files that end someone's access without ending their team memberships, each with why that is right. */
const FINE_WITHOUT: Record<string, string> = {};

test("every file that deletes a workspace's or an organization's members also ends their team memberships", () => {
  const src = join(import.meta.dirname, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const deleting = files.filter((f) =>
    /\.delete\(\s*(workspaceMembers|organizationMembers)\s*\)|delete\s+from\s+\S*(workspace_members|organization_members|\{workspaceMembers|\{organizationMembers)/i.test(
      readFileSync(join(src, f), "utf8"),
    ),
  );
  // The scan sees what it guards. `roles.ts` replaces a role's row in the same transaction: the person stays, and so do their teams.
  expect(deleting.sort()).toEqual(["workspace/organization.ts", "workspace/people.ts", "workspace/roles.ts"]);
  const without = deleting.filter((f) => !/\b(leaveTeams\(|teamMembers\b|team_members\b)/.test(readFileSync(join(src, f), "utf8")));
  expect(without.sort()).toEqual(Object.keys(FINE_WITHOUT).sort());
});

test("every path takes its locks in one order: the owner, a team's row, the person's hold, then their workspace row", () => {
  const src = join(import.meta.dirname, "..");
  /** The text of the declaration `name` in `file`, up to the next one at the top level. */
  const body = (file: string, name: string) => {
    const text = readFileSync(join(src, file), "utf8");
    const at = [`function ${name}(`, `const ${name} =`].map((d) => text.indexOf(d)).find((i) => i >= 0) ?? -1;
    const start = at < 0 ? -1 : text.lastIndexOf("\n", at) + 1;
    expect(start, `${file}#${name}`).toBeGreaterThanOrEqual(0);
    const next = text.slice(start + 1).search(/^(export |async |const |function |\/\*\*)/m);
    return text.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  const ORDER: [string, string, string[]][] = [
    ["workspace/teams.ts", "createTeam", ["lockOwner(", "add("]],
    ["workspace/teams.ts", "updateTeam", ["lockOwner(", '.for("update")', "add("]],
    ["workspace/teams.ts", "updateAdmins", ["lockOwner(", "builtinRow(", "add("]],
    ["workspace/teams.ts", "add", ['holdPeople(tx, ids, "share")', "insert(teamMembers)"]],
    ["workspace/teams.ts", "leaveTeams", ['holdPeople(tx, [userId], "alone")', "delete(teamMembers)"]],
    ["workspace/roles.ts", "setRole", ["builtinRow(", "holdPeople(", "delete(workspaceMembers)", "roleChanged("]],
    ["workspace/people.ts", "removeAssignments", ["holdPeople(", "delete(workspaceMembers)", "leaveTeams("]],
    ["workspace/hand-over.ts", "handOver", ["holdPeople(", "giveAway("]],
    ["workspace/people.ts", "removePerson", ["handOver(", "removeAssignments("]],
    ["workspace/organization.ts", "unassign", ["handingOver(", "removeAssignments("]],
    ["workspace/organization.ts", "removeMember", ["handingOver(", "removeFromOrganization("]],
    ["workspace/organization.ts", "assign", ["holdPeople(", "insert(workspaceMembers)", "handingOver(", "roleChanged("]],
  ];
  for (const [file, name, markers] of ORDER) {
    const text = body(file, name);
    const at = markers.map((m) => text.indexOf(m));
    expect(
      at.every((i) => i >= 0),
      `${file}#${name} takes ${markers.join(", ")}`,
    ).toBe(true);
    expect(
      [...at].sort((a, b) => a - b),
      `${file}#${name} in order`,
    ).toEqual(at);
  }
  // The hold is taken nowhere else, so no path holds a person after writing their row.
  const holding = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && /holdPeople\(/.test(readFileSync(join(src, f), "utf8")))
    .sort();
  expect(holding).toEqual(["workspace/hand-over.ts", "workspace/organization.ts", "workspace/people.ts", "workspace/roles.ts", "workspace/teams.ts"]);
});
