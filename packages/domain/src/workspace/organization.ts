import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  accessGrants,
  account,
  cases,
  organizationMembers,
  organizations,
  session,
  twoFactor,
  user,
  WORKSPACE_ROLES,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { withIdentity } from "../auth.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { message } from "../messages/index.ts";
import { caseDue, lockContentPeriod } from "../retention/cases.ts";
import { notJob, orgOwnerProcedure } from "../rpc/context.ts";
import { authorize, authorizeOrganization, mine } from "./authorize.ts";
import { DisplayName } from "../text.ts";
import { refuseHeld } from "./gate.ts";
import { deleteWorkspaceIn } from "./deletion.ts";
import { type AtWork, atWork, refuseAtWork, shown } from "./at-work.ts";
import { Days } from "./days.ts";
import { getReady, moveCancelled, READY_MS, READYING_MS, stopReadying } from "./readying.ts";
import { heldSince, holding, lockHold, markHeld, pastHold, shareHoldsOf } from "./hold.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { endPersonSignIns, removeAssignments } from "./people.ts";
import { type EndedSignIn, revokeEnded } from "../tools/grants.ts";
import type { Engine } from "../engine/engine.ts";
import type { Out } from "../engine/views.ts";
import { type HandedOver, HandOver, handOver, handOverPeople, leftOf, ownedBy } from "./hand-over.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import type { SecretBox } from "../secrets.ts";
import { holdPeople, leaveTeams } from "./teams.ts";
import { roleChanged } from "./roles.ts";
import { inviteToWorkspaces } from "./invitations.ts";
import { EngineError } from "../engine/errors.ts";
import { confirm, confirmation, requireConfirmed } from "../exports/confirm.ts";
import { exportPlan, refuseMove } from "../exports/start.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { importRun } from "../imports/run.ts";
import { importDiscard, importPart, importReview, importStatus } from "../imports/start.ts";
import { revokeRunner } from "../runners/pairing.ts";
import { endPersonSubscriptions, endPrivateServing } from "../runners/subscriptions.ts";
import { endPersonTokens } from "../tokens/tokens.ts";

// The organization's owner runs these in the organization's scope (`orgOwner`): its people, their
// workspace roles and its ownership. Each write re-checks the ownership in its own transaction.

const deletions = meter("workspace").counter("dispand.workspace.deleted", { description: "Workspaces their organization's owner deleted" });

const UserId = z.object({ userId: z.string().min(1) });
const Assignment = UserId.extend({ workspaceId: z.string().min(1) });
const missing = () => new ORPCError("NOT_FOUND", message("workspace.membershipNotFound"));

type Caller = { ownerId: string; access: { organizationId: string } };

/** Runs `work` in a transaction once the caller still owns the organization, read in it. */
function asOwner<T>(context: Caller & { db: Db }, work: (tx: Tx) => Promise<T>): Promise<T> {
  return context.db.transaction(async (tx) => {
    if (!(await authorizeOrganization(tx, context.ownerId, context.access.organizationId))) throw missing();
    return work(tx);
  });
}

/**
 * Runs `work`, then, once its transaction committed, tells the engine what deleting a person's private items did (`handOver`) and
 * revokes at their providers the sign-ins it ended (`revokeEnded`).
 */
async function revoking<T>(
  context: { db: Db; secrets: SecretBox; tools: ToolConnector; engine: Engine },
  work: (ended: EndedSignIn[], out: Out[]) => Promise<T>,
): Promise<T> {
  const ended: EndedSignIn[] = [];
  const out: Out[] = [];
  const done = await work(ended, out);
  context.engine.settled(out);
  await revokeEnded(context, ended);
  return done;
}

/** What a removal does with what the person owns in `workspaceIds`, when its caller chose (`handOver`); nothing otherwise. */
async function handingOver(
  tx: Tx,
  context: Caller & { engine: Engine },
  { userId, workspaceIds, items }: { userId: string; workspaceIds: string[]; items: HandOver | undefined },
  out: Out[],
) {
  if (!items) return new Map<string, HandedOver>();
  return handOver(
    tx,
    { engine: context.engine, actorId: context.ownerId },
    { organizationId: context.access.organizationId, workspaceIds, from: userId, choice: items },
    out,
  );
}

/** The workspaces of the organization where `userId` has a role now. */
async function rolesOf(tx: Tx, organizationId: string, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaces.organizationId, organizationId)));
  return rows.map((r) => r.id);
}

function audited(tx: Tx, context: Caller, workspaceId: string, action: AuditAction, details: AuditDetails) {
  return recordAudit(tx, {
    workspaceId,
    ownerId: context.ownerId,
    actor: { type: "user", userId: context.ownerId },
    action,
    resource: { type: "workspace", id: workspaceId },
    details,
  });
}

/** A change to the organization as a whole: one row in each of its workspaces, whose owner it changes, but a held one's, which takes none. */
export async function auditedEverywhere(tx: Tx, context: Caller, action: AuditAction, details: AuditDetails, there?: Map<string, AuditDetails>) {
  await shareHoldsOf(tx, context.access.organizationId);
  const taking = and(eq(workspaces.organizationId, context.access.organizationId), isNull(workspaces.heldAt));
  for (const { id } of await tx.select({ id: workspaces.id }).from(workspaces).where(taking)) {
    await audited(tx, context, id, action, { ...details, ...there?.get(id) });
  }
}

/** The time of the organization's cases (`cases.content_until`) moves by `days`, in each workspace's own scope, as its Jobs' content does; one already due stays due, as its Job may be emptied. */
async function moveCases(tx: Tx, context: Caller, days: number, now: Date) {
  if (days === 0) return;
  const { organizationId } = context.access;
  for (const { id } of await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.organizationId, organizationId)))
    await inScope({ userId: context.ownerId, organizationId, workspaceId: id }, () =>
      tx
        .update(cases)
        .set({ contentUntil: sql`${cases.contentUntil} + make_interval(days => ${days}::int)` })
        .where(and(eq(cases.workspaceId, id), not(caseDue(now)))),
    );
}

/**
 * The organization's workspaces and its people, each with their organization role and workspace roles. `elsewhere`:
 * they belong to another organization too, so their account isn't this owner's to change (`requireOnlyHere`).
 */
const directory = orgOwnerProcedure.handler(async ({ context }) => {
  const { organizationId } = context.access;
  const spaces = await context.db
    .select({ workspaceId: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(asc(workspaces.name), asc(workspaces.id));
  const people = await context.db
    .select({ userId: user.id, name: user.name, email: user.email, role: organizationMembers.role })
    .from(organizationMembers)
    .innerJoin(user, eq(user.id, organizationMembers.userId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(user.name), asc(user.id));
  const assignments = await context.db
    .select({ userId: workspaceMembers.userId, workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(asc(workspaceMembers.workspaceId));
  // Read under SYSTEM: this scope sees only its own organization's memberships. Ids only, and no organization is named.
  const others = await inScope(SYSTEM, () => {
    const here = context.db
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, organizationId));
    return context.db
      .selectDistinct({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(and(inArray(organizationMembers.userId, here), ne(organizationMembers.organizationId, organizationId)));
  });
  const elsewhere = new Set(others.map((o) => o.userId));
  return {
    workspaces: spaces,
    people: people.map((p) => ({
      ...p,
      elsewhere: elsewhere.has(p.userId),
      workspaces: assignments.filter((a) => a.userId === p.userId).map(({ workspaceId, role }) => ({ workspaceId, role })),
    })),
  };
});

/**
 * Gives a person of the organization a role in one of its workspaces, or changes it. Both are
 * checked live in the transaction: the workspace is the organization's, the person is in it.
 */
const assign = orgOwnerProcedure.input(Assignment.extend({ role: z.enum(WORKSPACE_ROLES), items: HandOver.optional() })).handler(({ context, input }) =>
  revoking(context, (ended, out) =>
    asOwner(context, async (tx) => {
      const { organizationId } = context.access;
      const [placed] = await tx
        .select({ workspaceId: workspaces.id })
        .from(workspaces)
        .innerJoin(organizationMembers, and(eq(organizationMembers.organizationId, workspaces.organizationId), eq(organizationMembers.userId, input.userId)))
        .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.organizationId, organizationId)));
      if (!placed) throw missing();
      await holdPeople(tx, handOverPeople(input.userId, input.items, context.ownerId), "alone");
      await tx
        .insert(workspaceMembers)
        .values({ workspaceId: input.workspaceId, userId: input.userId, role: input.role })
        .onConflictDoUpdate({ target: [workspaceMembers.workspaceId, workspaceMembers.userId], set: { role: input.role } });
      // Someone left to read only: what they own is handed over as chosen, as with a removal.
      let handed: HandedOver | undefined;
      if (!(await authorize(tx, input.userId, organizationId, input.workspaceId)))
        handed = (await handingOver(tx, context, { userId: input.userId, workspaceIds: [input.workspaceId], items: input.items }, out)).get(input.workspaceId);
      ended.push(...(await roleChanged(tx, { organizationId, workspaceId: input.workspaceId, userId: input.userId, role: input.role }, context.ownerId)));
      await audited(tx, context, input.workspaceId, "workspace.memberAssigned", { userId: input.userId, role: input.role, ...handed });
      return { assigned: true, ...leftOf([handed]) };
    }),
  ),
);

/** Takes a person off one of the organization's workspaces, as `workspace.removePerson` does. */
const unassign = orgOwnerProcedure.input(Assignment.extend({ items: HandOver.optional() })).handler(({ context, input }) =>
  revoking(context, (ended, out) =>
    asOwner(context, async (tx) => {
      const { organizationId } = context.access;
      const [placed] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.organizationId, organizationId)));
      if (!placed) throw missing();
      const handed = await handingOver(tx, context, { userId: input.userId, workspaceIds: [placed.id], items: input.items }, out);
      if (!(await removeAssignments(tx, organizationId, [placed.id], input.userId, { by: context.ownerId, ended, out })).length) throw missing();
      await audited(tx, context, placed.id, "workspace.memberRemoved", { userId: input.userId, ...handed.get(placed.id) });
      return { removed: true, ...leftOf(handed.values()) };
    }),
  ),
);

/** What a person owns across the organization's workspaces where they have a role, and in how many: the owner oversees them all. */
const ownedByMember = orgOwnerProcedure.input(UserId).handler(({ context, input }) =>
  asOwner(context, async (tx) => {
    const workspaceIds = await rolesOf(tx, context.access.organizationId, input.userId);
    const owned = await ownedBy(tx, { organizationId: context.access.organizationId, workspaceIds, readerId: context.ownerId }, input.userId);
    return { ...owned, workspaces: workspaceIds.length, oversees: true };
  }),
);

/**
 * Removes a person from the organization: the pending invitations to or from them in its
 * workspaces, their assignments there, then their membership. Never the owner, who leaves only
 * by a transfer.
 */
const removeMember = orgOwnerProcedure.input(UserId.extend({ items: HandOver.optional() })).handler(({ context, input }) =>
  revoking(context, (ended, out) =>
    asOwner(context, async (tx) => {
      const handed = await handingOver(
        tx,
        context,
        { userId: input.userId, workspaceIds: await rolesOf(tx, context.access.organizationId, input.userId), items: input.items },
        out,
      );
      await removeFromOrganization(tx, context.access.organizationId, input.userId, context.ownerId, { ended, out });
      await auditedEverywhere(tx, context, "workspace.organizationMemberRemoved", { userId: input.userId }, handed);
      return { removed: true, ...leftOf(handed.values()) };
    }),
  ),
);

/**
 * `removeMember`'s deletes: invitations, assignments, then the membership, or NOT_FOUND (rolling them back) for the owner or a
 * non-member. They change who is in every workspace of the organization, held ones too, where they may write no row: so none may be held.
 */
async function removeFromOrganization(tx: Tx, organizationId: string, userId: string, by: string, { ended, out }: { ended: EndedSignIn[]; out: Out[] }) {
  await shareHoldsOf(tx, organizationId);
  await refuseHeld(tx, eq(workspaces.organizationId, organizationId), "workspace.heldCancelMove");
  await removeAssignments(tx, organizationId, tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.organizationId, organizationId)), userId, {
    by,
    ended,
    out,
  });
  const [removed] = await tx
    .delete(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId), eq(organizationMembers.role, "member")))
    .returning({ userId: organizationMembers.userId });
  if (!removed) throw missing();
}

/** Refuses a change to the account of a person who isn't a member here (its owner included), or, with `refused`, who belongs to another organization too. */
async function requireOnlyHere(db: Db, organizationId: string, userId: string, refused: ORPCError<string, unknown>) {
  // Their memberships in every organization, read under SYSTEM: this scope sees only its own.
  const memberships = await inScope(SYSTEM, () =>
    db
      .select({ organizationId: organizationMembers.organizationId, role: organizationMembers.role })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId)),
  );
  if (!memberships.some((m) => m.organizationId === organizationId && m.role === "member")) throw missing();
  if (memberships.length > 1) throw refused;
}

/**
 * Deletes a person of the organization: they are archived at once (they can't sign in, their
 * sessions end, every check counts them as gone) and removed from it as `removeMember` does; what
 * they made stays. Never the owner. A person who belongs to another organization too is refused
 * for now: archiving them would end their access there.
 */
const archiveMember = orgOwnerProcedure.input(UserId.extend({ items: HandOver.optional() })).handler(async ({ context, input }) => {
  const { organizationId } = context.access;
  await requireOnlyHere(context.db, organizationId, input.userId, new ORPCError("CONFLICT", message("workspace.otherOrganization")));
  return revoking(context, (ended, out) =>
    withIdentity(
      context,
      async (authTx) => {
        await authTx
          .update(user)
          .set({ archivedAt: new Date(), archivedBy: organizationId })
          .where(and(eq(user.id, input.userId), isNull(user.archivedAt)));
        await authTx.delete(session).where(eq(session.userId, input.userId));
      },
      async (tx) => {
        if (!(await authorizeOrganization(tx, context.ownerId, organizationId))) throw missing();
        const handed = await handingOver(
          tx,
          context,
          { userId: input.userId, workspaceIds: await rolesOf(tx, organizationId, input.userId), items: input.items },
          out,
        );
        await removeFromOrganization(tx, organizationId, input.userId, context.ownerId, { ended, out });
        await auditedEverywhere(tx, context, "workspace.personArchived", { userId: input.userId }, handed);
        return { archived: true, ...leftOf(handed.values()) };
      },
      "domainFirst",
    ),
  );
});

/**
 * Turns off the two-factor of a person of the organization who lost their authenticator and backup codes: their
 * password alone signs them in again. Never the owner's own, nor that of a person who belongs to another
 * organization too, whose account it would weaken there. Each workspace the person can open gets its Audit row.
 */
const disableTwoFactor = orgOwnerProcedure
  .use(notJob)
  .input(UserId)
  .handler(async ({ context, input: { userId } }) => {
    const { organizationId } = context.access;
    await requireOnlyHere(context.db, organizationId, userId, new ORPCError("FORBIDDEN", message("workspace.twoFactorOtherOrganization")));
    return withIdentity(
      context,
      async (authTx) => {
        await authTx.delete(twoFactor).where(eq(twoFactor.userId, userId));
        await authTx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
      },
      async (tx) => {
        if (!(await authorizeOrganization(tx, context.ownerId, organizationId))) throw missing();
        const [person] = await tx.select({ on: user.twoFactorEnabled }).from(user).where(eq(user.id, userId));
        if (person?.on)
          for (const { workspaceId } of await mine(tx, userId))
            await recordAudit(tx, {
              workspaceId,
              ownerId: context.ownerId,
              actor: { type: "user", userId: context.ownerId },
              action: "profile.twoFactorDisabled",
              resource: { type: "user", id: userId },
              details: { by: "owner" },
            });
        return { disabled: true };
      },
      "domainFirst",
    );
  });

/**
 * Hands the organization to another of its people: the caller is demoted, then they are promoted,
 * in one transaction, and each update must touch exactly one row, else nothing changes. The
 * unique owner index refuses a second owner, so of two competing transfers one commits. Never to
 * an account without a password, which its identity provider alone would open.
 */
const transferOwnership = orgOwnerProcedure.input(UserId).handler(async ({ context, input }) => {
  // On authDb, before the transaction: a password, once there, is never removed.
  const [password] = await context.authDb
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, input.userId), eq(account.providerId, "credential")));
  return revoking(context, (ended, events) =>
    asOwner(context, async (tx) => {
      const { organizationId } = context.access;
      // It changes who may do what in each workspace, where it may write no row: no hold comes until it is over.
      await shareHoldsOf(tx, organizationId);
      await refuseHeld(tx, eq(workspaces.organizationId, organizationId));
      const member = (userId: string, role: "owner" | "member") =>
        and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId), eq(organizationMembers.role, role));
      const demoted = await tx
        .update(organizationMembers)
        .set({ role: "member" })
        .where(member(context.ownerId, "owner"))
        .returning({ userId: organizationMembers.userId });
      const promoted = await tx
        .update(organizationMembers)
        .set({ role: "owner" })
        .where(member(input.userId, "member"))
        .returning({ userId: organizationMembers.userId });
      if (demoted.length !== 1 || promoted.length !== 1) throw missing();
      if (!password) throw new ORPCError("BAD_REQUEST", message("organization.ownerNeedsPassword"));
      // The former owner keeps only the workspaces they are assigned to, not only to read: their subscriptions and tool sign-ins elsewhere end, and their places in teams where they have no role.
      const unassigned = await tx
        .select({ id: workspaces.id, role: workspaceMembers.role })
        .from(workspaces)
        .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, context.ownerId)))
        .where(and(eq(workspaces.organizationId, organizationId), or(isNull(workspaceMembers.userId), eq(workspaceMembers.role, "reader"))));
      // Read-only there, they stay in its teams.
      await leaveTeams(
        tx,
        unassigned.filter((w) => w.role === null).map((w) => w.id),
        context.ownerId,
        context.ownerId,
      );
      const out = unassigned.filter((w) => w.role === null).map((w) => w.id);
      // Off every list where they can no longer open the workspace, as anyone who leaves it (`removeAssignments`).
      if (out.length) await tx.delete(accessGrants).where(and(inArray(accessGrants.workspaceId, out), eq(accessGrants.userId, context.ownerId)));
      const left = unassigned.map((w) => w.id);
      ended.push(...(await endPersonSignIns(tx, left, context.ownerId)));
      await endPersonSubscriptions(tx, left, context.ownerId, context.ownerId);
      // Only where they are out, as with a removal: Read-only, theirs stop serving at use (`servedFor`) and work again with the role.
      await endPrivateServing(tx, { organizationId, workspaceIds: out }, context.ownerId, context.ownerId, events);
      // Their access tokens end only where they are out: one of a reader is refused at use (`findAccessToken`).
      await endPersonTokens(tx, out, context.ownerId, context.ownerId);
      await auditedEverywhere(tx, context, "workspace.ownershipTransferred", { userId: input.userId });
      return { transferred: true };
    }),
  );
});

const DAY = 24 * 3600_000;

/** The people the organization deleted (archived) and the purge hasn't reached: who, since when, and when the purge takes them. */
const archived = orgOwnerProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select({ userId: user.id, name: user.name, email: user.email, archivedAt: user.archivedAt, days: organizations.personRetentionDays })
    .from(user)
    .innerJoin(organizations, eq(organizations.id, user.archivedBy))
    .where(and(eq(user.archivedBy, context.access.organizationId), isNotNull(user.archivedAt)))
    .orderBy(asc(user.name), asc(user.id));
  return rows.map(({ days, archivedAt, ...person }) => ({ ...person, archivedAt: archivedAt!, purgeAfter: new Date(archivedAt!.getTime() + days * DAY) }));
});

/**
 * Restores a person the organization deleted, until the purge: they can sign in again and are a
 * member of the organization again, with no workspace role until one is given. Only the archiving
 * organization's owner restores them. Their identity first: if the readmission then fails, they
 * are a person of no organization, who can open nothing.
 */
const restoreMember = orgOwnerProcedure.input(UserId).handler(async ({ context, input }) => {
  const { organizationId } = context.access;
  return withIdentity(
    context,
    async (authTx) => {
      const [restored] = await authTx
        .update(user)
        .set({ archivedAt: null, archivedBy: null })
        .where(and(eq(user.id, input.userId), eq(user.archivedBy, organizationId), isNotNull(user.archivedAt)))
        .returning({ id: user.id });
      if (!restored) throw missing();
    },
    async (tx) => {
      if (!(await authorizeOrganization(tx, context.ownerId, organizationId))) throw missing();
      await tx.insert(organizationMembers).values({ organizationId, userId: input.userId, role: "member" }).onConflictDoNothing();
      await auditedEverywhere(tx, context, "workspace.personRestored", { userId: input.userId });
      return { restored: true };
    },
  );
});

/**
 * The organization's data retention: days a deleted person is kept before the nightly purge, days
 * Audit rows are kept, and days the content of runs, events and polled items is kept, their records
 * staying (`docs/architecture/retention.md`).
 */
const retention = orgOwnerProcedure.handler(async ({ context }) => {
  const [row] = await context.db
    .select({ personDays: organizations.personRetentionDays, auditDays: organizations.auditRetentionDays, contentDays: organizations.contentRetentionDays })
    .from(organizations)
    .where(eq(organizations.id, context.access.organizationId));
  if (!row) throw missing();
  return row;
});

/**
 * Sets the organization's data retention, for all its workspaces. Shortening it deletes archived
 * people and their private conversations sooner, erases the trail of what agents did, or removes what runs said
 * sooner: its owner's only, never a Job's, and recorded in every workspace. Its workspaces' cases move with the content period.
 */
const setRetention = orgOwnerProcedure.input(z.object({ personDays: Days, auditDays: Days, contentDays: Days })).handler(({ context, input }) =>
  asOwner(context, async (tx) => {
    await lockContentPeriod(tx, context.access.organizationId, "change");
    const [before] = await tx
      .select({ contentDays: organizations.contentRetentionDays })
      .from(organizations)
      .where(eq(organizations.id, context.access.organizationId));
    if (!before) throw missing();
    await tx
      .update(organizations)
      .set({ personRetentionDays: input.personDays, auditRetentionDays: input.auditDays, contentRetentionDays: input.contentDays })
      .where(eq(organizations.id, context.access.organizationId));
    await moveCases(tx, context, input.contentDays - before.contentDays, (context.now ?? (() => new Date()))());
    await auditedEverywhere(tx, context, "workspace.retentionChanged", {});
    return input;
  }),
);

/** Renames the organization, for all its workspaces: its owner's only, never a Job's, and recorded in every workspace. */
const rename = orgOwnerProcedure.input(z.object({ name: DisplayName })).handler(({ context, input }) =>
  asOwner(context, async (tx) => {
    await tx.update(organizations).set({ name: input.name }).where(eq(organizations.id, context.access.organizationId));
    await auditedEverywhere(tx, context, "workspace.organizationRenamed", {});
    return { name: input.name };
  }),
);

/** Whether this install offers deleting a workspace (`InitialContext.deleteWorkspaces`): an install of one workspace never does. */
const workspaceDeletion = orgOwnerProcedure.handler(({ context }) => ({ offered: !!context.deleteWorkspaces }));

const Deletion = z.object({ workspaceId: z.string().min(1), name: z.string().max(200) });

/**
 * Deletes one of the organization's workspaces and everything in it (`deleteWorkspaceIn`), for its owner, never a
 * Job's, and only where the install offers it. The name typed must be the workspace's as it is now, and the
 * organization keeps at least one workspace: both read in the deletion's transaction, the owner's membership and the
 * organization's workspace rows locked there. Its Audit goes with it, so each workspace left records the deletion in that transaction.
 */
const deleteWorkspace = orgOwnerProcedure.input(Deletion).handler(async ({ context, input }) => {
  if (!context.deleteWorkspaces) throw new ORPCError("FORBIDDEN", message("workspace.deletionOff"));
  const { organizationId } = context.access;
  const { workspaceId } = input;
  // In the organization's scope (`orgOwner`): its rows, and its other workspaces' Audit; the workspace's own rows in its scope.
  const done = await context.db.transaction(async (tx) => {
    // The owner's row locked: an ownership transfer under way commits first, or waits for the deletion.
    const [owns] = await tx
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(
        and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, context.ownerId), eq(organizationMembers.role, "owner")),
      )
      .for("update");
    if (!owns) throw missing();
    await shareHoldsOf(tx, organizationId);
    const spaces = await tx
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.organizationId, organizationId))
      .for("update");
    const target = spaces.find((w) => w.id === workspaceId);
    if (!target) throw missing();
    if (target.name !== input.name.trim()) throw new ORPCError("BAD_REQUEST", message("workspace.deletionName"));
    if (spaces.length === 1) throw new ORPCError("BAD_REQUEST", message("workspace.deletionLast"));
    // A held one goes too: once it was moved, the copy left behind.
    await pastHold(tx, "delete", workspaceId);
    const deleted = await inScope({ userId: context.ownerId, organizationId, workspaceId }, () => deleteWorkspaceIn(tx, context.engine, workspaceId));
    // Its own Audit went with it: each workspace left records it, in the same transaction.
    await auditedEverywhere(tx, context, "workspace.deleted", { workspaceId, jobs: deleted.counts.runs });
    return deleted;
  });
  context.engine.settled(done.out);
  for (const id of done.runnerIds) context.hub.disconnect(id);
  // A file left here is removed by the attachment sweep, which removes every stored file no attachment names.
  await Promise.allSettled(done.files.map((f) => context.files.delete(f.ownerId, f.id)));
  deletions.add(1);
  emitLog("workspace", "info", "workspace deleted", {
    "dispand.workspace.id": workspaceId,
    "dispand.jobs.count": done.counts.runs,
    "dispand.agents.count": done.counts.agents,
  });
  return { deleted: true };
});

const Held = z.object({ workspaceId: z.string().min(1) });
const connected = ({ hub }: { hub: RunnerHub }) => hub.isConnected.bind(hub);

/**
 * Runs `work` in the scope of one of the caller's organization's workspaces, whose own rows it reads, in a transaction that
 * reads again that they own the organization.
 */
async function inOwned<T>(context: Caller & { db: Db }, workspaceId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const { organizationId } = context.access;
  const [found] = await context.db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId)));
  if (!found) throw missing();
  return inScope({ userId: context.ownerId, organizationId, workspaceId: found.id }, () => asOwner(context, work));
}

/**
 * Gets a workspace ready to move (`workspace/readying.ts`), for its organization's owner: no new Job starts there, every session in
 * no turn is ended (`Engine.endAtRest`), each other as its turn ends, and those turns have until `until` to; `endsAt`, getting ready
 * ends. Asked again, they are given that time again. A held one stays as it is.
 */
const readyWorkspace = orgOwnerProcedure.input(Held).handler(async ({ context, input: { workspaceId } }) => {
  refuseMove(context.db);
  const now = context.now?.() ?? new Date();
  await inOwned(context, workspaceId, (tx) => getReady(tx, { workspaceId, ownerId: context.ownerId, now }));
  await context.engine.endAtRest(now, workspaceId);
  const left = await inOwned(context, workspaceId, (tx) => atWork(tx, workspaceId, now));
  return { until: new Date(now.getTime() + READY_MS), endsAt: new Date(now.getTime() + READYING_MS), atWork: shown(left, connected(context)) };
});

/**
 * What is still at work in one of the organization's workspaces, for its owner: what a hold waits for, and the sessions known to
 * have started something in the background, no result of which comes once they end (`background`, as far as their runners said).
 */
const workLeft = orgOwnerProcedure
  .input(Held)
  .handler(({ context, input: { workspaceId } }): Promise<{ atWork: AtWork[]; background: { name: string; runner: string }[] }> =>
    inOwned(context, workspaceId, async (tx) => {
      const now = context.now?.() ?? new Date();
      const working = await atWork(tx, workspaceId, now);
      const background = working.flatMap((w) => (w.kind === "session" && w.background && w.runner !== null ? [{ name: w.name, runner: w.runner }] : []));
      return { atWork: shown(working, connected(context)), background };
    }),
  );

/** Stops getting a workspace ready: its new Jobs start again within a tick. */
const cancelReadying = orgOwnerProcedure.input(Held).handler(({ context, input: { workspaceId } }) =>
  inOwned(context, workspaceId, async (tx) => {
    await stopReadying(tx, { workspaceId, ownerId: context.ownerId, now: context.now?.() ?? new Date() });
    return { readying: false };
  }),
);

/**
 * Stops what is at work in a workspace that is moved, whoever's it is, for its organization's owner, who is told no more of it than its
 * agents' names: each Job, and each session in its turn, stops as a person stops one, saying that the move did
 * (`STOPPED_BY_MOVE`), and every other session is told to end. A tool's call, a poll or a delivery ends by itself, within minutes.
 */
const stopAtWork = orgOwnerProcedure.input(Held).handler(async ({ context, input: { workspaceId } }) => {
  refuseMove(context.db);
  const now = context.now?.() ?? new Date();
  await inOwned(context, workspaceId, async () => {});
  await context.engine.endAtRest(now, workspaceId, true);
  const working = await inOwned(context, workspaceId, (tx) => atWork(tx, workspaceId, now));
  const going = new Set(working.flatMap((w) => (w.kind === "job" || (w.kind === "session" && w.active && !w.ending) ? (w.runId ?? []) : [])));
  let stopped = 0;
  await inScope({ userId: context.ownerId, organizationId: context.access.organizationId, workspaceId }, async () => {
    for (const runId of going)
      await context.engine.stopRun(runId, "stopped-move").then(
        () => stopped++,
        (err: unknown) => {
          // It ended meanwhile.
          if (!(err instanceof EngineError)) throw err;
        },
      );
    // A cancel that came meanwhile said so of those stopped before it: these too.
    await context.db.transaction((tx) => moveCancelled(tx, workspaceId));
  });
  return { stopped };
});

/**
 * Marks a runner gone, for the organization's owner who holds or moves its workspace: revoked (`revokeRunner`), whatever uses it, so
 * that its sessions no longer count. It ends nothing still running on that machine, and nothing that machine says is taken again.
 */
const markRunnerGone = orgOwnerProcedure.input(Held.extend({ runnerId: z.string().min(1) })).handler(async ({ context, input: { workspaceId, runnerId } }) => {
  const { organizationId } = context.access;
  await inOwned(context, workspaceId, async () => {});
  return inScope({ userId: context.ownerId, organizationId, workspaceId }, async () => {
    if (!(await revokeRunner(context.db, context.ownerId, runnerId, { organizationId, workspaceId }, true)))
      throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
    context.hub.disconnect(runnerId);
    await context.engine.runnerRevoked(runnerId);
    return { revoked: true };
  });
});

/**
 * Holds or releases one of the organization's workspaces (`workspace/hold.ts`), for its owner, never a manager, a
 * member or a Job. It is held only once nothing is at work there, else refused with what is (`refuseAtWork`). A release asks
 * them to confirm who they are first (`exports/confirm.ts`): a copy loaded elsewhere may run by then. Asked again, it changes
 * and records nothing. Released, the scheduler's next tick goes on with what waited (`Engine.redrainReleased`).
 */
const setHeld = (hold: boolean) =>
  orgOwnerProcedure.input(Held).handler(async ({ context, input: { workspaceId } }) => {
    if (!hold) await requireConfirmed(context);
    return holding(() =>
      inOwned(context, workspaceId, async (tx) => {
        const now = context.now?.() ?? new Date();
        await lockHold(tx, workspaceId);
        // Checked before it is marked, under the lock: nothing begins in between.
        if (hold && !(await heldSince(tx, workspaceId))) await refuseAtWork(tx, workspaceId, now, connected(context));
        // Released, it stays here: so say the Jobs stopped for the move.
        if ((await markHeld(tx, { workspaceId, ownerId: context.ownerId, hold, now })) && !hold) await moveCancelled(tx, workspaceId);
        return { held: hold };
      }),
    );
  });

export const organization = {
  directory,
  workspaceDeletion,
  deleteWorkspace,
  readyWorkspace,
  workLeft,
  stopAtWork,
  cancelReadying,
  markRunnerGone,
  holdWorkspace: setHeld(true),
  releaseWorkspace: setHeld(false),
  exportPlan,
  confirmation,
  confirm,
  importStatus,
  importPart,
  importDiscard,
  importReview,
  importRun,
  rename,
  assign,
  unassign,
  invite: inviteToWorkspaces,
  removeMember,
  ownedBy: ownedByMember,
  archiveMember,
  disableTwoFactor,
  archived,
  restoreMember,
  transferOwnership,
  retention,
  setRetention,
};
