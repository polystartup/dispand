import { and, type Column, eq, exists, inArray, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import {
  ACCESS_LEVELS,
  accessGrants,
  type AccessKind,
  type AccessLevel,
  organizationMembers,
  runs,
  teamMembers,
  teams,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { type CheckedKind, KINDS } from "./kinds.ts";

// Who has access to an item: the one check that lists, counts, searches and every use of an item go through, for people
// and their Jobs alike. An item is `workspace` (everyone who can open the workspace gets what that kind gives), `private`
// (its owner alone) or `custom` (its `access_grants` list). Its owner always manages its access; a Workspace or Custom
// item whose owner is gone, or can no longer open the workspace, counts as the organization's owner's, read when used.

/** Who asks: a person, or a Job working for one (`runs.owner_id`, read when used), with whoever approved the item it applies, if any. */
export type Caller = { db: Db | Tx; ownerId: string | Column; job?: { runId: string } | undefined; approvedBy?: string | undefined };

const above = (level: AccessLevel, than: AccessLevel) => ACCESS_LEVELS.indexOf(level) > ACCESS_LEVELS.indexOf(than);

/**
 * Whether `caller` has `level` on an item of `kind`, as a condition on its row: the `WHERE` clause of every list, count and
 * search of the kind. Read-only people never get more than View. A Job reads its person's private items only as their
 * own conversation they haven't shared (`privatePerson`), and an item it applies there counts as whoever approved it.
 */
export function accessible(kind: CheckedKind, caller: Caller, level: AccessLevel): SQL {
  const { table, workspaceId, gives } = KINDS[kind];
  const { db } = caller;
  const person = caller.job ? sql`(select ${runs.ownerId} from ${runs} where ${runs.id} = ${caller.job.runId})` : caller.ownerId;
  const owns = ownsNow(db, table.ownerId, person, workspaceId);
  return and(
    above(level, "view") ? or(hasRole(db, person, workspaceId), not(canRead(db, person, workspaceId))) : undefined,
    or(
      and(eq(table.access, "workspace"), above(level, gives) ? owns : undefined),
      and(eq(table.access, "private"), privateOwner(table.ownerId, caller)),
      and(sql`${table.access} = 'custom'`, or(owns, granted(db, person, { kind, id: table.id, workspaceId }, level))),
    ),
  )!;
}

/** A private item's owner: the person asking, or the person whose own unshared conversation the Job is. */
function privateOwner(ownerId: Column, { db, ownerId: asker, job, approvedBy }: Caller): SQL {
  const theirs = job ? sql`${ownerId} = (${privatePerson(db, job.runId)})` : sql`${ownerId} = ${asker}`;
  return and(theirs, job && approvedBy !== undefined ? eq(ownerId, approvedBy) : undefined)!;
}

/** Whether `person` is the organization's owner of the workspace. */
const isOrganizationOwner = (db: Db | Tx, person: string | Column | SQL, workspaceId: Column | SQL | string) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(workspaces)
      .innerJoin(organizationMembers, eq(organizationMembers.organizationId, workspaces.organizationId))
      .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.userId, person), eq(organizationMembers.role, "owner"))),
  );

/** Whether `person` owns the item now: named its owner, or the organization's owner once its owner is gone or can no longer open the workspace. */
function ownsNow(db: Db | Tx, ownerId: Column, person: string | Column | SQL, workspaceId: Column | SQL): SQL {
  return or(eq(ownerId, person), and(not(hasRole(db, ownerId, workspaceId)), isOrganizationOwner(db, person, workspaceId)))!;
}

/**
 * Whether a Custom item's list gives `person` `level`: by name, through one of their teams in its workspace, or as everyone, while they can open the workspace.
 * The built-in teams are read from the role, never copied: Managers holds the managers and the organization's owner, Members the members, and Admins
 * the organization's owner and its own rows.
 */
function granted(
  db: Db | Tx,
  person: string | Column | SQL,
  item: { kind: AccessKind; id: Column | string; workspaceId: Column | SQL | string },
  level: AccessLevel,
): SQL {
  const theirTeams = db
    .select({ id: teamMembers.teamId })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.userId, person), eq(teams.workspaceId, item.workspaceId)));
  // Aliased: `person` may be the outer statement's own `workspace_members.user_id` (`holders`).
  const roleOf = alias(workspaceMembers, "role_of");
  const role = (r: "manager" | "member") =>
    exists(
      db
        .select({ one: sql`1` })
        .from(roleOf)
        .where(and(eq(roleOf.userId, person), eq(roleOf.workspaceId, item.workspaceId), eq(roleOf.role, r))),
    );
  const owner = isOrganizationOwner(db, person, item.workspaceId);
  const byRole = db
    .select({ id: teams.id })
    .from(teams)
    .where(
      and(
        eq(teams.workspaceId, item.workspaceId),
        or(
          and(eq(teams.builtin, "managers"), or(role("manager"), owner)),
          and(eq(teams.builtin, "members"), role("member"), not(owner)),
          and(eq(teams.builtin, "admins"), owner),
        ),
      ),
    );
  return and(
    canRead(db, person, item.workspaceId),
    exists(
      db
        .select({ one: sql`1` })
        .from(accessGrants)
        .where(
          and(
            eq(accessGrants.workspaceId, item.workspaceId),
            eq(accessGrants.itemType, item.kind),
            eq(accessGrants.itemId, item.id),
            inArray(accessGrants.level, ACCESS_LEVELS.slice(ACCESS_LEVELS.indexOf(level))),
            or(
              eq(accessGrants.userId, person),
              eq(accessGrants.everyone, true),
              inArray(accessGrants.teamId, theirTeams),
              inArray(accessGrants.teamId, byRole),
            ),
          ),
        ),
    ),
  )!;
}
