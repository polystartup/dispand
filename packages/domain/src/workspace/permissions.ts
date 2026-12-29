import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { BUILTIN_TEAMS, type BuiltinTeam, type Permission, PERMISSIONS, teamMembers, teamPermissions, teams } from "../db/schema.ts";
import { currentScope, SYSTEM } from "../db/scope.ts";
import { newId } from "../ids.ts";
import { type ReadingRole, type Role, roleIn } from "./authorize.ts";

// What a person may do in a workspace beyond the floor every member has: the permissions of the teams they are in, read
// when asked. Admins hold every permission and the admin rights, and the organization's owner is always one of them;
// Managers and Members are the workspace role, so their people are read from it, never copied; a Read-only person holds
// nothing, whatever teams they are in.

/** The built-in teams' names as stored: a page shows its own words for them. */
export const NAMES: Record<BuiltinTeam, string> = { admins: "Admins", managers: "Managers", members: "Members" };

/** What each built-in team holds as a workspace starts: Managers today's managers' rights, Members none. Admins hold all in code. */
export const STARTING: Record<Exclude<BuiltinTeam, "admins">, readonly Permission[]> = { managers: PERMISSIONS, members: [] };

/**
 * Gives the workspace its built-in teams if it lacks them, with what each holds at first: all three together, so a role's
 * row never stands without the others. Safe when two writes do it at once: the unique (workspace, builtin) index decides,
 * and only the rows this call made get their starting rights.
 */
export async function ensureBuiltinTeams(tx: Db | Tx, workspaceId: string): Promise<void> {
  const made = await tx
    .insert(teams)
    .values(BUILTIN_TEAMS.map((builtin) => ({ id: newId("team"), workspaceId, name: NAMES[builtin], builtin })))
    .onConflictDoNothing({ target: [teams.workspaceId, teams.builtin] })
    .returning({ id: teams.id, builtin: teams.builtin });
  const held = made.flatMap(({ id, builtin }) =>
    builtin === "managers" || builtin === "members" ? STARTING[builtin].map((permission) => ({ teamId: id, permission })) : [],
  );
  if (held.length) await tx.insert(teamPermissions).values(held);
}

/**
 * Refuses a read of the workspace's teams in a person's scope that isn't the workspace's: a database that shows each scope only its rows would hide
 * the workspace's teams from it, and the read would give the role's starting rights in place of what its teams say.
 * No scope at all, or the system's, is let through: such a database shows the first no row, so the read finds no role and refuses, and
 * background work runs under the second wherever one database holds a single organization.
 */
function inWorkspace(workspaceId: string): void {
  const scope = currentScope();
  if (scope === undefined || scope === SYSTEM) return;
  if (scope.workspaceId !== workspaceId) throw new Error(`A permission of workspace ${workspaceId} is read outside its scope`);
}

/** The teams `userId` is in by name, of any workspace. */
const theirs = (db: Db | Tx, userId: string) => db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, userId));

/** Whether the person is one of the workspace's Admins now: its organization's owner, or in its Admins while they hold a role there. */
export async function isAdmin(db: Db | Tx, workspaceId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const role = await roleIn(db, workspaceId, userId);
  if (role === "owner") return true;
  if (!role) return false;
  inWorkspace(workspaceId);
  const [row] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, "admins"), inArray(teams.id, theirs(db, userId))));
  return !!row;
}

/**
 * Whether the person holds `permission` in the workspace now (`permissionsOf`). `known`: their role as the request just
 * read it, so it isn't read again.
 */
export async function can(db: Db | Tx, workspaceId: string, userId: string | null | undefined, permission: Permission, known?: Role | null): Promise<boolean> {
  return (await permissionsOf(db, workspaceId, userId, known)).includes(permission);
}

/** Whether the person holds every one of these permissions now, read once: none asked is held by anyone. */
export async function holdsAll(db: Db | Tx, workspaceId: string, userId: string | null | undefined, permissions: readonly Permission[]): Promise<boolean> {
  if (permissions.length === 0) return true;
  const held = await permissionsOf(db, workspaceId, userId);
  return permissions.every((p) => held.includes(p));
}

/**
 * Every permission the person holds in the workspace now, in `PERMISSIONS` order: all for an Admin, else those of the
 * teams they are in (Managers by the manager role, Members by the member role, any other by name). The one place a
 * permission is decided. A workspace with no built-in team for their role (one made before them, by a fixture or an
 * older archive) gives its starting rights. A Read-only person, or one with no role, holds none. `known`: their role as
 * the request just read it, so it isn't read again.
 */
export async function permissionsOf(db: Db | Tx, workspaceId: string, userId: string | null | undefined, known?: ReadingRole | null): Promise<Permission[]> {
  if (!userId) return [];
  const role = known === undefined ? await roleIn(db, workspaceId, userId) : known;
  return (await permissionsOfEach(db, workspaceId, [{ userId, role }])).get(userId)!;
}

/** Where a role's permissions come from: every one (the owner), its built-in team, or nowhere (Read-only, no role). */
const sourceOf = (role: ReadingRole | null): "every" | "managers" | "members" | null =>
  role === "owner" ? "every" : !role || role === "reader" ? null : role === "manager" ? "managers" : "members";

/** `permissionsOf` for several people at once, each by their role as just read, in one query whatever their number. */
export async function permissionsOfEach(
  db: Db | Tx,
  workspaceId: string,
  people: readonly { userId: string; role: ReadingRole | null }[],
): Promise<Map<string, Permission[]>> {
  const sources = people.map((p) => ({ userId: p.userId, source: sourceOf(p.role) }));
  const counted = sources.flatMap((p) => (p.source === "managers" || p.source === "members" ? [p] : []));
  const builtins = [...new Set(counted.map((p) => p.source as "managers" | "members"))];
  if (counted.length) inWorkspace(workspaceId);
  const rows = counted.length
    ? await db
        .select({ builtin: teams.builtin, permission: teamPermissions.permission, member: teamMembers.userId })
        .from(teams)
        .leftJoin(teamPermissions, eq(teamPermissions.teamId, teams.id))
        .leftJoin(
          teamMembers,
          and(
            eq(teamMembers.teamId, teams.id),
            inArray(
              teamMembers.userId,
              counted.map((p) => p.userId),
            ),
          ),
        )
        // Only the built-in teams of their roles and the teams they are in.
        .where(and(eq(teams.workspaceId, workspaceId), or(inArray(teams.builtin, builtins), isNotNull(teamMembers.userId))))
    : [];
  return new Map(
    sources.map(({ userId, source }) => {
      if (source === "every") return [userId, [...PERMISSIONS]];
      if (!source) return [userId, []];
      const mine = rows.filter((r) => r.builtin === source || r.member === userId);
      if (mine.some((r) => r.builtin === "admins")) return [userId, [...PERMISSIONS]];
      const held = new Set(mine.map((r) => r.permission));
      if (!mine.some((r) => r.builtin === source)) for (const p of STARTING[source]) held.add(p);
      return [userId, PERMISSIONS.filter((p) => held.has(p))];
    }),
  );
}

/** What a workspace role gives through its built-in team now: the team's permissions, or what it starts with while it has no row. */
async function roleGives(db: Db | Tx, workspaceId: string, role: "manager" | "member" | "reader"): Promise<readonly Permission[]> {
  if (role === "reader") return [];
  inWorkspace(workspaceId);
  const builtin = role === "manager" ? "managers" : "members";
  const rows = await db
    .select({ permission: teamPermissions.permission })
    .from(teams)
    .leftJoin(teamPermissions, eq(teamPermissions.teamId, teams.id))
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, builtin)));
  return rows.length ? rows.flatMap((r) => (r.permission ? [r.permission] : [])) : STARTING[builtin];
}

/**
 * Whether the person may give `role` in the workspace, by an invitation or otherwise: nobody gives a permission they don't hold, and
 * making someone a Manager also takes being one, or an Admin. Read again where the role is given.
 */
export async function mayGive(db: Db | Tx, workspaceId: string, userId: string, role: "manager" | "member" | "reader"): Promise<boolean> {
  const own = await roleIn(db, workspaceId, userId);
  if (!own) return false;
  if (role === "manager" && own === "member" && !(await isAdmin(db, workspaceId, userId))) return false;
  for (const permission of await roleGives(db, workspaceId, role)) if (!(await can(db, workspaceId, userId, permission, own))) return false;
  return true;
}
