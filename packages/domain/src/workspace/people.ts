import { ownersAlone } from "../access/settings.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, or, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  accessGrants,
  agents,
  organizationMembers,
  organizations,
  toolSignInAgents,
  toolSignIns,
  triggers,
  user,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { message } from "../messages/index.ts";
import { signedInProcedure, notJob } from "../rpc/context.ts";
import { inScope } from "../db/scope.ts";
import type { Permission } from "../db/schema.ts";
import { authorize, listMine, roleIn } from "./authorize.ts";
import { can, isAdmin } from "./permissions.ts";
import { refuseOrganization } from "./gate.ts";
import { permissionsOf } from "./permissions.ts";
import { holdPeople, leaveTeams, teamPeople } from "./teams.ts";
import { endPersonSubscriptions, endPrivateServing } from "../runners/subscriptions.ts";
import { endPersonTokens } from "../tokens/tokens.ts";
import { endedSignIns, type EndedSignIn, revokeEnded } from "../tools/grants.ts";
import type { Out } from "../engine/views.ts";
import { HandOver, handOver, leftOf, ownedBy } from "./hand-over.ts";
import { endOwn } from "../tools/oauth-store.ts";

export const Scope = z.object({ organizationId: z.string().min(1), workspaceId: z.string().min(1) });
const missing = () => new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));

export function managedWorkspaces(db: Db | Tx, userId: string, scope?: z.infer<typeof Scope>) {
  return db
    .select({ workspaceId: workspaces.id, workspaceName: workspaces.name, organizationId: organizations.id, organizationName: organizations.name })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .innerJoin(organizationMembers, and(eq(organizationMembers.organizationId, workspaces.organizationId), eq(organizationMembers.userId, userId)))
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)))
    .where(
      and(
        scope && eq(workspaces.id, scope.workspaceId),
        scope && eq(workspaces.organizationId, scope.organizationId),
        or(eq(organizationMembers.role, "owner"), eq(workspaceMembers.role, "manager")),
      ),
    );
}

/** Whether the person holds `permission` in the workspace now, read live with no lock: a write checks it again in its own transaction. */
export async function requireManager(db: Db | Tx, actorId: string, scope: z.infer<typeof Scope>, permission: Permission) {
  const role = await authorize(db, actorId, scope.organizationId, scope.workspaceId);
  if (!(await can(db, scope.workspaceId, actorId, permission, role))) throw missing();
  return { id: scope.workspaceId };
}

/**
 * Whether the person, who must be able to work in the workspace (never read-only), holds `permission` there now: who may
 * change what anyone added there, where its owner may change their own Private one too. Throws for anyone else.
 */
export async function managesOrMember(db: Db | Tx, actorId: string, scope: z.infer<typeof Scope>, permission: Permission): Promise<boolean> {
  const role = await authorize(db, actorId, scope.organizationId, scope.workspaceId);
  if (!role) throw missing();
  return can(db, scope.workspaceId, actorId, permission, role);
}

/**
 * Who may add an item that serves work: anyone who works in the workspace for their own Private one, `permission` for one the
 * workspace shares. Holds the person first, as their removal does (`removeAssignments`): one added while it runs waits, and is
 * refused or ended with the rest (`endPrivateServing`).
 */
export async function requireAdder(tx: Tx, actorId: string, scope: z.infer<typeof Scope>, permission: Permission, access: "private" | "workspace") {
  await holdPeople(tx, [actorId], "share");
  const db = tx;
  if (!(await managesOrMember(db, actorId, scope, permission)) && !ownersAlone({ access })) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
  return { id: scope.workspaceId };
}

/**
 * A directory procedure: the caller's permission is checked in the workspace's scope, then `work` runs in
 * the workspace's scope, where it reads and writes the workspace's people, invitations and runners.
 * Once admitted, an organization the install refuses answers its refusal.
 */
export async function asManager<T>(db: Db, actorId: string, scope: z.infer<typeof Scope>, permission: Permission, work: () => Promise<T>): Promise<T> {
  // In the workspace's own scope, where its teams are read; someone not of it is refused there as anywhere.
  await inScope({ userId: actorId, organizationId: scope.organizationId, workspaceId: scope.workspaceId }, () =>
    requireManager(db, actorId, scope, permission),
  );
  refuseOrganization(db, scope.organizationId);
  return inScope({ userId: actorId, organizationId: scope.organizationId, workspaceId: scope.workspaceId }, work);
}

/**
 * The workspaces the person can open, with their role and their permissions in each: what a page lists to choose from
 * and shows. Each workspace's permissions are read in its own scope, one workspace at a time.
 */
export const mine = signedInProcedure.use(notJob).handler(async ({ context }) => {
  const userId = context.ownerId;
  const listed = [];
  for (const place of await listMine(context.db, userId)) {
    const { organizationId, workspaceId, role } = place;
    const permissions = await inScope({ userId, organizationId, workspaceId }, () => permissionsOf(context.db, workspaceId, userId, role));
    listed.push({ ...place, permissions });
  }
  return listed;
});

export const managed = signedInProcedure
  .use(notJob)
  .handler(({ context }) => managedWorkspaces(context.db, context.ownerId).orderBy(asc(workspaces.organizationId), asc(workspaces.id)));

/**
 * Whom a person with no workspace to open asks for one: the owner of each organization they belong
 * to. Memberships are read under the person alone; each owner, in that organization's scope. It
 * answers for an organization the install refuses too: the person still needs someone to ask.
 * Every organization has one owner, never an archived person.
 */
export const contacts = signedInProcedure.use(notJob).handler(async ({ context }) => {
  const memberships = await context.db
    .select({ organizationId: organizations.id, organizationName: organizations.name })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(eq(organizationMembers.userId, context.ownerId))
    .orderBy(asc(organizations.name), asc(organizations.id));
  return Promise.all(
    memberships.map((m) =>
      inScope({ userId: context.ownerId, organizationId: m.organizationId }, () =>
        context.db
          .select({ name: user.name, email: user.email })
          .from(organizationMembers)
          .innerJoin(user, eq(user.id, organizationMembers.userId))
          .where(and(eq(organizationMembers.organizationId, m.organizationId), eq(organizationMembers.role, "owner"))),
      ).then(([owner]) => ({ ...m, owner: owner! })),
    ),
  );
});

/** Members available in the workspace people directory. Callers must authorize its manager before reading it. */
export function workspacePeopleRows(db: Db, scope: z.infer<typeof Scope>, filter?: SQL) {
  return db
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      twoFactor: user.twoFactorEnabled,
      organizationRole: organizationMembers.role,
      workspaceRole: workspaceMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(user, eq(organizationMembers.userId, user.id))
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, scope.workspaceId), eq(workspaceMembers.userId, user.id)))
    .where(
      and(eq(organizationMembers.organizationId, scope.organizationId), or(eq(organizationMembers.role, "owner"), isNotNull(workspaceMembers.userId)), filter),
    )
    .orderBy(asc(user.name), asc(user.id));
}

export const people = signedInProcedure
  .use(notJob)
  .input(Scope)
  .handler(({ context, input }) =>
    asManager(context.db, context.ownerId, input, "people", async () => {
      const db = context.db;
      const rows = await workspacePeopleRows(db, input);
      if (!rows.length) throw missing(); // An authorized caller is always in the directory.
      const inTeams = await teamPeople(db, input.workspaceId);
      return rows.map(({ organizationRole, workspaceRole, ...person }) => ({
        ...person,
        teams: inTeams.filter((t) => t.userId === person.userId).map(({ id, team }) => ({ id, name: team })),
        role: organizationRole === "owner" ? organizationRole : workspaceRole!,
      }));
    }),
  );

/**
 * Ends the person's own tool sign-ins in workspaces they lost, with all they allowed on them (`endOwn`), the agents they removed, and the use
 * they opened on their triggers, whether they ever connected or not: being added back later restores none. Before what else ends with
 * their access: it waits for their triggers first, as whatever holds those may wait for the rest.
 */
export async function endPersonSignIns(tx: Tx, workspaceIds: string[], userId: string): Promise<EndedSignIn[]> {
  const there = tx.select({ id: agents.id }).from(agents).where(inArray(agents.workspaceId, workspaceIds));
  await tx
    .update(triggers)
    .set({ privateOpenedBy: null, privateOpenedFor: [] })
    .where(inArray(triggers.id, lockTriggers(tx, and(eq(triggers.privateOpenedBy, userId), inArray(triggers.agentId, there)), "no key update")));
  const theirs = and(inArray(toolSignIns.workspaceId, workspaceIds), eq(toolSignIns.userId, userId));
  const ended = await endedSignIns(tx, await endOwn(tx, theirs));
  await tx.delete(toolSignInAgents).where(inArray(toolSignInAgents.signInId, tx.select({ id: toolSignIns.id }).from(toolSignIns).where(theirs)));
  return ended;
}

/**
 * Removes a person's assignment to a workspace of the organization (`workspaces` names one or
 * several), with the pending invitations to them or from them there: old invitations can't restore
 * a removed assignment or resurrect a removed manager's grants. Their places in its teams go too. The invitations go first: once the
 * assignment is gone, the person's address may no longer be readable in the workspace. The
 * organization's owner keeps theirs. Returns the workspaces whose assignment went; the caller
 * throws when that leaves it nothing to do, so the deleted invitations come back. `ended` gets the sign-ins it ended, for the caller
 * to revoke once committed (`revokeEnded`); `out`, the runners it unpaired (`endPrivateServing`), for the engine once committed.
 */
export async function removeAssignments(
  tx: Tx,
  organizationId: string,
  workspaceIds: SQLWrapper | string[],
  userId: string,
  { by, ended = [], out }: { by: string; ended?: EndedSignIn[]; out: Out[] },
): Promise<string[]> {
  const address = tx.select({ email: user.email }).from(user).where(eq(user.id, userId));
  await tx
    .delete(workspaceInvitations)
    .where(
      and(
        inArray(workspaceInvitations.workspaceId, workspaceIds),
        or(eq(workspaceInvitations.inviterId, userId), inArray(workspaceInvitations.email, address)),
      ),
    );
  const ordinaryMembers = tx
    .select({ id: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.role, "member")));
  await holdPeople(tx, [userId], "alone");
  const removed = await tx
    .delete(workspaceMembers)
    .where(and(inArray(workspaceMembers.workspaceId, workspaceIds), eq(workspaceMembers.userId, userId), inArray(workspaceMembers.userId, ordinaryMembers)))
    .returning({ workspaceId: workspaceMembers.workspaceId });
  const left = removed.map((r) => r.workspaceId);
  await leaveTeams(tx, workspaceIds, userId, by);
  // What lists named them goes with their access, as their teams do: being added back gives them none of it.
  await tx.delete(accessGrants).where(and(inArray(accessGrants.workspaceId, left), eq(accessGrants.userId, userId)));
  // Their own accounts, personal subscriptions and access tokens there end with their access: being added back later restores none.
  ended.push(...(await endPersonSignIns(tx, left, userId)));
  await endPersonSubscriptions(tx, left, userId, by);
  await endPersonTokens(tx, left, userId, by);
  // What served their own work there: their Private runners and harnesses.
  await endPrivateServing(tx, { organizationId, workspaceIds: left }, userId, by, out);
  return left;
}

/** Removing an Admin takes being one; removing a Manager takes being a Manager or an Admin. Read in the removal's transaction. */
async function mayRemove(tx: Tx, workspaceId: string, actorId: string, userId: string): Promise<boolean> {
  const actor = await roleIn(tx, workspaceId, actorId);
  if (actor === "owner") return true;
  const admin = await isAdmin(tx, workspaceId, actorId);
  if ((await isAdmin(tx, workspaceId, userId)) && !admin) return false;
  return admin || actor === "manager" || (await roleIn(tx, workspaceId, userId)) !== "manager";
}

/**
 * What a person owns in the workspace, by kind, Workspace and private, for the question their removal asks: counts alone, never names.
 * `oversees`: whether the caller may touch the private ones; without it they stay closed.
 */
export const ownedByPerson = signedInProcedure
  .use(notJob)
  .input(Scope.extend({ userId: z.string().min(1) }))
  .handler(({ context, input }) =>
    asManager(context.db, context.ownerId, input, "people", () =>
      context.db.transaction(async (tx) => {
        // Only of someone the caller may remove, as `removePerson` asks.
        const workspace = await requireManager(tx, context.ownerId, input, "people");
        if (!(await mayRemove(tx, workspace.id, context.ownerId, input.userId))) throw missing();
        const owned = await ownedBy(tx, { ...input, workspaceIds: [workspace.id], readerId: context.ownerId }, input.userId);
        const oversees = await can(tx, workspace.id, context.ownerId, "oversee");
        // Which private triggers need an account is a private item's setting: only whoever oversees them learns it.
        const hidden = oversees ? {} : { private: 0, custom: 0 };
        return { ...owned, waiting: { ...owned.waiting, ...hidden }, oversees };
      }),
    ),
  );

export const removePerson = signedInProcedure
  .use(notJob)
  .input(Scope.extend({ userId: z.string().min(1), items: HandOver.optional() }))
  .handler(async ({ context, input }) => {
    const ended: EndedSignIn[] = [];
    const out: Out[] = [];
    const removed = await asManager(context.db, context.ownerId, input, "people", () =>
      context.db.transaction(async (tx) => {
        const workspace = await requireManager(tx, context.ownerId, input, "people");
        if (!(await mayRemove(tx, workspace.id, context.ownerId, input.userId))) throw missing();
        // What they own, handed over as chosen while they still have their role: the recipient is read beside them.
        const handed = input.items
          ? (
              await handOver(
                tx,
                { engine: context.engine, actorId: context.ownerId },
                { ...input, workspaceIds: [workspace.id], from: input.userId, choice: input.items },
                out,
              )
            ).get(workspace.id)
          : undefined;
        if (!(await removeAssignments(tx, input.organizationId, [workspace.id], input.userId, { by: context.ownerId, ended, out })).length) throw missing();
        await recordAudit(tx, {
          workspaceId: workspace.id,
          ownerId: context.ownerId,
          actor: { type: "user", userId: context.ownerId },
          action: "workspace.memberRemoved",
          resource: { type: "workspace", id: workspace.id },
          details: { userId: input.userId, ...handed },
        });
        await context.pageAct?.(tx, input.userId);
        return { removed: true, ...leftOf([handed]) };
      }),
    );
    context.engine.settled(out);
    await revokeEnded(context, ended);
    return removed;
  });
