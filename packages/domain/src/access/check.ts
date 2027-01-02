import { and, type Column, eq, exists, inArray, isNotNull, isNull, ne, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import {
  ACCESS_LEVELS,
  accessGrants,
  type AccessKind,
  agents,
  type AccessLevel,
  organizationMembers,
  runs,
  teamMembers,
  teams,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { privatePerson } from "../workspace/private-person.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { type CheckedKind, KINDS, READ_ONLY_VIEWS } from "./kinds.ts";

// Who has access to an item: the one check that lists, counts, searches and every use of an item go through, for people
// and their Jobs alike. An item is `workspace` (everyone who can open the workspace gets what that kind gives), `private`
// (its owner alone) or `custom` (its `access_grants` list). Its owner always manages its access; a Workspace or Custom
// item whose owner is gone, or can no longer open the workspace, counts as the organization's owner's, read when used.

/** Who asks: a person, or a Job working for one (`runs.owner_id`, read when used), with whoever approved the item it applies, if any. */
export type Caller = { db: Db | Tx; ownerId: string | Column; job?: { runId: string } | undefined; approvedBy?: string | undefined };

const MACHINES: readonly CheckedKind[] = ["runner", "harness"];

const above = (level: AccessLevel, than: AccessLevel) => ACCESS_LEVELS.indexOf(level) > ACCESS_LEVELS.indexOf(than);

/**
 * Whether `caller` has `level` on an item of `kind`, as a condition on its row: the `WHERE` clause of every list, count and
 * search of the kind. Read-only people never get more than View, and nothing of a Custom agent or trigger (`READ_ONLY_VIEWS`). A Job reads its person's private items only as their
 * own conversation they haven't shared (`privatePerson`), and an item it applies there counts as whoever approved it. Stem's Job with
 * nobody chatting with it reads nothing Private or Custom (`stemAlone`).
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
      and(eq(table.access, "private"), privateOwner(table.ownerId, caller), caller.job ? not(stemAlone(db, caller.job.runId)) : undefined),
      and(
        sql`${table.access} = 'custom'`,
        // Runners and harnesses are where work runs, not what it reads.
        caller.job && !MACHINES.includes(kind) ? not(stemAlone(db, caller.job.runId)) : undefined,
        or(eq(table.ownerId, person), custom(db, table.ownerId, person, { kind, id: table.id, workspaceId }, level)),
        // A Read-only person uses no agent or trigger: a team or everyone on its list never lets them in.
        READ_ONLY_VIEWS.includes(kind) ? undefined : or(hasRole(db, person, workspaceId), not(canRead(db, person, workspaceId))),
      ),
    ),
  )!;
}

/** A private item's owner: the person asking, or the person whose own unshared conversation the Job is. */
function privateOwner(ownerId: Column, { db, ownerId: asker, job, approvedBy }: Caller): SQL {
  const theirs = job ? sql`${ownerId} = (${privatePerson(db, job.runId)})` : sql`${ownerId} = ${asker}`;
  return and(theirs, job && approvedBy !== undefined ? eq(ownerId, approvedBy) : undefined)!;
}

/**
 * Whether the Job is Stem's with nobody chatting with it: its scheduled review, any trigger's but its chat, a consult of it, a workflow step
 * that runs it. It works
 * in everyone's workspace, so what it reads there is what everyone may read; in a person's own chat with it, it reads what they may.
 */
function stemAlone(db: Db | Tx, runId: string): SQL {
  const job = alias(runs, "stem_job");
  // A chat's Job, its own conversation: a Private schedule's is its own conversation too, with nobody in it.
  const chatting = sql`coalesce(${job.conversationId} = ${job.id} and ${job.def}->'trigger'->'field'->>'type' = 'chat', false)`;
  return exists(
    db
      .select({ one: sql`1` })
      .from(job)
      .innerJoin(agents, eq(agents.id, job.agentId))
      .where(and(eq(job.id, runId), eq(agents.builtIn, "assistant"), not(chatting))),
  );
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
 * Whether `person` has `level` on a Custom item, beside naming its owner (`ownsNow`): the organization's owner once its owner is gone, or its
 * list gives it, by name, through one of their teams in its workspace, or as everyone, while they can open the workspace. The built-in teams are
 * read from the role, never copied: Managers holds the managers and the organization's owner, Members the members, and Admins the organization's
 * owner and its own rows. One subquery reads the person's standing in the workspace once, so that the statement plans fast; `custom.test.ts` holds
 * it to the same answers as each piece read on its own.
 */
function custom(
  db: Db | Tx,
  ownerId: Column,
  person: string | Column | SQL,
  item: { kind: AccessKind; id: Column | string; workspaceId: Column | SQL | string },
  level: AccessLevel,
): SQL {
  // Aliased: `person` may be the outer statement's own `workspace_members.user_id` (`holders`).
  const [ws, member, signedUp, role] = [
    alias(workspaces, "custom_ws"),
    alias(organizationMembers, "custom_member"),
    alias(user, "custom_user"),
    alias(workspaceMembers, "custom_role"),
  ];
  const [grant, team, inTeam] = [alias(accessGrants, "custom_grant"), alias(teams, "custom_team"), alias(teamMembers, "custom_in_team")];
  const owner = eq(member.role, "owner");
  // `hasRole` of its owner, in the workspace read below.
  const [itsOwner, itsOwnerUser, itsOwnerRole] = [
    alias(organizationMembers, "custom_owner"),
    alias(user, "custom_owner_user"),
    alias(workspaceMembers, "custom_owner_role"),
  ];
  const ownerOpens = exists(
    db
      .select({ one: sql`1` })
      .from(itsOwner)
      .innerJoin(itsOwnerUser, and(eq(itsOwnerUser.id, itsOwner.userId), isNull(itsOwnerUser.archivedAt)))
      .leftJoin(itsOwnerRole, and(eq(itsOwnerRole.workspaceId, ws.id), eq(itsOwnerRole.userId, itsOwner.userId)))
      .where(
        and(eq(itsOwner.organizationId, ws.organizationId), eq(itsOwner.userId, ownerId), or(eq(itsOwner.role, "owner"), ne(itsOwnerRole.role, "reader"))),
      ),
  );
  // Managers and Members match the role by name ("manager" + "s"); the organization's owner is in Managers and Admins, and never in Members.
  const listed = exists(
    db
      .select({ one: sql`1` })
      .from(grant)
      .leftJoin(team, and(eq(team.id, grant.teamId), eq(team.workspaceId, ws.id)))
      .leftJoin(inTeam, and(eq(inTeam.teamId, team.id), eq(inTeam.userId, member.userId)))
      .where(
        and(
          eq(grant.workspaceId, ws.id),
          eq(grant.itemType, item.kind),
          eq(grant.itemId, item.id),
          inArray(grant.level, ACCESS_LEVELS.slice(ACCESS_LEVELS.indexOf(level))),
          or(
            eq(grant.userId, member.userId),
            eq(grant.everyone, true),
            isNotNull(inTeam.teamId),
            sql`case when ${owner} then ${team.builtin} in ('managers', 'admins') else ${team.builtin} = ${role.role} || 's' end`,
          ),
        ),
      ),
  );
  return exists(
    db
      .select({ one: sql`1` })
      .from(ws)
      .innerJoin(member, and(eq(member.organizationId, ws.organizationId), eq(member.userId, person)))
      .leftJoin(signedUp, and(eq(signedUp.id, member.userId), isNull(signedUp.archivedAt)))
      .leftJoin(role, and(eq(role.workspaceId, ws.id), eq(role.userId, member.userId)))
      .where(
        and(
          eq(ws.id, item.workspaceId),
          or(
            // Its owner gone, or no longer able to open the workspace: the organization's owner's.
            and(owner, not(ownerOpens)),
            // `canRead`, and its list.
            and(isNotNull(signedUp.id), or(owner, isNotNull(role.role)), listed),
          ),
        ),
      ),
  );
}
