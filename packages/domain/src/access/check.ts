import { and, type Column, eq, exists, inArray, not, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  ACCESS_LEVELS,
  accessGrants,
  type AccessKind,
  type AccessLevel,
  agents,
  organizationMembers,
  runs,
  teamMembers,
  teams,
  triggers,
  workspaces,
} from "../db/schema.ts";
import { privatePerson } from "../workspace/access.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";

// Who has access to an item: the one check that lists, counts, searches and every use of an item go through, for people
// and their Jobs alike. An item is `workspace` (everyone who can open the workspace gets what that kind gives), `private`
// (its owner alone) or `custom` (its `access_grants` list). Its owner always manages its access; a Workspace or Custom
// item whose owner is gone, or can no longer open the workspace, counts as the organization's owner's, read when used.

/** Who asks: a person, or a Job working for one (`runs.owner_id`, read when used), with whoever approved the item it applies, if any. */
export type Caller = { db: Db | Tx; ownerId: string | Column; job?: { runId: string } | undefined; approvedBy?: string | undefined };

/** Where a kind keeps its access and owner, which workspace an item is in, and what Workspace gives everyone of it. */
type Kind = { table: typeof agents | typeof triggers; workspaceId: Column | SQL; gives: AccessLevel };

const KINDS = {
  agent: { table: agents, workspaceId: agents.workspaceId, gives: "edit" },
  trigger: { table: triggers, workspaceId: sql`(select ${agents.workspaceId} from ${agents} where ${agents.id} = ${triggers.agentId})`, gives: "edit" },
} satisfies Partial<Record<AccessKind, Kind>>;

/** The kinds this check covers so far: the others still keep their own (`access/readers.test.ts`). */
export type CheckedKind = keyof typeof KINDS;

/**
 * Whether everyone who can open the workspace may view an item of `kind`: Workspace, or Custom with everyone on its list.
 * What its name, its counts and what others may use of it go by. No db: it embeds in any statement.
 */
export function everyone(kind: CheckedKind): SQL {
  const { table, workspaceId } = KINDS[kind];
  // Literals, no parameters: the same text twice in one statement (a `select distinct` ordered by it) is one expression.
  const listed = sql`exists (select 1 from ${accessGrants} where ${accessGrants.workspaceId} = ${workspaceId} and ${accessGrants.itemType} = ${sql.raw(`'${kind}'`)} and ${accessGrants.itemId} = ${table.id} and ${accessGrants.everyone})`;
  return sql`(${table.access} = 'workspace' or (${table.access} = 'custom' and ${listed}))`;
}

/** Restricted: not everyone may view it (`everyone`). */
export const restricted = (kind: CheckedKind): SQL => not(everyone(kind));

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
      // No kind may be Custom yet: its list is read here for when one can.
      and(sql`${table.access} = 'custom'`, or(owns, granted(db, person, { kind, id: table.id, workspaceId }, level))),
    ),
  )!;
}

/** A private item's owner: the person asking, or the person whose own unshared conversation the Job is. */
function privateOwner(ownerId: Column, { db, ownerId: asker, job, approvedBy }: Caller): SQL {
  const theirs = job ? sql`${ownerId} = (${privatePerson(db, job.runId)})` : sql`${ownerId} = ${asker}`;
  return and(theirs, job && approvedBy !== undefined ? eq(ownerId, approvedBy) : undefined)!;
}

/** Whether `person` owns the item now: named its owner, or the organization's owner once its owner is gone or can no longer open the workspace. */
function ownsNow(db: Db | Tx, ownerId: Column, person: string | Column | SQL, workspaceId: Column | SQL): SQL {
  const organizationOwner = exists(
    db
      .select({ one: sql`1` })
      .from(workspaces)
      .innerJoin(organizationMembers, eq(organizationMembers.organizationId, workspaces.organizationId))
      .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.userId, person), eq(organizationMembers.role, "owner"))),
  );
  return or(eq(ownerId, person), and(not(hasRole(db, ownerId, workspaceId)), organizationOwner))!;
}

/** Whether a Custom item's list gives `person` `level`: by name, through one of their teams in its workspace, or as everyone, while they can open the workspace. */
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
            or(eq(accessGrants.userId, person), eq(accessGrants.everyone, true), inArray(accessGrants.teamId, theirTeams)),
          ),
        ),
    ),
  )!;
}
