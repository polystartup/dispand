import { ORPCError } from "@orpc/server";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { inScope, refusalOf, SYSTEM } from "../db/scope.ts";
import { connectorGrants, oauthAccessToken, user } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { listMine } from "../workspace/authorize.ts";
import { changeRefusal } from "../workspace/gate.ts";
import { endGrant, holdsRefreshToken, type GrantStores } from "./grants.ts";

// Settings › Connected apps: the AI hosts a person connected, in every workspace they may open, and
// for a manager the workspace's other connections; each ends at once through the one end path.

/** A connection as the page lists it: its client's label, never the client's URL. */
type ConnectedApp = { grantId: string; label: string; workspaceId: string; workspaceName: string; connectedAt: Date; lastUsedAt: Date | null };

/** A grant is listed while connected: exchanged, not ended, with a live refresh token. A pending one never is. */
async function connected<T extends { grantId: string; connectedAt: Date }>(stores: GrantStores, rows: T[], now: Date) {
  const listed: (T & { lastUsedAt: Date | null })[] = [];
  for (const row of rows) {
    if (!(await holdsRefreshToken(stores.authDb, row.grantId, now))) continue;
    // Last used: the newest access token, as a host gets one only when it calls (hourly at most).
    const [token] = await stores.authDb
      .select({ at: oauthAccessToken.createdAt })
      .from(oauthAccessToken)
      .where(eq(oauthAccessToken.referenceId, row.grantId))
      .orderBy(desc(oauthAccessToken.createdAt))
      .limit(1);
    listed.push({ ...row, lastUsedAt: token?.at ?? null });
  }
  return listed.sort((a, b) => b.connectedAt.getTime() - a.connectedAt.getTime());
}

const grantColumns = { grantId: connectorGrants.id, label: connectorGrants.label, connectedAt: connectorGrants.createdAt };

const list = memberProcedure.use(notJob).handler(async ({ context }) => {
  const now = new Date();
  const userId = context.actorId;
  // An organization the install refuses is left out: what lies there can't be read from elsewhere.
  const places = (await inScope({ userId }, () => listMine(context.db, userId))).filter(({ organizationId }) => !refusalOf(context.db, organizationId));
  const mine: Omit<ConnectedApp, "lastUsedAt">[] = (
    await Promise.all(
      places.map(({ organizationId, workspaceId, name }) =>
        inScope({ userId, organizationId, workspaceId }, async () =>
          (
            await context.db
              .select(grantColumns)
              .from(connectorGrants)
              .where(and(eq(connectorGrants.workspaceId, workspaceId), eq(connectorGrants.userId, userId), isNull(connectorGrants.endedAt)))
          ).map((row) => ({ ...row, workspaceId, workspaceName: name ?? "" })),
        ),
      ),
    )
  ).flat();
  const { role, workspaceId } = context.access;
  const manages = role === "owner" || role === "manager";
  const others = manages
    ? await context.db
        .select({ ...grantColumns, person: user.name })
        .from(connectorGrants)
        .innerJoin(user, eq(user.id, connectorGrants.userId))
        .where(and(eq(connectorGrants.workspaceId, workspaceId), ne(connectorGrants.userId, userId), isNull(connectorGrants.endedAt)))
    : [];
  return {
    mine: await connected(context, mine, now),
    // Null for a member: the workspace's other connections are a manager's to see.
    others: manages ? await connected(context, others, now) : null,
  };
});

/**
 * Ends a connection at once: the person's own, in any workspace, or, for a manager of the workspace
 * the request names, another person's there. Its tokens stop at their next call, as every token is
 * checked against its grant.
 */
const disconnect = memberProcedure
  .use(notJob)
  .input(z.object({ grantId: z.string().min(1).max(100) }))
  .handler(async ({ input, context }) => {
    const [placed] = await inScope(SYSTEM, () =>
      context.db
        .select({ userId: connectorGrants.userId, organizationId: connectorGrants.organizationId, workspaceId: connectorGrants.workspaceId })
        .from(connectorGrants)
        .where(eq(connectorGrants.id, input.grantId)),
    );
    // Their own only where they still belong: a former member's grant ends with their access, not by id.
    const own =
      placed?.userId === context.actorId &&
      (await inScope({ userId: context.actorId }, () => listMine(context.db, context.actorId))).some((p) => p.workspaceId === placed.workspaceId);
    const { role, workspaceId } = context.access;
    const managed = placed?.workspaceId === workspaceId && (role === "owner" || role === "manager");
    if (!placed || (!own && !managed)) throw new ORPCError("NOT_FOUND", message("connector.notFound"));
    const refused = await changeRefusal(context.db, placed, "request");
    if (refused) throw refused;
    const ended = await endGrant(context, input.grantId, own ? "person" : "manager", { type: "user", userId: context.actorId });
    return { ended };
  });

export const connectedApps = { list, disconnect };
