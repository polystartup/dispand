import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  type BuiltinTeam,
  organizationMembers,
  type Permission,
  PERMISSIONS,
  teamMembers,
  teamPermissions,
  teams as teamsTable,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { StorableText } from "../text.ts";
import { listsNaming } from "../access/items.ts";
import { canRead, hasRole } from "./authorize.ts";
import { can, ensureBuiltinTeams, isAdmin, permissionsOf, STARTING } from "./permissions.ts";

// A workspace team: a named list of a workspace's people, which gives them the permissions it holds (`permissions.ts`). Only
// Admins change what a team holds, and who is in Admins, each as a person's own act. Nobody but an Admin adds people to a team
// that holds a permission they don't. A Job, an approved item or a page changes only a team that holds none.

const Name = z.string().trim().min(1).pipe(StorableText(80));

/** The built-in teams' names, in English and in French, whatever the case: no team takes one. */
const KEPT_NAMES = new Set(["admins", "managers", "members", "read-only", "administrateurs", "gestionnaires", "membres", "lecture seule"]);
export const keptTeamName = (name: string): boolean => KEPT_NAMES.has(name.trim().toLowerCase());
const Description = z.string().trim().pipe(StorableText(500));
/** What a person gives a team, for an archive to hold one to (`archive/setup.ts`). */
export const TeamFields = z.object({ name: Name, description: Description.nullable() });
/** One change names at most 500 people. */
const People = z.array(z.string().min(1)).max(500);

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
 * Holds each person, by id, until the commit: adding them to a team shares it (`add`), taking them out of a workspace or
 * changing their role takes it alone (`removeAssignments`, `leaveTeams`, `assign`, `setRole`), so adding someone to a team
 * waits for a removal or role change of the same person, and a removal and a role change of one person go one after the
 * other. An advisory lock: one key for the person, whichever rows of theirs a path writes. Taken in id order, after the
 * organization's owner and a team's row (Admins' included), and before the person's workspace row, which is only ever
 * written, never locked by a read (`teams.test.ts` checks each path's order).
 */
export async function holdPeople(tx: Tx, userIds: string[], mode: "share" | "alone"): Promise<void> {
  for (const id of [...userIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    await tx.execute(
      mode === "share"
        ? sql`select pg_advisory_xact_lock_shared(hashtext(${`dispand:person:${id}`}))`
        : sql`select pg_advisory_xact_lock(hashtext(${`dispand:person:${id}`}))`,
    );
}

/**
 * Ends the person's team memberships in these workspaces: every path that ends their access to one calls it, in the same
 * transaction, so being added back later restores none (`teams.test.ts` checks the files that do).
 */
export async function leaveTeams(tx: Tx, workspaceIds: SQLWrapper | string[], userId: string, by: string): Promise<void> {
  await holdPeople(tx, [userId], "alone");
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
  const held = await heldBy(context.db, workspaceId);
  return rows.map((t) => ({
    ...t,
    permissions: PERMISSIONS.filter((p) => held.some((h) => h.teamId === t.id && h.permission === p)),
    people: people.filter((p) => p.id === t.id).map(({ userId, name }) => ({ userId, name })),
  }));
});

/**
 * Whom a team may take, for its picker: everyone who can open the workspace now, by id and name, never an e-mail or a role,
 * and whether they read only (in a team, but never an Admin). Anyone who may manage teams, never a Job.
 */
export const teamCandidates = permittedTo("teams")
  .use(notJob)
  .handler(async ({ context }) => {
    const { workspaceId } = context.access;
    // Apart from the `user` that `canRead` reads inside.
    const candidate = alias(user, "candidate");
    const rows = await context.db
      .select({ id: candidate.id, name: candidate.name })
      .from(candidate)
      .where(canRead(context.db, candidate.id, workspaceId))
      .orderBy(asc(candidate.name), asc(candidate.id));
    // A reader by role, but the organization's owner, whose role is theirs whatever their workspace row says.
    const [readers, [owner]] = await Promise.all([
      context.db
        .select({ id: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, "reader"))),
      ownerOf(context.db, workspaceId),
    ]);
    return rows.map(({ id, name }) => ({ id, name, readOnly: id !== owner?.userId && readers.some((r) => r.id === id) }));
  });

/** What each of the workspace's teams holds, built-in ones included. */
const heldBy = (db: Db | Tx, workspaceId: string, teamId?: string) =>
  db
    .select({ teamId: teamPermissions.teamId, permission: teamPermissions.permission })
    .from(teamPermissions)
    .innerJoin(teamsTable, eq(teamsTable.id, teamPermissions.teamId))
    .where(and(eq(teamsTable.workspaceId, workspaceId), teamId ? eq(teamsTable.id, teamId) : undefined));

/**
 * The call isn't a person's own act on the Teams and permissions page or through their own API access: a Job's, an approved
 * proposal item's, a page's, or one Dispand makes by itself. Such a call changes no team that holds a permission.
 */
const notByHand = (c: Caller) => !!(c.job || c.approvedBy || c.fromPage || c.pageAct || c.pageApprover || c.autoUpdate || c.approvedFix);

/** Refuses a change of a team that holds a permission, unless a person makes it by hand: read under the team's row lock, which `setTeamPermission` takes too. */
async function plainUnlessByHand(tx: Tx, context: Caller, teamId: string): Promise<void> {
  if (notByHand(context) && (await heldBy(tx, context.access.workspaceId, teamId)).length)
    throw new ORPCError("FORBIDDEN", message("workspace.teamHasPermissions"));
}

/** Refuses adding people to a team that holds a permission the caller doesn't, themselves included; Admins pass. */
async function givesNoMore(tx: Tx, context: Caller, teamId: string, name: string): Promise<void> {
  const { workspaceId } = context.access;
  const held = await heldBy(tx, workspaceId, teamId);
  if (!held.length || (await isAdmin(tx, workspaceId, context.actorId))) return;
  const mine = await permissionsOf(tx, workspaceId, context.actorId);
  if (held.some((h) => !mine.includes(h.permission))) throw new ORPCError("FORBIDDEN", message("workspace.teamGivesMore", { team: name }));
}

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
async function lockOwner(tx: Tx, workspaceId: string) {
  const held = await tx
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId))
    .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.role, "owner")))
    .for("share", { of: organizationMembers });
  // An organization always has an owner: a lock that holds none refuses rather than go on unheld.
  if (!held.length) throw new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));
  return held;
}

/** Adds `people`, once each can open the workspace now: another refuses the write. Returns those who weren't in it. */
async function add(tx: Tx, workspaceId: string, teamId: string, people: string[]): Promise<string[]> {
  if (!people.length) return [];
  const ids = [...new Set(people)];
  // Held until the commit: a removal or a role change under way ends first and is read below, a later one finds the rows added here.
  await holdPeople(tx, ids, "share");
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
      await plainUnlessByHand(tx, context, id);
      if (input.add?.length) await givesNoMore(tx, context, id, was.name);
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
      const [was] = await tx.select({ name: teamsTable.name }).from(teamsTable).where(ofWorkspace(context, id)).for("update");
      if (!was) throw missing();
      await plainUnlessByHand(tx, context, id);
      // A team a list names stays until it is taken off: who has access never changes without anyone choosing it.
      // A Job is told no item by name, only whose: an approval to delete the team opens nothing to it.
      const naming = await listsNaming(tx, context.access.workspaceId, id, { db: tx, ownerId: context.job ? "" : context.actorId });
      if (naming.length) {
        const items = naming.flatMap((n) => ("name" in n ? [n.name] : [])).join(", ");
        const owners = [...new Set(naming.flatMap((n) => ("owner" in n ? [n.owner ?? ""] : [])))].join(", ");
        const key = !owners ? "workspace.teamInLists" : items ? "workspace.teamInListsAndHidden" : "workspace.teamInHiddenLists";
        throw new ORPCError("CONFLICT", message(key, { items, owners }));
      }
      await tx.delete(teamsTable).where(eq(teamsTable.id, id));
      await leaveTeamRequests(tx, [id], undefined, calledBy(context));
      await audited(tx, context, "team.deleted", id, { teamName: was.name });
      return { id };
    });
    context.engine.questionChanged(context.access.workspaceId);
    return done;
  });

/** The workspace's organization's owner, by id and name. */
export const ownerOf = (db: Db | Tx, workspaceId: string) =>
  db
    .select({ userId: user.id, name: user.name })
    .from(organizationMembers)
    .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId))
    .innerJoin(user, eq(user.id, organizationMembers.userId))
    .where(and(eq(workspaces.id, workspaceId), eq(organizationMembers.role, "owner")));

export const adminOnly = () => new ORPCError("FORBIDDEN", message("workspace.adminOnly"));

/** The workspace's built-in team row, once `ensureBuiltinTeams` made it, locked as `setTeamPermission` and `updateAdmins` change it. */
export const builtinRow = (tx: Tx, workspaceId: string, builtin: BuiltinTeam) =>
  tx
    .select({ id: teamsTable.id, name: teamsTable.name, builtin: teamsTable.builtin })
    .from(teamsTable)
    .where(and(eq(teamsTable.workspaceId, workspaceId), eq(teamsTable.builtin, builtin)))
    .for("update");

/**
 * Admins, Managers and Members, each with what it holds (a workspace with no row of one yet: what it starts with) and, for
 * Admins alone, its people by name: the organization's owner first, read from their role, then those an Admin added who still
 * hold a role (a Read-only person is no Admin). `viewerIsAdmin`: whether the caller may change them.
 */
export const builtinTeams = memberProcedure.use(notJob).handler(async ({ context }) => {
  const { db } = context;
  const { workspaceId } = context.access;
  const rows = await db
    .select({ id: teamsTable.id, builtin: teamsTable.builtin, permission: teamPermissions.permission })
    .from(teamsTable)
    .leftJoin(teamPermissions, eq(teamPermissions.teamId, teamsTable.id))
    .where(and(eq(teamsTable.workspaceId, workspaceId), isNotNull(teamsTable.builtin)));
  const idOf = (builtin: BuiltinTeam) => rows.find((r) => r.builtin === builtin)?.id ?? null;
  const held = (builtin: "managers" | "members"): Permission[] =>
    idOf(builtin) ? PERMISSIONS.filter((p) => rows.some((r) => r.builtin === builtin && r.permission === p)) : [...STARTING[builtin]];
  const [owner] = await ownerOf(db, workspaceId);
  const admins = idOf("admins");
  const added = admins
    ? await db
        .select({ userId: user.id, name: user.name })
        .from(teamMembers)
        .innerJoin(user, eq(user.id, teamMembers.userId))
        .where(and(eq(teamMembers.teamId, admins), hasRole(db, teamMembers.userId, workspaceId)))
        .orderBy(asc(user.name), asc(user.id))
    : [];
  const people = [
    ...(owner ? [{ ...owner, organizationOwner: true }] : []),
    ...added.filter((p) => p.userId !== owner?.userId).map((p) => ({ ...p, organizationOwner: false })),
  ];
  return {
    viewerIsAdmin: await isAdmin(db, workspaceId, context.actorId),
    teams: [
      { builtin: "admins" as const, id: admins, permissions: [...PERMISSIONS], people },
      { builtin: "managers" as const, id: idOf("managers"), permissions: held("managers"), people: [] },
      { builtin: "members" as const, id: idOf("members"), permissions: held("members"), people: [] },
    ],
  };
});

/**
 * Gives a team a permission, or takes it back: an Admin's own act, never a Job's, an approved item's or a page's (no tool names
 * it). `team`: a team's id, or `managers` or `members`. Admins hold every permission, always. Nobody gives what they don't
 * hold: only Admins change it, and they hold all. Read and written under the team's row lock, which a Job's change of the team
 * takes too. The same again changes nothing and leaves no Audit row.
 */
export const setTeamPermission = memberProcedure
  .use(notJob)
  .input(z.object({ team: z.string().min(1), permission: z.enum(PERMISSIONS), held: z.boolean() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const changed = await context.db.transaction(async (tx) => {
      await ensureBuiltinTeams(tx, workspaceId);
      const { team: asked } = input;
      const [team] =
        asked === "admins" || asked === "managers" || asked === "members"
          ? await builtinRow(tx, workspaceId, asked)
          : await tx
              .select({ id: teamsTable.id, name: teamsTable.name, builtin: teamsTable.builtin })
              .from(teamsTable)
              .where(and(eq(teamsTable.id, asked), eq(teamsTable.workspaceId, workspaceId)))
              .for("update");
      // Read once the row is held: an Admin taken out meanwhile is refused.
      if (!(await isAdmin(tx, workspaceId, context.actorId))) throw adminOnly();
      if (!team) throw missing();
      if (team.builtin === "admins") throw new ORPCError("BAD_REQUEST", message("workspace.teamAdminsFixed"));
      const row = { teamId: team.id, permission: input.permission };
      const done = input.held
        ? await tx.insert(teamPermissions).values(row).onConflictDoNothing().returning({ teamId: teamPermissions.teamId })
        : await tx
            .delete(teamPermissions)
            .where(and(eq(teamPermissions.teamId, team.id), eq(teamPermissions.permission, input.permission)))
            .returning({ teamId: teamPermissions.teamId });
      if (!done.length) return false;
      await audited(tx, context, "team.updated", team.id, {
        teamName: team.name,
        ...(input.held ? { permissionsAdded: [input.permission] } : { permissionsRemoved: [input.permission] }),
      });
      return true;
    });
    // Open pages read what their people may do again.
    if (changed) context.engine.questionChanged(workspaceId);
    return { changed };
  });

/**
 * Changes who is in Admins, by whom it names, as `updateTeam` does: an Admin's own act, never a Job's, an approved item's or a
 * page's. The organization's owner is one by their role, never by a row, so adding them adds nothing and they can't be removed.
 * A Read-only person can't be one. An Admin may remove themself.
 */
export const updateAdmins = memberProcedure
  .use(notJob)
  .input(z.object({ add: People.optional(), remove: People.optional() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const changed = await context.db.transaction(async (tx) => {
      await ensureBuiltinTeams(tx, workspaceId);
      const [owner] = await lockOwner(tx, workspaceId);
      const [team] = await builtinRow(tx, workspaceId, "admins");
      // Read once Admins is held: an Admin taken out meanwhile is refused.
      if (!(await isAdmin(tx, workspaceId, context.actorId))) throw adminOnly();
      const adding = [...new Set(input.add ?? [])].filter((userId) => userId !== owner?.userId);
      const added = await add(tx, workspaceId, team!.id, adding);
      // Read under the hold `add` takes, so a role made Read-only meanwhile is seen.
      const readers = adding.length
        ? await tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(and(eq(workspaceMembers.workspaceId, workspaceId), inArray(workspaceMembers.userId, adding), eq(workspaceMembers.role, "reader")))
        : [];
      if (readers.length) throw new ORPCError("BAD_REQUEST", message("workspace.adminsReadOnly"));
      const leaving = (input.remove ?? []).filter((userId) => !adding.includes(userId));
      const removed = (
        await tx
          .delete(teamMembers)
          .where(and(eq(teamMembers.teamId, team!.id), inArray(teamMembers.userId, leaving)))
          .returning({ userId: teamMembers.userId })
      ).map((r) => r.userId);
      if (!added.length && !removed.length) return false;
      await audited(tx, context, "team.updated", team!.id, {
        teamName: team!.name,
        peopleAdded: added.length,
        peopleRemoved: removed.length,
        ...(added.length ? { addedUserIds: added } : {}),
        ...(removed.length ? { removedUserIds: removed } : {}),
      });
      return true;
    });
    if (changed) context.engine.questionChanged(workspaceId);
    return { changed };
  });
