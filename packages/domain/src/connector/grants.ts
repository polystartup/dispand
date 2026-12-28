import { createHash } from "node:crypto";
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { and, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
import { withIdentity } from "../auth.ts";
import { recordAudit } from "../audit/record.ts";
import type { AuditActor } from "../audit/model.ts";
import type { Db } from "../db/client.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { connectorGrants, oauthAccessToken, oauthRefreshToken, session } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import { authorize, type Role } from "../workspace/authorize.ts";
import { heldRefusal, notHeld } from "../workspace/gate.ts";
import { labelKind, type GrantEndReason } from "./model.ts";
import { ACCESS_PREFIX, CODE_TTL_S, REFRESH_REUSE_S } from "./provider.ts";

// Connector grants: a person's connection of an AI host to one workspace, and the tokens that act
// for it. The provider plugin issues the tokens and names the grant in their `reference_id`; a
// grant lives while it holds a live refresh token, read at use, and ends only through `endGrant`.

/**
 * How long after its rotation a refresh token still counts for its grant: the plugin revokes the
 * old token before it writes the new one, so a grant mid-refresh would otherwise look dead.
 */
const ROTATION_GRACE_MS = REFRESH_REUSE_S * 1000;

const ended = meter("connector").counter("dispand.connector.grants_ended", { description: "Connector grants ended, by client label and reason" });

/** What a connector token resolves to: the grant and the person's role in its workspace, read now. */
export type ConnectorGrant = {
  grantId: string;
  userId: string;
  organizationId: string;
  workspaceId: string;
  role: Role;
};

/** A grant's person and place: what SYSTEM may read of it, its scope for the rest. */
const placeOf = { userId: connectorGrants.userId, organizationId: connectorGrants.organizationId, workspaceId: connectorGrants.workspaceId };

/** Where grants (`db`) and the plugin's tokens (`authDb`, Better Auth's tables) are. */
export type GrantStores = { db: Db; authDb: Db };

/** A token as the plugin stores it: SHA-256, base64url, of the token without its prefix (`dc_`, or `dcr_` for a refresh token). */
export const storedToken = (token: string, prefix = ACCESS_PREFIX) => createHash("sha256").update(token.slice(prefix.length)).digest("base64url");

/** Whether the grant holds a refresh token that is unrevoked and unexpired, or was rotated within the minute. */
export async function holdsRefreshToken(authDb: Db, grantId: string, now: Date): Promise<boolean> {
  const [held] = await authDb
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.referenceId, grantId),
        or(
          and(isNull(oauthRefreshToken.revoked), gt(oauthRefreshToken.expiresAt, now)),
          and(isNotNull(oauthRefreshToken.rotatedAt), gt(oauthRefreshToken.rotatedAt, new Date(now.getTime() - ROTATION_GRACE_MS))),
        ),
      ),
    )
    .limit(1);
  return !!held;
}

/**
 * The one end path: ends the grant for `reason`, with its `connector.revoked` row, and deletes its
 * tokens. Deleted rather than revoked, as an expired code is: a revoked refresh token presented again
 * is a reuse, which would end every grant of that client and person. The grant ends first, in its
 * own transaction: once it has, a failure to delete its tokens grants nothing, as every token is
 * checked against it. Ending an ended grant does nothing; returns whether this call ended it.
 */
export async function endGrant(stores: GrantStores, grantId: string, reason: GrantEndReason, by: AuditActor): Promise<boolean> {
  // Its place read first, and the whole end run in it: a transaction keeps the scope it began in, whatever its caller's
  // (the hourly pass's SYSTEM, the token endpoint's none, another workspace's request).
  const [placed] = await inScope(SYSTEM, () => stores.db.select(placeOf).from(connectorGrants).where(eq(connectorGrants.id, grantId)));
  if (!placed) return false;
  let done = false;
  const deleteTokens = async (authDb: Pick<Db, "delete">) => {
    await authDb.delete(oauthAccessToken).where(eq(oauthAccessToken.referenceId, grantId));
    await authDb.delete(oauthRefreshToken).where(eq(oauthRefreshToken.referenceId, grantId));
  };
  await inScope(placed, () =>
    withIdentity(
      stores,
      async (authTx) => {
        if (done) await deleteTokens(authTx);
      },
      async (tx) => {
        const [grant] = await tx
          .update(connectorGrants)
          .set({ endedAt: new Date(), endReason: reason })
          .where(and(eq(connectorGrants.id, grantId), isNull(connectorGrants.endedAt)))
          .returning({ label: connectorGrants.label });
        if (!grant) return;
        done = true;
        await recordAudit(tx, {
          workspaceId: placed.workspaceId,
          ownerId: placed.userId,
          actor: by,
          action: "connector.revoked",
          resource: { type: "connector", id: grantId },
          details: { clientLabel: grant.label, reason },
        });
        ended.add(1, { "dispand.connector.client": labelKind(grant.label), "dispand.connector.end": reason });
      },
      "domainFirst",
    ),
  ).catch(async (err: unknown) => {
    // Its workspace held, its tokens, no workspace's, go now, whoever asked; the grant ends with the first pass after the
    // release, and a person who asked is told it waits.
    if (!heldRefusal(err)) throw err;
    done = false;
    await deleteTokens(stores.authDb);
    if (reason === "person" || reason === "manager") throw err;
  });
  return done;
}

/**
 * The hourly pass over open grants older than a code's lifetime that hold no live refresh token:
 * one that never had a refresh token ends as never exchanged (its code expired), one whose refresh
 * tokens expired (30 days unused) or went as expired. A grant in use is checked at each call too.
 */
export async function sweepGrants(stores: GrantStores, now: Date): Promise<void> {
  const open = await inScope(SYSTEM, () =>
    stores.db
      .select({ id: connectorGrants.id })
      .from(connectorGrants)
      .where(
        and(notHeld(connectorGrants.workspaceId), isNull(connectorGrants.endedAt), lt(connectorGrants.createdAt, new Date(now.getTime() - CODE_TTL_S * 1000))),
      ),
  );
  for (const { id } of open) {
    if (await holdsRefreshToken(stores.authDb, id, now)) continue;
    const [had] = await stores.authDb.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.referenceId, id)).limit(1);
    await endGrant(stores, id, had ? "expired" : "never-exchanged", { type: "scheduler" });
  }
}

const unknown = () => new OAuthError(OAuthErrorCode.InvalidToken, "Unknown token");

/**
 * The connector token check, for `/mcp`'s gate: the hashed token in the plugin's table, unrevoked,
 * unexpired and, if issued in a browser session, that session still live; its grant not ended, of
 * the token's person, holding a live refresh token; and the person's role in its workspace, read now.
 * A grant whose refresh tokens are gone, or whose person lost the workspace, is ended on the way.
 * Every refusal is the same unknown token; the token itself is never logged or traced.
 */
export function connectorTokens(stores: GrantStores): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token): Promise<AuthInfo> {
      const now = new Date();
      const [found] = await stores.authDb
        .select({
          userId: oauthAccessToken.userId,
          clientId: oauthAccessToken.clientId,
          referenceId: oauthAccessToken.referenceId,
          sessionId: oauthAccessToken.sessionId,
          resources: oauthAccessToken.resources,
          scopes: oauthAccessToken.scopes,
          expiresAt: oauthAccessToken.expiresAt,
          revoked: oauthAccessToken.revoked,
        })
        .from(oauthAccessToken)
        .where(eq(oauthAccessToken.token, storedToken(token)));
      if (!found?.userId || !found.referenceId || !found.expiresAt || found.expiresAt <= now || found.revoked) throw unknown();
      if (found.sessionId) {
        const [live] = await stores.authDb
          .select({ id: session.id })
          .from(session)
          .where(and(eq(session.id, found.sessionId), gt(session.expiresAt, now)));
        if (!live) throw unknown();
      }
      const [grant] = await inScope(SYSTEM, () =>
        stores.db
          .select({ id: connectorGrants.id, ...placeOf, clientId: connectorGrants.clientId, endedAt: connectorGrants.endedAt })
          .from(connectorGrants)
          .where(eq(connectorGrants.id, found.referenceId!)),
      );
      if (!grant || grant.endedAt || grant.userId !== found.userId || grant.clientId !== found.clientId) throw unknown();
      if (!(await holdsRefreshToken(stores.authDb, grant.id, now))) {
        await endGrant(stores, grant.id, "expired", { type: "scheduler" });
        throw unknown();
      }
      const role = await inScope({ userId: grant.userId }, () => authorize(stores.db, grant.userId, grant.organizationId, grant.workspaceId));
      if (!role) {
        await endGrant(stores, grant.id, "access-lost", { type: "scheduler" });
        throw unknown();
      }
      const connected: ConnectorGrant = {
        grantId: grant.id,
        userId: grant.userId,
        organizationId: grant.organizationId,
        workspaceId: grant.workspaceId,
        role,
      };
      return {
        token,
        clientId: found.clientId,
        scopes: found.scopes,
        expiresAt: Math.floor(found.expiresAt.getTime() / 1000),
        // A token bound to anything but one resource names none, and the gate refuses it.
        ...(found.resources?.length === 1 ? { resource: new URL(found.resources[0]!) } : {}),
        extra: { grant: connected },
      };
    },
  };
}

/** The grant a request's verified token resolved to (`connectorTokens`). */
export const grantOf = (auth: AuthInfo | undefined) => (auth?.extra as { grant?: ConnectorGrant } | undefined)?.grant;
