import { createHash } from "node:crypto";
import { and, asc, eq, exists, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { accessGrants, type AccessLevel, organizationMembers, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { hasRole } from "../workspace/authorize.ts";
import { openTrigger } from "../triggers/access.ts";
import { accessible, type Caller } from "./check.ts";
import { type CheckedKind, KINDS } from "./kinds.ts";

// What the "Who has access" dialog reads and writes of an item, whatever its kind: the procedures (`access/procedures.ts`)
// go through these, and every right in them is `accessible`'s (`check.ts`).

export type Item = { kind: CheckedKind; id: string };
export type Setting = "private" | "workspace" | "custom";
export type Subject = { userId: string } | { teamId: string } | { everyone: true };
export type Grant = { subject: Subject; level: AccessLevel };

/** Whether `viewer` may open an item of `kind`: a trigger, only with its agent (`openTrigger`). */
const opens = (kind: CheckedKind, viewer: Caller) => (kind === "trigger" ? openTrigger(viewer) : accessible(kind, viewer, "view"));

/** The item as the dialog reads it, in its workspace: undefined when there is none of that id there, or `viewer` may not open it. */
export async function itemRow(db: Db | Tx, workspaceId: string, item: Item, viewer?: Caller) {
  const { table, name, workspaceId: of } = KINDS[item.kind];
  const [row] = await db
    .select({ name, ownerId: table.ownerId, access: table.access })
    .from(table)
    .where(and(eq(table.id, item.id), sql`${of} = ${workspaceId}`, viewer ? opens(item.kind, viewer) : undefined));
  return row;
}

/** Whether `caller` has `level` on the item, by the one check. */
export async function hasLevel(caller: Caller, workspaceId: string, item: Item, level: AccessLevel): Promise<boolean> {
  const { table, workspaceId: of } = KINDS[item.kind];
  const [row] = await caller.db
    .select({ one: sql`1` })
    .from(table)
    .where(and(eq(table.id, item.id), sql`${of} = ${workspaceId}`, accessible(item.kind, caller, level)));
  return !!row;
}

/** Which of `ids` the caller has `level` on: `hasLevel` for many items of one kind, in one statement. */
export async function withLevel(caller: Caller, workspaceId: string, kind: Item["kind"], ids: string[], level: AccessLevel): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { table, workspaceId: of } = KINDS[kind];
  const rows = await caller.db
    .select({ id: table.id })
    .from(table)
    .where(and(inArray(table.id, ids), sql`${of} = ${workspaceId}`, accessible(kind, caller, level)));
  return new Set(rows.map((r) => r.id));
}

/** Everyone of the workspace who has `level` on the item now, by id: each person through the one check, in one statement. */
export async function holders(db: Db | Tx, workspaceId: string, item: Item, level: AccessLevel): Promise<string[]> {
  const { table, workspaceId: of } = KINDS[item.kind];
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        isNotNull(workspaceMembers.role),
        exists(
          db
            .select({ one: sql`1` })
            .from(table)
            .where(and(eq(table.id, item.id), sql`${of} = ${workspaceId}`, accessible(item.kind, { db, ownerId: workspaceMembers.userId }, level))),
        ),
      ),
    );
  const owner = await organizationOwner(db, workspaceId);
  const ids = rows.map((r) => r.userId);
  // The organization's owner has no membership row of the workspace, and opens it all the same.
  if (owner && !ids.includes(owner.userId) && (await hasLevel({ db, ownerId: owner.userId }, workspaceId, item, level))) ids.push(owner.userId);
  // By code unit: the same people read in the same order (`checksOf`).
  return ids.sort((a, b) => Number(a > b) - Number(a < b));
}

/** The workspace's organization's owner, by id and name. */
export async function organizationOwner(db: Db | Tx, workspaceId: string) {
  const [row] = await db
    .select({ userId: user.id, name: user.name })
    .from(workspaces)
    .innerJoin(organizationMembers, and(eq(organizationMembers.organizationId, workspaces.organizationId), eq(organizationMembers.role, "owner")))
    .innerJoin(user, eq(user.id, organizationMembers.userId))
    .where(eq(workspaces.id, workspaceId));
  return row;
}

/** Who owns the item now: its owner, or the organization's owner once its owner is gone or can no longer open the workspace (`check.ts`). */
export async function ownerNow(db: Db | Tx, workspaceId: string, ownerId: string | null) {
  if (ownerId) {
    const [named] = await db
      .select({ userId: user.id, name: user.name })
      .from(user)
      .where(and(eq(user.id, ownerId), hasRole(db, user.id, workspaceId)));
    if (named) return named;
  }
  return (await organizationOwner(db, workspaceId)) ?? null;
}

/**
 * The items whose list names the team, as `reader` may be told of them: by name when they may open it, else only whose it is
 * (`ownerNow`), so there is someone to ask. A kind the check doesn't cover yet is left out: no list of one is written.
 */
export async function listsNaming(db: Db | Tx, workspaceId: string, teamId: string, reader: Caller): Promise<({ name: string } | { owner: string | null })[]> {
  const named = await db
    .selectDistinct({ kind: accessGrants.itemType, id: accessGrants.itemId })
    .from(accessGrants)
    .where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, teamId)));
  const found: ({ name: string } | { owner: string | null })[] = [];
  for (const { kind, id } of named) {
    if (!(kind in KINDS)) continue;
    const item = { kind: kind as CheckedKind, id };
    const row = await itemRow(db, workspaceId, item);
    if (!row) continue;
    // Named only to who may open it: a trigger, with its agent (`opens`).
    const { table } = KINDS[item.kind];
    const [open] = await db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.id, id), opens(item.kind, reader)));
    found.push(open ? { name: row.name } : { owner: (await ownerNow(db, workspaceId, row.ownerId))?.name ?? null });
  }
  return found;
}

/** A Custom item's list, in a fixed order. */
export async function grantsOf(db: Db | Tx, workspaceId: string, item: Item): Promise<Grant[]> {
  const rows = await db
    .select({ userId: accessGrants.userId, teamId: accessGrants.teamId, everyone: accessGrants.everyone, level: accessGrants.level })
    .from(accessGrants)
    .where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.itemType, item.kind), eq(accessGrants.itemId, item.id)))
    .orderBy(asc(accessGrants.id));
  return rows.map((r) => ({
    subject: r.userId ? { userId: r.userId } : r.teamId ? { teamId: r.teamId } : { everyone: true as const },
    level: r.level,
  }));
}

const subjectKey = (s: Subject) => ("userId" in s ? `u:${s.userId}` : "teamId" in s ? `t:${s.teamId}` : "e");

/** What a save is checked against: the item's setting, owner and list as they stand, as a hash, so a save over a changed one is refused. */
export function versionOf(setting: Setting, ownerId: string | null, grants: Grant[]): string {
  // By code unit, whatever the locale: the same list hashes the same everywhere.
  const list = grants.map((g) => `${subjectKey(g.subject)}=${g.level}`).sort((a, b) => Number(a > b) - Number(a < b));
  return createHash("sha256")
    .update(JSON.stringify([setting, ownerId, list]))
    .digest("base64url")
    .slice(0, 22);
}
