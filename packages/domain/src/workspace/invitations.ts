import { createHash, randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { isAPIError } from "better-auth/api";
import { and, asc, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { PROVIDER_IDS } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import { withIdentity } from "../auth.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  account,
  type InvitedWorkspace,
  organizationMembers,
  organizations,
  user,
  WORKSPACE_ROLES,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { annotate } from "../telemetry/index.ts";
import { asManager, requireManager, Scope } from "./people.ts";

import { base, type InitialContext, notJob, orgOwnerProcedure, signedInProcedure } from "../rpc/context.ts";
import { PersonName } from "../text.ts";
import { authorize, authorizeOrganization } from "./authorize.ts";
import { can, mayGive } from "./permissions.ts";
import { shareHolds } from "./hold.ts";
import { type Moved, movingFiles } from "../imports/held.ts";
import { refuseHeld, refuseOrganization } from "./gate.ts";

export const Email = z.string().trim().max(254).toLowerCase().pipe(z.email());
const Token = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const missing = () => new ORPCError("NOT_FOUND", message("workspace.invitationNotFound"));
const live = () => gt(workspaceInvitations.expiresAt, sql`clock_timestamp()`);
const role = z.enum(WORKSPACE_ROLES);
/** Who is invited to a workspace, and as what. */
export const Invited = z.object({ email: Email, role });

function auditChange(
  tx: Tx,
  userId: string,
  workspaceId: string,
  action: "workspace.invited" | "workspace.invitationRevoked" | "workspace.invitationAccepted",
) {
  return recordAudit(tx, { workspaceId, ownerId: userId, actor: { type: "user", userId }, action, resource: { type: "workspace", id: workspaceId } });
}

/** An invitation just made, with its raw token. */
type Made = { email: string; token: string; expiresAt: Date; workspaces: { workspaceId: string; role: "manager" | "member" | "reader" }[] };

/**
 * Sends the invitation by e-mail where the install does (`inviteEmail`), and says how it went. Call it after the
 * transaction that made the invitation: whatever happens here, the invitation stays as made. `allowance`: whose
 * sending limit it counts against, the inviter's unless a move sends it (`imports/run.ts`).
 */
export async function emailInvitation(
  context: Pick<InitialContext, "db" | "auth" | "inviteEmail"> & { ownerId: string },
  made: Made,
  allowance?: "inviter" | "move",
) {
  if (!context.inviteEmail) return "off" as const;
  let emailed: "sent" | "limited" | "failed" = "failed";
  try {
    const [inviter] = await context.db.select({ id: user.id, name: user.name, language: user.language }).from(user).where(eq(user.id, context.ownerId));
    const named = await context.db
      .select({ id: workspaces.id, name: workspaces.name, organizationName: organizations.name })
      .from(workspaces)
      .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
      .where(
        inArray(
          workspaces.id,
          made.workspaces.map((w) => w.workspaceId),
        ),
      );
    emailed = await context.inviteEmail(
      {
        email: made.email,
        organizationName: named[0]!.organizationName,
        workspaces: made.workspaces.map((w) => ({ workspaceName: named.find((n) => n.id === w.workspaceId)!.name, role: w.role })),
        inviter: inviter!,
        // The link the People page shows (`WorkspaceInvitations.tsx`).
        link: new URL(`/invitation#${made.token}`, context.auth.options.baseURL).href,
        expiresAt: made.expiresAt,
      },
      allowance,
    );
  } catch (err) {
    logError("invitation e-mail failed", err);
  }
  annotate({ "dispand.invitation.emailed": emailed });
  return emailed;
}

export const invite = signedInProcedure
  .use(notJob)
  .input(Scope.extend(Invited.shape))
  .handler(({ context, input }) =>
    asManager(context.db, context.ownerId, input, "people", async () => {
      const made = await context.db.transaction(async (tx) => {
        await requireManager(tx, context.ownerId, input, "people");
        if (!(await mayGive(tx, input.workspaceId, context.ownerId, input.role))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
        const id = newId("inv");
        const token = randomBytes(32).toString("base64url");
        // `invited: null`: reissued alone, the workspace leaves the invitation to several it was part of.
        const fields = {
          id,
          inviterId: context.ownerId,
          role: input.role,
          tokenHash: hash(token),
          expiresAt: sql`clock_timestamp() + interval '7 days'`,
          invited: null,
          // A page's, even its owner's: what a page does on a click is no owner's handoff (`vouched`). Reissued from People, it is theirs.
          fromPage: !!context.pageAct,
        };
        const [row] = await tx
          .insert(workspaceInvitations)
          .values({ ...fields, email: input.email, workspaceId: input.workspaceId })
          .onConflictDoUpdate({
            target: [workspaceInvitations.workspaceId, workspaceInvitations.email],
            set: fields,
            // A page's invitation is only ever a new one: one still pending stays as it is, its link and its e-mail sent once.
            ...(context.pageAct ? { setWhere: sql`${workspaceInvitations.expiresAt} <= clock_timestamp()` } : {}),
          })
          .returning({ expiresAt: workspaceInvitations.expiresAt });
        if (!row) throw new ORPCError("CONFLICT", message("pages.alreadyInvited"));
        await auditChange(tx, context.ownerId, input.workspaceId, "workspace.invited");
        await context.pageAct?.(tx, id);
        return { id, token, expiresAt: row.expiresAt };
      });
      return { ...made, emailed: await emailInvitation(context, { ...made, email: input.email, workspaces: [input] }) };
    }),
  );

/** Workspaces of the organization, each with the role it gives, none twice. */
const Picked = z
  .array(z.object({ workspaceId: z.string().min(1), role }))
  .min(1)
  .max(100)
  .refine((picked) => new Set(picked.map((p) => p.workspaceId)).size === picked.length);

/**
 * The organization's owner invites one person to several of its workspaces, a role for each: one
 * row per workspace, all with the same token, written in one transaction in the organization's
 * scope. A workspace's pending invitation to the same address is replaced, as `invite` does.
 */
export const inviteToWorkspaces = orgOwnerProcedure.input(z.object({ email: Email, workspaces: Picked })).handler(async ({ context, input }) => {
  const made = await context.db.transaction((tx) => inviteIn(tx, { ownerId: context.ownerId, organizationId: context.access.organizationId }, input));
  return { ...made, emailed: await emailInvitation(context, { ...made, email: input.email, workspaces: input.workspaces }) };
});

/** `inviteToWorkspaces` in a transaction of its caller's: an import's, which invites who it can't give an account (`imports/`). */
export async function inviteIn(
  tx: Tx,
  { ownerId, organizationId }: { ownerId: string; organizationId: string },
  /** `fromPage`: an import's, of an invitation a page made, which stays no owner's handoff. */
  input: { email: string; workspaces: z.infer<typeof Picked>; fromPage?: boolean },
) {
  if (!(await authorizeOrganization(tx, ownerId, organizationId))) throw missing();
  const ids = input.workspaces.map((w) => w.workspaceId);
  const found = await tx
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(and(eq(workspaces.organizationId, organizationId), inArray(workspaces.id, ids)));
  if (found.length !== ids.length) throw missing();
  const invited: InvitedWorkspace[] = input.workspaces.map((w) => ({ ...w, workspaceName: found.find((f) => f.id === w.workspaceId)!.name }));
  const token = randomBytes(32).toString("base64url");
  await shareHolds(tx, ids);
  const rows = await tx
    .insert(workspaceInvitations)
    .values(
      invited.map((w) => ({
        id: newId("inv"),
        workspaceId: w.workspaceId,
        inviterId: ownerId,
        email: input.email,
        role: w.role,
        tokenHash: hash(token),
        // One instant for every row: they expire together.
        expiresAt: sql`statement_timestamp() + interval '7 days'`,
        // Only an invitation to several names them all: one to a single workspace is gone with it.
        invited: invited.length > 1 ? invited : null,
        fromPage: input.fromPage ?? false,
      })),
    )
    .onConflictDoUpdate({
      target: [workspaceInvitations.workspaceId, workspaceInvitations.email],
      set: {
        id: sql`excluded.id`,
        inviterId: sql`excluded.inviter_id`,
        role: sql`excluded.role`,
        tokenHash: sql`excluded.token_hash`,
        expiresAt: sql`excluded.expires_at`,
        invited: sql`excluded.invited`,
        // The owner's reissue from People: their handoff now, even of a page's (`vouched`).
        fromPage: sql`excluded.from_page`,
      },
    })
    .returning({ id: workspaceInvitations.id, workspaceId: workspaceInvitations.workspaceId, expiresAt: workspaceInvitations.expiresAt });
  for (const row of rows) await auditChange(tx, ownerId, row.workspaceId, "workspace.invited");
  return { token, expiresAt: rows[0]!.expiresAt, invitations: rows.map(({ id, workspaceId }) => ({ id, workspaceId })) };
}

/** Whether this install e-mails an invitation once it is made (`InitialContext.inviteEmail`), so the dialog says so before. */
export const invitationEmail = signedInProcedure.use(notJob).handler(({ context }) => ({ offered: !!context.inviteEmail }));

export const invitations = signedInProcedure
  .use(notJob)
  .input(Scope)
  .handler(({ context, input }) =>
    asManager(context.db, context.ownerId, input, "people", () =>
      context.db
        .select({ id: workspaceInvitations.id, email: workspaceInvitations.email, role: workspaceInvitations.role, expiresAt: workspaceInvitations.expiresAt })
        .from(workspaceInvitations)
        .where(and(eq(workspaceInvitations.workspaceId, input.workspaceId), live()))
        .orderBy(asc(workspaceInvitations.email))
        .then((rows) => rows),
    ),
  );

export const revokeInvitation = signedInProcedure
  .use(notJob)
  .input(Scope.extend({ id: z.string().min(1) }))
  .handler(({ context, input }) =>
    asManager(context.db, context.ownerId, input, "people", () =>
      context.db.transaction(async (tx) => {
        await requireManager(tx, context.ownerId, input, "people");
        const [row] = await tx
          .delete(workspaceInvitations)
          .where(and(eq(workspaceInvitations.id, input.id), eq(workspaceInvitations.workspaceId, input.workspaceId)))
          .returning({ id: workspaceInvitations.id });
        if (!row) throw missing();
        await auditChange(tx, context.ownerId, input.workspaceId, "workspace.invitationRevoked");
        return { revoked: true };
      }),
    ),
  );

type Part = { organizationId: string; workspaceId: string };

/**
 * The workspaces a token's invitation is for, with their organization (always one), read under
 * SYSTEM: the token is all there is. What follows reads each in its own scope, and accepts in
 * `inPlace`.
 */
async function partsOf(db: Db, token: string): Promise<Part[]> {
  const parts = await inScope(SYSTEM, () =>
    db
      .select({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(workspaceInvitations)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
      .where(eq(workspaceInvitations.tokenHash, hash(token)))
      .orderBy(asc(workspaces.id)),
  );
  if (!parts.length) throw missing();
  return parts;
}

/**
 * Runs `work` as the person where accepting writes: the one workspace's scope, or, for several,
 * their organization's, so every assignment commits in one transaction. There it reads no
 * workspace row: a recipient sees none of the organization's yet.
 */
function inPlace<T>(userId: string, parts: Part[], work: () => Promise<T>): Promise<T> {
  const [first] = parts as [Part];
  return parts.length === 1 ? inScope({ userId, ...first }, work) : inScope({ userId, organizationId: first.organizationId }, work);
}

/**
 * The inviter's authority now: their role in the workspace an invitation to one was issued for, or
 * over the organization for one issued to several (only its owner issues one), however few of its
 * workspaces are left.
 */
function authority(db: Db | Tx, inviterId: string, part: Part, several: boolean) {
  return several ? authorizeOrganization(db, inviterId, part.organizationId) : authorize(db, inviterId, part.organizationId, part.workspaceId);
}

/**
 * Whether the inviter may still grant the invitation (`authority`): the organization's owner, or, for one workspace, someone who
 * invites people there and may give its role (`mayGive`).
 */
async function mayGrant(db: Db | Tx, inviterId: string, part: Part, several: boolean, role: "manager" | "member" | "reader") {
  const held = await authority(db, inviterId, part, several);
  if (held === "owner" || several) return held === "owner";
  return (await can(db, part.workspaceId, inviterId, "people", held)) && (await mayGive(db, part.workspaceId, inviterId, role));
}

/**
 * An invitation found live and for this person (and vouched for, for a new account): its
 * organization, if the install refuses it, answers its refusal. Joining one is a write into it.
 * Never before: an expired token, or one for someone else, still answers NOT_FOUND.
 */
function refusedFor(context: Pick<InitialContext, "db">, organizationId: string) {
  refuseOrganization(context.db, organizationId);
}

/** Throws while one of the invitation's workspaces is held: before what the database's own refusal comes too late for. */
async function refuseHeldPart(db: Db, parts: Part[]): Promise<void> {
  for (const part of parts) await inScope(part, () => refuseHeld(db, eq(workspaces.id, part.workspaceId)));
}

/** The token's invitation to one of its workspaces, read in that workspace's scope. */
async function findInvitation(db: Db | Tx, token: string, address: SQL, workspaceId: string) {
  const [row] = await db
    .select({
      id: workspaceInvitations.id,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      organizationName: organizations.name,
      workspaceName: workspaces.name,
      role: workspaceInvitations.role,
      expiresAt: workspaceInvitations.expiresAt,
      inviterId: workspaceInvitations.inviterId,
      invited: workspaceInvitations.invited,
      fromPage: workspaceInvitations.fromPage,
    })
    .from(workspaceInvitations)
    .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(and(eq(workspaceInvitations.tokenHash, hash(token)), eq(workspaceInvitations.workspaceId, workspaceId), address, live()));
  if (!row) throw missing();
  return row;
}

type Invitation = Awaited<ReturnType<typeof findInvitation>>;

/** Invitations to this person's address; none for an archived person (check at use: an archive may race an acceptance). */
function addressOf(db: Db | Tx, userId: string) {
  return inArray(
    workspaceInvitations.email,
    db
      .select({ email: user.email })
      .from(user)
      .where(and(eq(user.id, userId), isNull(user.archivedAt))),
  );
}

/** Each of `parts` of the token's invitation addressed as `address` says, each read in its own scope (with the person's, when known). */
async function eachPart(db: Db, parts: Part[], token: string, address: (db: Db) => SQL, userId?: string): Promise<[Invitation, ...Invitation[]]> {
  const rows: Invitation[] = [];
  for (const part of parts)
    rows.push(await inScope({ ...(userId ? { userId } : {}), ...part }, () => findInvitation(db, token, address(db), part.workspaceId)));
  return rows as [Invitation, ...Invitation[]];
}

/**
 * The invitation's workspaces deleted since it was issued, as it named them, read under SYSTEM
 * (ids only): none for an invitation to one workspace, which is gone with it.
 */
async function deletedSince(db: Db, invited: InvitedWorkspace[] | null): Promise<InvitedWorkspace[]> {
  if (!invited) return [];
  const ids = invited.map((w) => w.workspaceId);
  const there = await inScope(SYSTEM, () => db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, ids)));
  return invited.filter((w) => !there.some((t) => t.id === w.workspaceId));
}

/**
 * What the recipient reviews: the inviter, the organization, each workspace (by name) with its role
 * and the role the person already holds there, read in that workspace's scope (kept: accepting
 * never changes one), then the workspaces deleted since. The first workspace's is also on its own,
 * as when an invitation named one.
 */
async function summary(db: Db, rows: Invitation[], parts: Part[], userId?: string) {
  const row = rows[0]!;
  const named = [];
  for (const r of rows) {
    const [held] = userId
      ? await inScope({ userId, organizationId: r.organizationId, workspaceId: r.workspaceId }, () =>
          db
            .select({ role: workspaceMembers.role })
            .from(workspaceMembers)
            .where(and(eq(workspaceMembers.workspaceId, r.workspaceId), eq(workspaceMembers.userId, userId))),
        )
      : [];
    named.push({ workspaceId: r.workspaceId, workspaceName: r.workspaceName, role: r.role, currentRole: held?.role ?? null });
  }
  named.sort((a, b) => a.workspaceName.localeCompare(b.workspaceName) || a.workspaceId.localeCompare(b.workspaceId));
  const [inviter] = await inScope({ ...(userId ? { userId } : {}), ...parts[0]! }, () =>
    db.select({ name: user.name }).from(user).where(eq(user.id, row.inviterId)),
  );
  if (!inviter) throw missing();
  const [first] = named as [(typeof named)[number]];
  return {
    organizationId: row.organizationId,
    workspaceId: first.workspaceId,
    organizationName: row.organizationName,
    workspaceName: first.workspaceName,
    role: first.role,
    expiresAt: row.expiresAt,
    inviterName: inviter.name,
    workspaces: named,
    deleted: await deletedSince(db, row.invited),
  };
}

export const invitation = signedInProcedure
  .use(notJob)
  .input(Token)
  .handler(async ({ context, input }) => {
    const parts = await partsOf(context.db, input.token);
    const rows = await eachPart(context.db, parts, input.token, (db) => addressOf(db, context.ownerId), context.ownerId);
    const [row] = rows;
    // Before the refusal: an invitation its inviter may no longer grant says nothing of the organization.
    const may = await inScope({ userId: context.ownerId, ...parts[0]! }, () => mayGrant(context.db, row.inviterId, parts[0]!, row.invited !== null, row.role));
    if (!may) throw missing();
    refusedFor(context, row.organizationId);
    return summary(context.db, rows, parts, context.ownerId);
  });

const Recipient = Token.extend({ email: Email });

/** An invitation that may make an account for `email` now, which has none: its workspaces, each with its row. */
async function registrable(context: InitialContext, { token, email }: z.infer<typeof Recipient>) {
  const parts = await partsOf(context.db, token);
  const rows = await eachPart(context.db, parts, token, () => eq(workspaceInvitations.email, email));
  await inScope(parts[0]!, () => vouched(context.db, context, rows[0], parts[0]!));
  refusedFor(context, rows[0].organizationId);
  // No account yet: identities live on authDb, and db may see only the workspace's people.
  const [taken] = await inScope(parts[0]!, () => context.authDb.select({ id: user.id }).from(user).where(eq(user.email, email)));
  if (taken) throw missing();
  return { parts, rows };
}

/** A new user can review the owner's trusted handoff before choosing a password. */
export const registrationPreview = base
  .use(notJob)
  .input(Recipient)
  .handler(async ({ context, input }) => {
    const { parts, rows } = await registrable(context, input);
    return summary(context.db, rows, parts);
  });

/**
 * Sends an invited person with no account to an identity provider: the address for the browser. It comes back to
 * `/invitation?provider=<provider>`, with `&error=<code>` when refused, and `invitationReturn` says what came of it.
 */
export const invitationProvider = base
  .use(notJob)
  .input(Recipient.extend({ provider: z.enum(PROVIDER_IDS) }))
  .handler(async ({ context, input }) => {
    await registrable(context, input);
    const started = await context.auth.api.startInvitationProvider({ headers: context.headers, body: input, returnHeaders: true }).catch((err: unknown) => {
      // Not set on this install, or its discovery can't be read now.
      if (isAPIError(err) && err.body?.code === "PROVIDER_NOT_FOUND") throw new ORPCError("SERVICE_UNAVAILABLE", message("auth.providerUnavailable"));
      throw err;
    });
    for (const cookie of started.headers.getSetCookie()) context.resHeaders.append("set-cookie", cookie);
    return { url: started.response.url };
  });

/** The invitation this browser left for a provider from, and whether the provider confirmed its address; null without one. */
export const invitationReturn = base.use(notJob).handler(async ({ context }) => {
  const step = await context.auth.api.invitationStep({ headers: context.headers, body: { end: false } });
  if (!step) return null;
  const { token, email, provider, name, accountId } = step;
  return { token, email, provider, confirmed: accountId !== undefined, name: name ?? null };
});

/** The token's rows addressed as `address` says. */
const ofToken = (token: string, address: SQL) => and(eq(workspaceInvitations.tokenHash, hash(token)), address)!;

/**
 * Claims every workspace of the token's invitation still addressed to this person and live, then,
 * once `admit` accepts its inviter (it throws otherwise), assigns the person to each, all in `tx`:
 * a race lost on any one (a second acceptance, a revocation) claims none. A role the person
 * already holds in a workspace stays. Then what an import held there for the invited address is theirs
 * (`giveBack`); `made`: their account was made for it. Run in `inPlace`.
 */
async function grant(
  context: Pick<InitialContext, "secrets" | "files" | "now"> & { moved: Moved[]; made: boolean; userId: string },
  tx: Tx,
  parts: Part[],
  addressed: SQL,
  admit: (inviterId: string) => Promise<void>,
) {
  const { userId, made } = context;
  const { organizationId } = parts[0]!;
  const ids = parts.map((p) => p.workspaceId);
  await shareHolds(tx, ids);
  const claimed = await tx
    .delete(workspaceInvitations)
    .where(and(addressed, inArray(workspaceInvitations.workspaceId, ids), live()))
    .returning({
      workspaceId: workspaceInvitations.workspaceId,
      role: workspaceInvitations.role,
      inviterId: workspaceInvitations.inviterId,
      email: workspaceInvitations.email,
    });
  if (claimed.length !== parts.length) throw missing();
  for (const inviterId of new Set(claimed.map((c) => c.inviterId))) await admit(inviterId);
  await tx.insert(organizationMembers).values({ organizationId, userId, role: "member" }).onConflictDoNothing();
  await tx
    .insert(workspaceMembers)
    .values(claimed.map((c) => ({ workspaceId: c.workspaceId, userId, role: c.role })))
    .onConflictDoNothing();
  for (const c of claimed) await auditChange(tx, userId, c.workspaceId, "workspace.invitationAccepted");
  // Here, as what writes a workspace names what reads one, which names this.
  const { giveBack } = await import("../imports/join.ts");
  for (const { workspaceId, email } of claimed) await giveBack(context, tx, { organizationId, workspaceId }, { userId, email, made });
  return { organizationId, workspaceId: claimed[0]!.workspaceId, workspaces: claimed.map(({ workspaceId, role }) => ({ workspaceId, role })) };
}

export const acceptInvitation = signedInProcedure
  .use(notJob)
  .input(Token)
  .handler(async ({ context, input }) => {
    const parts = await partsOf(context.db, input.token);
    // The invitation as issued, and its workspaces deleted since, before anything commits: what the answer names.
    const [row] = await eachPart(context.db, parts.slice(0, 1), input.token, (db) => addressOf(db, context.ownerId), context.ownerId);
    const deleted = await deletedSince(context.db, row.invited);
    const granted = await inPlace(context.ownerId, parts, () =>
      movingFiles(context.files, (moved) =>
        context.db.transaction((tx) =>
          grant(
            { ...context, moved, made: false, userId: context.ownerId },
            tx,
            parts,
            ofToken(input.token, addressOf(tx, context.ownerId)),
            async (inviterId) => {
              if (!(await mayGrant(tx, inviterId, parts[0]!, row.invited !== null, row.role))) throw missing();
              refusedFor(context, parts[0]!.organizationId);
            },
          ),
        ),
      ),
    );
    return { ...granted, deleted };
  });

/**
 * A new account is enrolled only on a server that creates its own people (`setup` on), and only
 * from an invitation of the organization's owner, checked when used: a manager, a page (`fromPage`) or a server whose
 * people come from another flow grants access to existing accounts alone.
 */
async function vouched(db: Db | Tx, context: Pick<InitialContext, "setup">, row: Pick<Invitation, "inviterId" | "invited" | "fromPage">, part: Part) {
  if (context.setup === false || row.fromPage || (await authority(db, row.inviterId, part, row.invited !== null)) !== "owner") throw missing();
}

/** The identity the provider confirmed for this very invitation and address, in this browser. */
async function confirmedIdentity({ auth, headers }: InitialContext, input: { token: string; email: string; provider: string }) {
  const step = await auth.api.invitationStep({ headers, body: { end: false } });
  if (!step?.accountId || step.token !== input.token || step.email !== input.email || step.provider !== input.provider)
    throw new ORPCError("BAD_REQUEST", message("auth.providerStepEnded"));
  return { accountId: step.accountId, providerId: step.provider };
}

/**
 * A new account through an invitation's direct handoff, vouched for by its inviter. `provider`: linked to it too, as the
 * identity that confirmed the address (`invitationProvider`). The only place an account is made with a provider.
 */
export const registerInvitation = base
  .use(notJob)
  .input(
    Token.extend({
      email: Email,
      name: PersonName,
      password: z.string().min(8).max(128),
      provider: z.enum(PROVIDER_IDS).optional(),
    }),
  )
  .handler(async ({ context, input }) => {
    const { provider } = input;
    const identity = provider && (await confirmedIdentity(context, { ...input, provider }));
    const parts = await partsOf(context.db, input.token);
    const address = eq(workspaceInvitations.email, input.email);
    const [row] = await eachPart(context.db, parts, input.token, () => address);
    // Before any identity or password hash: on a separate authDb the identity commits on its own.
    await inScope(parts[0]!, () => vouched(context.db, context, row, parts[0]!));
    refusedFor(context, row.organizationId);
    await refuseHeldPart(context.db, parts);
    const deleted = await deletedSince(context.db, row.invited);
    const userId = newId("user");
    // As the new person where accepting writes, from the identity on.
    const granted = await inPlace(userId, parts, () =>
      movingFiles(context.files, (moved) =>
        withIdentity(
          context,
          async (tx) => {
            const [created] = await tx
              .insert(user)
              .values({ id: userId, email: input.email, name: input.name, emailVerified: !!identity })
              .onConflictDoNothing({ target: user.email })
              .returning({ id: user.id });
            if (!created) throw missing();
            const password = await (await context.auth.$context).password.hash(input.password);
            await tx.insert(account).values({ id: newId("acct"), userId, accountId: userId, providerId: "credential", password });
            if (!identity) return;
            const [linked] = await tx
              .select({ id: account.id })
              .from(account)
              .where(and(eq(account.providerId, identity.providerId), eq(account.accountId, identity.accountId)));
            if (linked) throw missing();
            await tx.insert(account).values({ id: newId("acct"), userId, ...identity });
          },
          async (tx) => {
            const joined = await grant({ ...context, moved, made: true, userId }, tx, parts, ofToken(input.token, address), (inviterId) =>
              vouched(tx, context, { inviterId, invited: row.invited, fromPage: row.fromPage }, parts[0]!),
            );
            if (provider)
              for (const { workspaceId } of joined.workspaces)
                await recordAudit(tx, {
                  workspaceId,
                  ownerId: userId,
                  actor: { type: "user", userId },
                  action: "profile.providerLinked",
                  resource: { type: "user", id: userId },
                  details: { provider },
                });
            return joined;
          },
        ),
      ),
    );
    if (identity) {
      const { headers } = await context.auth.api.invitationStep({ headers: context.headers, body: { end: true }, returnHeaders: true });
      for (const cookie of headers.getSetCookie()) context.resHeaders.append("set-cookie", cookie);
    }
    return { ...granted, deleted };
  });
