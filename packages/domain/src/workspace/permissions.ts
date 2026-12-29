import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { BUILTIN_TEAMS, type BuiltinTeam, type Permission, PERMISSIONS, teamMembers, teamPermissions, teams } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { type Role, roleIn } from "./authorize.ts";

// What a person may do in a workspace beyond the floor every member has: the permissions of the teams they are in, read
// when asked. Admins hold every permission and the admin rights, and the organization's owner is always one of them;
// Managers and Members are the workspace role, so their people are read from it, never copied; a Read-only person holds
// nothing, whatever teams they are in.

/** The built-in teams' names as stored: a page shows its own words for them. */
export const NAMES: Record<BuiltinTeam, string> = { admins: "Admins", managers: "Managers", members: "Members" };

/** What each built-in team holds as a workspace starts: Managers today's managers' rights, Members none. Admins hold all in code. */
export const STARTING: Record<Exclude<BuiltinTeam, "admins">, readonly Permission[]> = { managers: PERMISSIONS, members: [] };

/** Gives a new workspace its built-in teams, with what each holds at first. */
export async function addBuiltinTeams(tx: Db | Tx, workspaceId: string): Promise<void> {
  const rows = BUILTIN_TEAMS.map((builtin) => ({ id: newId("team"), workspaceId, name: NAMES[builtin], builtin }));
  await tx.insert(teams).values(rows);
  const held = rows.flatMap(({ id, builtin }) => (builtin === "admins" ? [] : STARTING[builtin].map((permission) => ({ teamId: id, permission }))));
  if (held.length) await tx.insert(teamPermissions).values(held);
}

/** The teams `userId` is in by name, of any workspace. */
const theirs = (db: Db | Tx, userId: string) => db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, userId));

/** Whether the person is one of the workspace's Admins now: its organization's owner, or in its Admins while they hold a role there. */
export async function isAdmin(db: Db | Tx, workspaceId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const role = await roleIn(db, workspaceId, userId);
  if (role === "owner") return true;
  if (!role) return false;
  const [row] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.builtin, "admins"), inArray(teams.id, theirs(db, userId))));
  return !!row;
}

/**
 * Whether the person holds `permission` in the workspace now: an Admin, or in a team that holds it (Managers by the
 * manager role, Members by the member role, any other by name). The one place a permission is decided. A workspace
 * with no built-in team for their role (one made before them, by a fixture or an older archive) holds its starting rights.
 * `known`: their role as the request just read it, so it isn't read again.
 */
export async function can(db: Db | Tx, workspaceId: string, userId: string | null | undefined, permission: Permission, known?: Role | null): Promise<boolean> {
  if (!userId) return false;
  const role = known === undefined ? await roleIn(db, workspaceId, userId) : known;
  if (role === "owner") return true;
  if (!role) return false;
  const builtin = role === "manager" ? "managers" : "members";
  const rows = await db
    .select({ builtin: teams.builtin, holds: sql<boolean>`${teamPermissions.permission} is not null` })
    .from(teams)
    .leftJoin(teamPermissions, and(eq(teamPermissions.teamId, teams.id), eq(teamPermissions.permission, permission)))
    .where(and(eq(teams.workspaceId, workspaceId), or(eq(teams.builtin, builtin), inArray(teams.id, theirs(db, userId)))));
  if (rows.some((r) => r.builtin === "admins" || r.holds)) return true;
  return !rows.some((r) => r.builtin === builtin) && STARTING[builtin].includes(permission);
}

/** What a workspace role gives through its built-in team now: the team's permissions, or what it starts with while it has no row. */
async function roleGives(db: Db | Tx, workspaceId: string, role: "manager" | "member" | "reader"): Promise<readonly Permission[]> {
  if (role === "reader") return [];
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
