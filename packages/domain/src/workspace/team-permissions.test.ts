import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "@orpc/server";
import { and, asc, eq, like } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, organizationMembers, PERMISSIONS, teamPermissions, teams } from "../db/schema.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { NOT_TOOLS } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER } from "./authorize.ts";
import { ensureBuiltinTeams, isAdmin, permissionsOf } from "./permissions.ts";

// Admins set what each team may do and who else is an Admin, each as a person's own act; nobody else adds people to a team
// that holds a permission they don't.

type Person = Awaited<ReturnType<typeof ownerContext>>;

/** Ada owns the organization (no Admins row); Mia manages, Lea and Sam are members, Rae reads only. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const sam = await personContext(owner, "sam", "member");
  const rae = await personContext(owner, "rae", "reader");
  const { db, workspaceId } = owner;
  const set = (team: string, permission: (typeof PERMISSIONS)[number], held: boolean, context: Person = owner) =>
    call(router.workspace.setTeamPermission, { team, permission, held }, { context });
  const admins = (input: { add?: string[]; remove?: string[] }, context: Person = owner) => call(router.workspace.updateAdmins, input, { context });
  const builtin = (context: Person = lea) => call(router.workspace.builtinTeams, undefined, { context });
  const held = (userId: string) => permissionsOf(db, workspaceId, userId);
  const rows = () =>
    db
      .select({ action: audit.action, resourceId: audit.resourceId, details: audit.details })
      .from(audit)
      .where(like(audit.action, "team.%"))
      .orderBy(asc(audit.id));
  return { owner, mia, lea, sam, rae, db, workspaceId, set, admins, builtin, held, rows };
}

const refused = (key: string) => ({ code: expect.any(String), data: { key } });

test("team permissions › an Admin gives a custom team and Members a permission, takes one from Managers, and Admins' are fixed", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Finance", people: ["sam"] }, { context: s.mia });
  expect(await s.set(id, "budgets", true)).toEqual({ changed: true });
  expect(await s.set(id, "budgets", true)).toEqual({ changed: false });
  await s.set("members", "tools", true);
  await s.set("managers", "audit", false);
  expect(await s.held("sam")).toEqual(["budgets", "tools"]);
  expect(await s.held("lea")).toEqual(["tools"]);
  expect(await s.held("mia")).toEqual(PERMISSIONS.filter((p) => p !== "audit"));
  expect(await s.held("rae")).toEqual([]);
  await expect(s.set("admins", "audit", false)).rejects.toMatchObject(refused("workspace.teamAdminsFixed"));
  const { teams: built } = await s.builtin();
  await expect(s.set(built[0]!.id!, "audit", false)).rejects.toMatchObject(refused("workspace.teamAdminsFixed"));
  expect(built.map(({ builtin, permissions }) => ({ builtin, permissions }))).toEqual([
    { builtin: "admins", permissions: [...PERMISSIONS] },
    { builtin: "managers", permissions: PERMISSIONS.filter((p) => p !== "audit") },
    { builtin: "members", permissions: ["tools"] },
  ]);
  expect((await call(router.workspace.teams, undefined, { context: s.lea }))[0]).toMatchObject({ name: "Finance", permissions: ["budgets"] });
  // One row for each change, the same again none.
  expect((await s.rows()).filter((r) => r.action === "team.updated").map((r) => r.details)).toEqual([
    { teamName: "Finance", permissionsAdded: ["budgets"] },
    { teamName: "Members", permissionsAdded: ["tools"] },
    { teamName: "Managers", permissionsRemoved: ["audit"] },
  ]);
});

test("team permissions › only an Admin changes them: a manager, a member and a reader are told to ask an Admin", async () => {
  const s = await setup();
  for (const context of [s.mia, s.lea, s.rae]) {
    await expect(s.set("members", "tools", true, context)).rejects.toMatchObject({ code: expect.stringMatching(/^FORBIDDEN$/) });
    await expect(s.admins({ add: ["sam"] }, context)).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  await expect(s.set("members", "tools", true, s.mia)).rejects.toMatchObject(refused("workspace.adminOnly"));
  // A refusal undoes the built-in teams it made.
  expect(await s.db.select().from(teams)).toEqual([]);
});

test("team permissions › the built-in teams are made once, even by two first writes at once, with their starting rights", async () => {
  const s = await setup();
  await Promise.all([s.set("members", "tools", true), s.admins({ add: ["lea"] }), ensureBuiltinTeams(s.db, s.workspaceId)]);
  await ensureBuiltinTeams(s.db, s.workspaceId);
  const made = await s.db.select({ id: teams.id, builtin: teams.builtin }).from(teams).where(eq(teams.workspaceId, s.workspaceId));
  expect(made.map((t) => t.builtin).sort()).toEqual(["admins", "managers", "members"]);
  const managers = made.find((t) => t.builtin === "managers")!.id;
  expect(await s.db.select().from(teamPermissions).where(eq(teamPermissions.teamId, managers))).toHaveLength(PERMISSIONS.length);
  expect(await s.held("lea")).toEqual([...PERMISSIONS]);
  expect(await s.held("sam")).toEqual(["tools"]);
});

test("team permissions › an Admin adds and removes Admins; the owner is one by role, a reader can't be one, every member reads their names", async () => {
  const s = await setup();
  const before = await s.builtin();
  expect(before.viewerIsAdmin).toBe(false);
  expect(before.teams[0]!.people).toEqual([{ userId: s.owner.ownerId, name: "Ada", organizationOwner: true }]);
  await expect(s.admins({ add: ["rae"] })).rejects.toMatchObject(refused("workspace.adminsReadOnly"));
  expect(await s.admins({ add: ["lea", s.owner.ownerId] })).toEqual({ changed: true });
  expect(await isAdmin(s.db, s.workspaceId, "lea")).toBe(true);
  // Lea, now an Admin with the member role, adds Sam and takes herself out; nobody takes the owner out.
  await s.admins({ add: ["sam"], remove: ["lea", s.owner.ownerId] }, s.lea);
  expect(await isAdmin(s.db, s.workspaceId, "lea")).toBe(false);
  expect(await isAdmin(s.db, s.workspaceId, s.owner.ownerId)).toBe(true);
  const read = await s.builtin(s.lea);
  expect(read.viewerIsAdmin).toBe(false);
  expect(read.teams[0]!.people).toEqual([
    { userId: s.owner.ownerId, name: "Ada", organizationOwner: true },
    { userId: "sam", name: "sam", organizationOwner: false },
  ]);
  expect((await s.builtin(s.sam)).viewerIsAdmin).toBe(true);
  expect(JSON.stringify(read)).not.toContain("@");
  const changes = (await s.rows()).map((r) => r.details);
  expect(changes).toEqual([
    { teamName: "Admins", peopleAdded: 1, peopleRemoved: 0, addedUserIds: ["lea"] },
    { teamName: "Admins", peopleAdded: 1, peopleRemoved: 1, addedUserIds: ["sam"], removedUserIds: ["lea"] },
  ]);
});

test("team permissions › an Admin made Read-only leaves Admins, and isn't one when made a member again", async () => {
  const s = await setup();
  await s.admins({ add: ["lea"] });
  const org = { ...s.owner, headers: new Headers({ cookie: s.owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: s.owner.organizationId }) };
  for (const role of ["reader", "member"] as const)
    await call(router.organization.assign, { workspaceId: s.workspaceId, userId: "lea", role }, { context: org });
  expect(await isAdmin(s.db, s.workspaceId, "lea")).toBe(false);
  expect((await s.builtin()).teams[0]!.people.map((p) => p.userId)).toEqual([s.owner.ownerId]);
});

test("team permissions › nobody but an Admin adds people, themself included, to a team that holds a permission they don't", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Finance", people: [] }, { context: s.mia });
  await s.set(id, "budgets", true);
  // Members may manage teams, but hold no Set budgets and limits.
  await s.set("members", "teams", true);
  await expect(call(router.workspace.updateTeam, { id, add: ["lea"] }, { context: s.lea })).rejects.toMatchObject(refused("workspace.teamGivesMore"));
  await expect(call(router.workspace.updateTeam, { id, add: ["sam"] }, { context: s.lea })).rejects.toMatchObject({
    message: "Finance can do things you can't, so only an Admin can add people to it.",
  });
  // A rename or a removal gives nothing; a manager holds budgets, an Admin everything.
  await call(router.workspace.updateTeam, { id, name: "Money" }, { context: s.lea });
  await call(router.workspace.updateTeam, { id, add: ["sam"] }, { context: s.mia });
  await s.admins({ add: ["lea"] });
  await call(router.workspace.updateTeam, { id, add: ["lea"] }, { context: s.lea });
  expect(await s.held("sam")).toEqual(["teams", "budgets"].sort((a, b) => PERMISSIONS.indexOf(a as never) - PERMISSIONS.indexOf(b as never)));
});

test("team permissions › the workspace always has someone who manages it: its owner holds everything, before and after a transfer", async () => {
  const s = await setup();
  for (const p of PERMISSIONS) await s.set("managers", p, false);
  expect(await s.held(s.owner.ownerId)).toEqual([...PERMISSIONS]);
  const org = { ...s.owner, headers: new Headers({ cookie: s.owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: s.owner.organizationId }) };
  await call(router.organization.transferOwnership, { userId: "mia" }, { context: org });
  expect(await s.held("mia")).toEqual([...PERMISSIONS]);
  expect(await isAdmin(s.db, s.workspaceId, "mia")).toBe(true);
  expect((await call(router.workspace.builtinTeams, undefined, { context: s.lea })).teams[0]!.people).toEqual([
    { userId: "mia", name: "mia", organizationOwner: true },
  ]);
});

test("team permissions › no tool, page act or proposal names the procedures that change permissions, Admins or roles", () => {
  const src = join(import.meta.dirname, "..");
  const naming = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.ts$/.test(file) && !/(\.test|test-support|test-fixture)[^/]*\.ts$/.test(file))
    .filter((file) => /\b(setTeamPermission|updateAdmins|setRole)\b/.test(readFileSync(join(src, file), "utf8")))
    .sort();
  // `platform/tools.ts` names them only as no tool (`NOT_TOOLS`), and a procedure is never both (`platform/tools.test.ts`).
  expect(naming).toEqual(["platform/tools.ts", "workspace/procedures.ts", "workspace/roles.ts", "workspace/teams.ts"]);
  expect(NOT_TOOLS).toEqual(expect.arrayContaining(["workspace.setTeamPermission", "workspace.updateAdmins", "workspace.setRole"]));
  expect(ALL_TOOLS.filter((t) => "path" in t && /^workspace\.(setTeamPermission|updateAdmins|setRole)$/.test(String(t.path)))).toEqual([]);
});

test("team permissions › a Job, an approved item or what Dispand does by itself changes neither, whoever stands behind it (no page reaches them: above)", async () => {
  const s = await setup();
  const job = await jobIdentity(s.owner);
  for (const extra of [
    { job },
    { job, approvedBy: s.owner.ownerId },
    { approvedFix: { by: s.owner.ownerId } },
    { autoUpdate: { by: s.owner.ownerId, contentDigest: null } },
  ]) {
    const context = { ...s.owner, ...extra } as never;
    await expect(call(router.workspace.setTeamPermission, { team: "members", permission: "tools", held: true }, { context })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(call(router.workspace.updateAdmins, { add: ["lea"] }, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await s.held("lea")).toEqual([]);
  expect(await s.db.select().from(teams).where(eq(teams.workspaceId, s.workspaceId))).toEqual([]);
});

test("team permissions › whoever may manage teams reads whom a team may take, by id and name and whether they read only; anyone else is refused", async () => {
  const s = await setup();
  const candidates = (context: Person) => call(router.workspace.teamCandidates, undefined, { context });
  for (const context of [s.lea, s.rae]) await expect(candidates(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Members may manage teams, but not invite or remove people: no e-mail, no role.
  await s.set("members", "teams", true);
  const read = await candidates(s.lea);
  expect(read).toEqual([
    { id: s.owner.ownerId, name: "Ada", readOnly: false },
    { id: "lea", name: "lea", readOnly: false },
    { id: "mia", name: "mia", readOnly: false },
    { id: "rae", name: "rae", readOnly: true },
    { id: "sam", name: "sam", readOnly: false },
  ]);
  expect(JSON.stringify(read)).not.toContain("@");
  const job = await jobIdentity(s.owner);
  await expect(candidates({ ...s.owner, job } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("team permissions › the owner lock refuses when it finds no owner: no one is added to a team or to Admins", async () => {
  const s = await setup();
  const { id } = await call(router.workspace.createTeam, { name: "Finance", people: [] }, { context: s.mia });
  await s.db
    .update(organizationMembers)
    .set({ role: "member" })
    .where(and(eq(organizationMembers.organizationId, s.owner.organizationId), eq(organizationMembers.userId, s.owner.ownerId)));
  await expect(call(router.workspace.createTeam, { name: "Support", people: ["lea"] }, { context: s.mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.workspace.updateTeam, { id, add: ["lea"] }, { context: s.mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.admins({ add: ["lea"] }, s.mia)).rejects.toMatchObject({ code: expect.any(String) });
  expect(await isAdmin(s.db, s.workspaceId, "lea")).toBe(false);
});
