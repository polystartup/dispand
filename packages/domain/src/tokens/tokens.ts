import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, lt, or, type SQL } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { accessTokens, workspaces } from "../db/schema.ts";
import { emitLog } from "../telemetry/index.ts";
import { authorize, type Role } from "../workspace/authorize.ts";
import { heldRefusal, unlessHeld } from "../workspace/gate.ts";
import { can } from "../workspace/permissions.ts";
import { GROUP_PERMISSION, type TokenGroup } from "./model.ts";

// Access tokens: a person's own credentials for scripts, each for one workspace and some read
// groups. A token gives what its person has there now, never more, until its end date; it ends
// sooner only through `endTokens`, which deletes it.

export const TOKEN_PREFIX = "dpt_";
/** 32 random bytes in base64url. */
const TOKEN_SHAPE = /^dpt_[A-Za-z0-9_-]{43}$/;
const USED_EVERY_MS = 60_000;

/** Of `groups`, those the person may read now: a group that takes a permission (`GROUP_PERMISSION`) while they hold it. */
export async function heldGroups(db: Db | Tx, workspaceId: string, userId: string, role: Role | null, groups: readonly TokenGroup[]): Promise<TokenGroup[]> {
  // Each group once, however often it is named.
  const distinct = [...new Set(groups)];
  const held = await Promise.all(distinct.map(async (g) => !GROUP_PERMISSION[g] || (await can(db, workspaceId, userId, GROUP_PERMISSION[g], role))));
  return groups.filter((g) => held[distinct.indexOf(g)]);
}

/** A token as it is stored: the SHA-256 of all of it. */
export const digestOf = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Whom a token acts for and where, with their role there read now, and what it reads: a group that takes a permission only
 * while they hold it. `id`: the token's own, never the bearer.
 */
export type FoundToken = { id: string; userId: string; organizationId: string; workspaceId: string; role: Role; groups: TokenGroup[] };

/**
 * What a bearer gives now, or null, whatever the reason: not shaped as an access token (no query is made), unknown, past
 * its end, or its person with no role in the workspace, a reader included. An organization the install refuses is the
 * caller's to refuse, as at every entry (`workspace/gate.ts`).
 */
export async function findAccessToken(db: Db, bearer: string): Promise<FoundToken | null> {
  if (!TOKEN_SHAPE.test(bearer)) return null;
  const now = new Date();
  const [found] = await inScope(SYSTEM, () =>
    db
      .select({
        id: accessTokens.id,
        userId: accessTokens.userId,
        organizationId: workspaces.organizationId,
        workspaceId: accessTokens.workspaceId,
        endsAt: accessTokens.endsAt,
      })
      .from(accessTokens)
      .innerJoin(workspaces, eq(workspaces.id, accessTokens.workspaceId))
      .where(eq(accessTokens.tokenHash, digestOf(bearer))),
  );
  if (!found || found.endsAt <= now) return null;
  const { id, userId, organizationId, workspaceId } = found;
  const role = await inScope({ userId }, () => authorize(db, userId, organizationId, workspaceId));
  if (!role) return null;
  return inScope({ userId, organizationId, workspaceId }, async () => {
    const [token] = await db.select({ groups: accessTokens.groups, lastUsedAt: accessTokens.lastUsedAt }).from(accessTokens).where(eq(accessTokens.id, id));
    // Ended since it was found.
    if (!token) return null;
    const stale = new Date(now.getTime() - USED_EVERY_MS);
    // A held workspace is read as it is: its token's last use waits for the next one after the release.
    if (!token.lastUsedAt || token.lastUsedAt < stale)
      await unlessHeld(() =>
        db
          .update(accessTokens)
          .set({ lastUsedAt: now })
          .where(and(eq(accessTokens.id, id), or(isNull(accessTokens.lastUsedAt), lt(accessTokens.lastUsedAt, stale)))),
      );
    return {
      id,
      userId,
      organizationId,
      workspaceId,
      role,
      groups: await heldGroups(db, workspaceId, userId, role, token.groups),
    };
  });
}

/** Why tokens end: revoked, by their person or a manager, or their person's access to the workspace lost. */
type End = { action: "token.revoked"; details: { by: "self" | "manager" } } | { action: "token.ended"; details: { reason: "accessLost" } };

/** The one end path: deletes the tokens `where` matches, each with its Audit row (none in a held workspace), filed under its person, by `actorId`. Returns how many. */
export async function endTokens(tx: Tx, where: SQL | undefined, end: End, actorId: string): Promise<number> {
  const ended = await tx.delete(accessTokens).where(where).returning({
    id: accessTokens.id,
    userId: accessTokens.userId,
    workspaceId: accessTokens.workspaceId,
    name: accessTokens.name,
    groups: accessTokens.groups,
  });
  if (!ended.length) return 0;
  await tx
    .transaction(async (rows) => {
      for (const token of ended) {
        await recordAudit(rows, {
          workspaceId: token.workspaceId,
          ownerId: token.userId,
          actor: { type: "user", userId: actorId },
          action: end.action,
          resource: { type: "token", id: token.id },
          details: { tokenName: token.name, groups: token.groups.join(","), ...end.details },
        });
      }
    })
    .catch((err: unknown) => {
      // A held workspace takes no Audit row, but a leaked token must still end at once: it goes without one (`hold_triggers`).
      if (end.action !== "token.revoked" || !heldRefusal(err)) throw err;
      emitLog("audit", "warn", "audit row not kept, its workspace held", { "dispand.audit.action": end.action });
    });
  return ended.length;
}

/** Ends the person's tokens of these workspaces, in the transaction that ends their access there: invited again, they find none. */
export async function endPersonTokens(tx: Tx, workspaceIds: string[], userId: string, by: string): Promise<void> {
  if (!workspaceIds.length) return;
  const theirs = and(inArray(accessTokens.workspaceId, workspaceIds), eq(accessTokens.userId, userId));
  await endTokens(tx, theirs, { action: "token.ended", details: { reason: "accessLost" } }, by);
}
