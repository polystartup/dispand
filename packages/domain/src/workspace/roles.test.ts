import { call } from "@orpc/server";
import { and, asc, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { audit, teamMembers, teams, workspaceMembers } from "../db/schema.ts";
import { forced, settled, waitingSessions } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { isAdmin } from "./permissions.ts";
import { holdPeople } from "./teams.ts";

// An Admin changes the role of people already in the workspace, as their own act.

type Person = Awaited<ReturnType<typeof ownerContext>>;

/** Ada owns the organization; Mia manages, Lea and Sam are members and Admins, Kim is a member, Rae reads only. */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const sam = await personContext(owner, "sam", "member");
  const kim = await personContext(owner, "kim", "member");
  const rae = await personContext(owner, "rae", "reader");
  await call(router.workspace.updateAdmins, { add: ["lea", "sam"] }, { context: owner });
  const { db, workspaceId } = owner;
  const setRole = (userId: string, role: "manager" | "member" | "reader", context: Person) => call(router.workspace.setRole, { userId, role }, { context });
  const roleOf = async (userId: string) =>
    (
      await db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    )[0]?.role;
  const rows = () =>
    db.select({ actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "workspace.memberAssigned")).orderBy(asc(audit.id));
  return { owner, mia, lea, sam, kim, rae, db, workspaceId, setRole, roleOf, rows };
}

const refused = (key: string) => ({ code: expect.any(String), data: { key } });

test("roles › an Admin makes a member a Manager, a Manager a member, and someone Read-only, each with its Audit row; the same role again changes nothing", async () => {
  const s = await setup();
  expect(await s.setRole("kim", "manager", s.lea)).toEqual({ changed: true });
  expect(await s.setRole("mia", "member", s.lea)).toEqual({ changed: true });
  expect(await s.setRole("rae", "member", s.lea)).toEqual({ changed: true });
  expect(await s.setRole("rae", "member", s.lea)).toEqual({ changed: false });
  expect([await s.roleOf("kim"), await s.roleOf("mia"), await s.roleOf("rae")]).toEqual(["manager", "member", "member"]);
  expect(await s.rows()).toEqual([
    { actor: { type: "user", userId: "lea" }, details: { userId: "kim", role: "manager" } },
    { actor: { type: "user", userId: "lea" }, details: { userId: "mia", role: "member" } },
    { actor: { type: "user", userId: "lea" }, details: { userId: "rae", role: "member" } },
  ]);
});

test("roles › only an Admin changes one: a Manager and a member are told to ask an Admin, a reader is refused", async () => {
  const s = await setup();
  for (const context of [s.mia, s.kim]) await expect(s.setRole("rae", "manager", context)).rejects.toMatchObject(refused("workspace.adminOnly"));
  await expect(s.setRole("kim", "manager", s.rae)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.roleOf("rae")).toBe("reader");
  expect(await s.rows()).toEqual([]);
});

test("roles › never the organization's owner, and never someone who isn't in the workspace: putting someone in stays the owner's", async () => {
  const s = await setup();
  await expect(s.setRole(s.owner.ownerId, "reader", s.lea)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(s.setRole("nobody", "member", s.lea)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.roleOf("nobody")).toBeUndefined();
  expect(await isAdmin(s.db, s.workspaceId, s.owner.ownerId)).toBe(true);
});

test("roles › an Admin made Read-only, by another or by themself, leaves Admins and changes no role after", async () => {
  const s = await setup();
  await s.setRole("sam", "reader", s.lea);
  expect(await isAdmin(s.db, s.workspaceId, "sam")).toBe(false);
  await s.setRole("sam", "member", s.lea);
  expect(await isAdmin(s.db, s.workspaceId, "sam")).toBe(false);
  await s.setRole("lea", "reader", s.lea);
  expect(await isAdmin(s.db, s.workspaceId, "lea")).toBe(false);
  await expect(s.setRole("lea", "member", s.lea)).rejects.toMatchObject({ code: "FORBIDDEN" });
  // A Manager made a member by an Admin, themself included, stays an Admin: Admins is a team, not a role.
  await call(router.workspace.updateAdmins, { add: ["mia"] }, { context: s.owner });
  await s.setRole("mia", "member", s.mia);
  expect(await isAdmin(s.db, s.workspaceId, "mia")).toBe(true);
});

test("roles › a Job, an approved item or what Dispand does by itself changes no role, whoever stands behind it", async () => {
  const s = await setup();
  const job = await jobIdentity(s.owner);
  for (const extra of [
    { job },
    { job, approvedBy: s.owner.ownerId },
    { approvedFix: { by: s.owner.ownerId } },
    { autoUpdate: { by: s.owner.ownerId, contentDigest: null } },
  ])
    await expect(s.setRole("kim", "manager", { ...s.owner, ...extra } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.roleOf("kim")).toBe("member");
});

for (const [first, second] of [
  ["lea", "sam"],
  ["sam", "lea"],
] as const)
  test.skipIf(!onPostgres)(
    `roles › two Admins making each other Read-only at once: ${first}'s goes first, ${second} is no Admin by then and is refused`,
    async () => {
      const s = await setup();
      const by = { lea: s.lea, sam: s.sam };
      const [a, b] = await forced(
        s.db,
        (tx) =>
          tx
            .select()
            .from(teams)
            .where(and(eq(teams.workspaceId, s.workspaceId), eq(teams.builtin, "admins")))
            .for("update"),
        () => s.setRole(second, "reader", by[first]),
        () => s.setRole(first, "reader", by[second]),
      );
      expect(a).toBeNull();
      expect(b).toMatchObject(refused("workspace.adminOnly"));
      expect([await s.roleOf(first), await s.roleOf(second)]).toEqual(["member", "reader"]);
      expect(await isAdmin(s.db, s.workspaceId, first)).toBe(true);
    },
  );

test("roles › a new role leaves the person in their teams and Admins", async () => {
  const s = await setup();
  await call(router.workspace.createTeam, { name: "Support", people: ["kim", "sam"] }, { context: s.mia });
  await s.setRole("kim", "manager", s.lea);
  await s.setRole("sam", "manager", s.lea);
  const [support] = await call(router.workspace.teams, undefined, { context: s.lea });
  expect(support!.people.map((p) => p.userId).sort()).toEqual(["kim", "sam"]);
  expect(await isAdmin(s.db, s.workspaceId, "sam")).toBe(true);
});

test.skipIf(!onPostgres)("roles › while a role is being replaced, the person still opens the workspace with the role they had, never none", async () => {
  const s = await setup();
  let changed!: Promise<unknown>;
  // Sam's Admins row held: made Read-only, the change waits there, its row already replaced and not yet committed.
  await s.db.transaction(async (tx) => {
    await tx.select().from(teamMembers).where(eq(teamMembers.userId, "sam")).for("update");
    changed = settled(s.setRole("sam", "reader", s.lea));
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1));
    expect(await s.roleOf("sam")).toBe("member");
  });
  expect(await changed).toBeNull();
  expect(await s.roleOf("sam")).toBe("reader");
});

for (const first of ["setRole", "removal"] as const)
  test.skipIf(!onPostgres)(`roles › a role change and a removal of the same person go one after the other: ${first} first`, async () => {
    const s = await setup();
    const change = () => s.setRole("kim", "manager", s.lea);
    const removal = () =>
      call(router.workspace.removePerson, { organizationId: s.owner.organizationId, workspaceId: s.workspaceId, userId: "kim" }, { context: s.owner });
    const [a, b] = await forced(s.db, (tx) => holdPeople(tx, ["kim"], "alone"), first === "setRole" ? change : removal, first === "setRole" ? removal : change);
    expect(a).toBeNull();
    // Taken out last, they are out; changed last, the change finds nobody to change.
    if (first === "setRole") expect(b).toBeNull();
    else expect(b).toMatchObject({ code: "NOT_FOUND" });
    expect(await s.roleOf("kim")).toBeUndefined();
  });
