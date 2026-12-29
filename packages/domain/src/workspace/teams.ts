import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { organizationMembers, teamMembers, teams as teamsTable, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, memberProcedure, permittedTo } from "../rpc/context.ts";
import { StorableText } from "../text.ts";
import { canRead } from "./authorize.ts";
import { can } from "./permissions.ts";

// A workspace team: a named list of a workspace's people. It gives no right: nothing reads one to decide who may do something.

const Name = z.string().trim().min(1).pipe(StorableText(80));

/** The built-in teams' names, in English and in French, whatever the case: no team takes one. */
const KEPT_NAMES = new Set(["admins", "managers", "members", "read-only", "administrateurs", "gestionnaires", "membres", "lecture seule"]);
export const keptTeamName = (name: string): boolean => KEPT_NAMES.has(name.trim().toLowerCase());
const Description = z.string().trim().pipe(StorableText(500));
/** What a person gives a team, for an archive to hold one to (`archive/setup.ts`). */
export const TeamFields = z.object({ name: Name, description: Description.nullable() });
const People = z.array(z.string().min(1));

type Caller = InitialContext & Admitted;

/** Who is in the workspace's teams, by team then person: only people who can open the workspace now, whatever rows are left. */
export function teamPeople(db: Db, workspaceId: string) {
  return db
    .select({ id: teamsTable.id, team: teamsTable.name, userId: teamMembers.userId, name: user.name })
    .from(teamMembers)
    .innerJoin(teamsTable, eq(teamsTable.id, teamMembers.teamId))
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(and(eq(teamsTable.workspaceId, workspaceId), isNull(teamsTable.builtin), canRead(db, teamMembers.userId, workspaceId)))
    .orderBy(asc(sql`lower(${teamsTable.name})`), asc(user.name), asc(user.id));
}

/**
 * Ends the person's team memberships in these workspaces: every path that ends their access to one calls it, in the same
 * transaction, so being added back later restores none (`teams.test.ts` checks the files that do).
 */
export async function leaveTeams(tx: Tx, workspaceIds: SQLWrapper | string[], userId: string, by: string): Promise<void> {
  const theirs = tx.select({ id: teamsTable.id }).from(teamsTable).where(inArray(teamsTable.workspaceId, workspaceIds));
  await tx.delete(teamMembers).where(and(eq(teamMembers.userId, userId), inArray(teamMembers.teamId, theirs)));
  await leaveTeamRequests(tx, theirs, [userId], { ownerId: by, actor: { type: "user", userId: by } });
}

/** What pages' requests to these teams wait on from people out of them, closed (`pages/requests.ts`), loaded when used: the pages' modules load this one. */
async function leaveTeamRequests(tx: Tx, teamIds: SQLWrapper | string[], userIds: string[] | undefined, by: AuditBy): Promise<void> {
  const { leaveTeamRequests: leave } = await import("../pages/requests.ts");
  await leave(tx, teamIds, userIds, by);
}

/** The workspace's teams with their people, never their e-mails. */
export const teams = memberProcedure.handler(async ({ context }) => {
  const { workspaceId } = context.access;
  const rows = await context.db
    .select({ id: teamsTable.id, name: teamsTable.name, description: teamsTable.description })
    .from(teamsTable)
    .where(and(eq(teamsTable.workspaceId, workspaceId), isNull(teamsTable.builtin)))
    .orderBy(asc(sql`lower(${teamsTable.name})`));
  const people = await teamPeople(context.db, workspaceId);
  return rows.map((t) => ({ ...t, people: people.filter((p) => p.id === t.id).map(({ userId, name }) => ({ userId, name })) }));
});

/**
 * One change of a team, in its transaction: a person's, or a Job's only as an item whose approver (`approvedBy`) manages
 * teams, read once the write is made, whoever stands behind the Job. A name another team has is refused by name, a built-in team's (`keptTeamName`) too.
 */
async function change<T extends { id: string }>(context: Caller, name: string | undefined, work: (tx: Tx) => Promise<T>): Promise<T> {
  if (name !== undefined && keptTeamName(name)) throw new ORPCError("CONFLICT", message("workspace.teamNameKept"));
  try {
    return await context.db.transaction(async (tx) => {
      const done = await work(tx);
      if (context.job && !(await can(tx, context.access.workspaceId, context.approvedBy, "teams")))
        throw new ORPCError("FORBIDDEN", message("workspace.approverOnly"));
      await context.pageAct?.(tx, done.id);
      return done;
    });
  } catch (err) {
    if (name !== undefined && uniqueConstraint(err) !== null) throw new ORPCError("CONFLICT", message("workspace.teamNameTaken", { name }));
    throw err;
  }
}

/** Who made a change, as its Audit row names them. */
type AuditBy = Pick<Parameters<typeof recordAudit>[1], "ownerId" | "actor" | "jobId">;

const audited = (tx: Tx, context: Caller, action: AuditAction, id: string, details: AuditDetails) =>
  recordAudit(tx, { ...calledBy(context), action, resource: { type: "team", id }, details });

/**
 * The organization's owner may have no `workspace_members` row: an add holds their organization row until the commit, so a
 * transfer of theirs waits and then takes them out. Taken before the team row is written or locked, as a workspace's deletion
 * locks the workspace and then the owner.
 */
const lockOwner = (tx: Tx, workspaceId: string) =>
  tx
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId))
    .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.role, "owner")))
    .for("share", { of: organizationMembers });

/** Adds `people`, once each can open the workspace now: another refuses the write. Returns those who weren't in it. */
async function add(tx: Tx, workspaceId: string, teamId: string, people: string[]): Promise<string[]> {
  if (!people.length) return [];
  const ids = [...new Set(people)];
  // Held until the commit: a removal under way ends first and is read below, a later one finds the rows added here.
  await tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), inArray(workspaceMembers.userId, ids)))
    .for("share");
  const here = await tx
    .select({ id: user.id })
    .from(user)
    .where(and(inArray(user.id, ids), canRead(tx, user.id, workspaceId)));
  if (here.length !== ids.length) throw new ORPCError("BAD_REQUEST", message("workspace.teamPersonGone"));
  const added = await tx
    .insert(teamMembers)
    .values(ids.map((userId) => ({ teamId, userId })))
    .onConflictDoNothing()
    .returning({ userId: teamMembers.userId });
  return added.map((r) => r.userId);
}

const missing = () => new ORPCError("NOT_FOUND", message("workspace.teamNotFound"));
// The built-in teams are changed on the teams and permissions page alone.
const ofWorkspace = (context: Caller, id: string) =>
  and(eq(teamsTable.id, id), eq(teamsTable.workspaceId, context.access.workspaceId), isNull(teamsTable.builtin));

export const createTeam = permittedTo("teams")
  .input(z.object({ name: Name, description: Description.optional(), people: People }))
  .handler(({ input: { name, description, people }, context }) =>
    change(context, name, async (tx) => {
      const { workspaceId } = context.access;
      const id = newId("team");
      if (people.length) await lockOwner(tx, workspaceId);
      await tx.insert(teamsTable).values({ id, workspaceId, name, description: description || null });
      const added = await add(tx, workspaceId, id, people);
      await audited(tx, context, "team.created", id, { teamName: name, peopleAdded: added.length, ...(added.length ? { addedUserIds: added } : {}) });
      return { id };
    }),
  );

/** Changes a team by what it names alone, never by a full list, so two people's edits don't undo each other. A person both removed and added stays. */
export const updateTeam = permittedTo("teams")
  .input(z.object({ id: z.string(), name: Name.optional(), description: Description.nullish(), add: People.optional(), remove: People.optional() }))
  .handler(async ({ input, context }) => {
    const done = await change(context, input.name, async (tx) => {
      const { id } = input;
      if (input.add?.length) await lockOwner(tx, context.access.workspaceId);
      const [was] = await tx.select().from(teamsTable).where(ofWorkspace(context, id)).for("update");
      if (!was) throw missing();
      const name = input.name ?? was.name;
      const description = input.description === undefined ? was.description : input.description || null;
      const adding = input.add ?? [];
      const added = await add(tx, was.workspaceId, id, adding);
      const leaving = (input.remove ?? []).filter((userId) => !adding.includes(userId));
      const removed = (
        await tx
          .delete(teamMembers)
          .where(and(eq(teamMembers.teamId, id), inArray(teamMembers.userId, leaving)))
          .returning({ userId: teamMembers.userId })
      ).map((r) => r.userId);
      await leaveTeamRequests(tx, [id], removed, calledBy(context));
      if (name === was.name && description === was.description && !added.length && !removed.length) return { id };
      await tx.update(teamsTable).set({ name, description, updatedAt: new Date() }).where(eq(teamsTable.id, id));
      await audited(tx, context, "team.updated", id, {
        teamName: name,
        ...(name === was.name ? {} : { previousName: was.name }),
        peopleAdded: added.length,
        peopleRemoved: removed.length,
        ...(added.length ? { addedUserIds: added } : {}),
        ...(removed.length ? { removedUserIds: removed } : {}),
      });
      return { id };
    });
    // What waited on whoever left it is gone from their Inbox.
    context.engine.questionChanged(context.access.workspaceId);
    return done;
  });

/** Deletes a team: its people keep their access. */
export const deleteTeam = permittedTo("teams")
  .input(z.object({ id: z.string() }))
  .handler(async ({ input: { id }, context }) => {
    const done = await change(context, undefined, async (tx) => {
      const [was] = await tx.delete(teamsTable).where(ofWorkspace(context, id)).returning({ name: teamsTable.name });
      if (!was) throw missing();
      await leaveTeamRequests(tx, [id], undefined, calledBy(context));
      await audited(tx, context, "team.deleted", id, { teamName: was.name });
      return { id };
    });
    context.engine.questionChanged(context.access.workspaceId);
    return done;
  });
