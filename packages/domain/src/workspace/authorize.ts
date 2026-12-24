import { ORPCError } from "@orpc/server";
import { and, asc, type Column, eq, exists, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { organizationMembers, runs, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { refuseOrganization } from "./gate.ts";

/** A person's role in a workspace: an organization owner is `owner` in each of its workspaces. */
export type Role = "owner" | "manager" | "member";
/** Who a call is made for and in which workspace. A Job's `role` is `member` at most. */
export type Access = { organizationId: string; workspaceId: string; userId: string | null; role: Role | null };

/** The request headers naming the workspace a page works in. */
export const ORGANIZATION_HEADER = "dispand-organization";
export const WORKSPACE_HEADER = "dispand-workspace";

/** What `openable` and `hasRole` join to `workspaces`: the person's membership of its organization, and of it. */
const inOrganization = (userId: string | Column) =>
  and(eq(organizationMembers.organizationId, workspaces.organizationId), eq(organizationMembers.userId, userId));
const inWorkspace = (userId: string | Column) => and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId));
const notArchived = and(eq(user.id, organizationMembers.userId), isNull(user.archivedAt));

/** The workspaces this person can open, with their organization role and workspace role: none once they are archived. */
function openable(db: Db | Tx, userId: string) {
  return db
    .select({
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      name: workspaces.name,
      organizationRole: organizationMembers.role,
      workspaceRole: workspaceMembers.role,
    })
    .from(workspaces)
    .innerJoin(organizationMembers, inOrganization(userId))
    .innerJoin(user, notArchived)
    .leftJoin(workspaceMembers, inWorkspace(userId));
}

const roleOf = (row: { organizationRole: string; workspaceRole: string | null }): Role | null =>
  row.organizationRole === "owner" ? "owner" : (row.workspaceRole as Role | null);

/** The person's current role in the organization's workspace, or null: one query, never cached, so a removal applies on the next call. */
export async function authorize(db: Db | Tx, userId: string, organizationId: string, workspaceId: string): Promise<Role | null> {
  const [row] = await openable(db, userId).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId)));
  return row ? roleOf(row) : null;
}

/**
 * Whether the person manages the workspace now: its manager, or its organization's owner. The one
 * gate on what a proposal changes of what the workspace may spend (a budget, a limit per Job, a
 * price, the budget time zone, the checkpoint): whoever approved the item, read in the write's
 * transaction (`platform/spending-proposals.ts`, `workspace.setCheckpoint`). No one never does.
 */
export async function manages(db: Db | Tx, workspaceId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const [ws] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const role = ws ? await authorize(db, userId, ws.organizationId, workspaceId) : null;
  return role === "manager" || role === "owner";
}

/**
 * `authorize` as a condition another statement embeds: true when it would give a role (`roleOf` not null), in the
 * workspace's own organization when none is given. It names ids, times and roles only, so a listing may read it under SYSTEM.
 */
export function hasRole(db: Db | Tx, userId: string | Column, workspaceId: string | Column | SQL, organizationId?: string) {
  return hasOne(db, userId, workspaceId, isNotNull(workspaceMembers.userId), organizationId);
}

/** `manages` as a condition another statement embeds, as `hasRole`. */
export const isManager = (db: Db | Tx, userId: string | Column, workspaceId: string | Column | SQL) =>
  hasOne(db, userId, workspaceId, eq(workspaceMembers.role, "manager"));

/** Whether the person owns the workspace's organization, or their membership of the workspace is `member`. */
function hasOne(db: Db | Tx, userId: string | Column, workspaceId: string | Column | SQL, member: SQL, organizationId?: string) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(workspaces)
      .innerJoin(organizationMembers, inOrganization(userId))
      .innerJoin(user, notArchived)
      .leftJoin(workspaceMembers, inWorkspace(userId))
      .where(
        and(
          eq(workspaces.id, workspaceId),
          organizationId === undefined ? undefined : eq(workspaces.organizationId, organizationId),
          or(eq(organizationMembers.role, "owner"), member),
        ),
      ),
  );
}

/**
 * The workspace a request names in its headers; with neither header, the only workspace the person
 * can open, so a page that sends none (one open during an upgrade) keeps working. It checks no
 * access: `authorize` does.
 */
export async function resolveWorkspace(db: Db | Tx, userId: string, headers: Headers): Promise<{ organizationId: string; workspaceId: string } | null> {
  const organizationId = headers.get(ORGANIZATION_HEADER);
  const workspaceId = headers.get(WORKSPACE_HEADER);
  if (organizationId !== null || workspaceId !== null) return organizationId && workspaceId ? { organizationId, workspaceId } : null;
  const rows = await mine(db, userId).limit(2);
  return rows.length === 1 ? { organizationId: rows[0]!.organizationId, workspaceId: rows[0]!.workspaceId } : null;
}

/** The workspaces this person can open, by organization then name. */
export function mine(db: Db | Tx, userId: string) {
  return openable(db, userId)
    .where(or(eq(organizationMembers.role, "owner"), isNotNull(workspaceMembers.userId)))
    .orderBy(asc(workspaces.organizationId), asc(workspaces.name), asc(workspaces.id));
}

/** `mine` as a page lists it. */
export async function listMine(db: Db | Tx, userId: string) {
  return (await mine(db, userId)).map((row) => ({ organizationId: row.organizationId, workspaceId: row.workspaceId, name: row.name, role: roleOf(row)! }));
}

/** The person's role over the organization as a whole, read live: `owner`, or null. */
export async function authorizeOrganization(db: Db | Tx, userId: string, organizationId: string): Promise<"owner" | null> {
  const [row] = await db
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId), eq(organizationMembers.role, "owner")));
  return row ? "owner" : null;
}

/** One of the organization's workspaces, by its name; NOT_FOUND for any other. */
export async function ownedWorkspace(db: Db | Tx, organizationId: string, workspaceId: string): Promise<{ name: string }> {
  const [found] = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId)));
  if (!found) throw new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));
  return found;
}

/**
 * For an entry that only a row names the workspace of (a file, an OAuth callback): `placed` was
 * read under SYSTEM from that row. Runs `work` in `{ userId, ...placed }` once `authorize` (under
 * the person alone) admits them there; null when it doesn't, or when there is no such row. Once
 * admitted, an organization the install refuses throws its refusal (`answerRefusal` answers it).
 */
export async function asMember<T>(
  db: Db,
  userId: string,
  placed: { organizationId: string; workspaceId: string } | undefined,
  work: () => Promise<T>,
): Promise<T | null> {
  if (!placed) return null;
  const role = await inScope({ userId }, () => authorize(db, userId, placed.organizationId, placed.workspaceId));
  if (!role) return null;
  refuseOrganization(db, placed.organizationId);
  return inScope({ userId, ...placed }, work);
}

/** Where a run is: its workspace and organization, read under SYSTEM from its row, which is all a caller names. It admits no one. */
export async function placeOfRun(db: Db, runId: string): Promise<{ organizationId: string; workspaceId: string } | undefined> {
  const [placed] = await inScope(SYSTEM, () =>
    db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(eq(runs.id, runId)),
  );
  return placed;
}
