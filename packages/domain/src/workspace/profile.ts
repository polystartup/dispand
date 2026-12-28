import { ORPCError } from "@orpc/server";
import { isAPIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { withIdentity } from "../auth.ts";
import { type AuditAction, type AuditDetails, PROVIDER_IDS } from "../audit/model.ts";
import { recordAuditAfter } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { currentScope, eachScope, inScope, refusalOf, SYSTEM } from "../db/scope.ts";
import { user } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { StorableText } from "../text.ts";
import { mine } from "./authorize.ts";
import { unlessHeld } from "./gate.ts";
import { signedInProcedure, notJob } from "../rpc/context.ts";

/** What the person knows and can answer, at most 1,000 characters (the column's check says the same). Empty clears it. */
/** What a person says of themselves. */
export const Description = z.string().trim().pipe(StorableText(1000));

/**
 * Records what a person did to their own account, once it is done. An account is the person's, not a
 * workspace's: each workspace they can open gets its row, written in that workspace's scope
 * (`eachScope`); once, as is, on a single-tenant database, for them all. None goes into an
 * organization its install refuses.
 */
export async function auditPerson(db: Db, userId: string, action: AuditAction, details?: AuditDetails): Promise<void> {
  const openable = async (within: Db) =>
    (await mine(within, userId))
      .filter(({ organizationId }) => !refusalOf(within, organizationId))
      .map(({ organizationId, workspaceId }) => ({ userId, organizationId, workspaceId }));
  // Better Auth's requests come with no scope of their own.
  await inScope({ userId }, () =>
    eachScope(db, openable, async () => {
      const pass = currentScope();
      const workspaceIds = pass && pass !== SYSTEM && pass.workspaceId ? [pass.workspaceId] : (await openable(db)).map((w) => w.workspaceId);
      for (const workspaceId of workspaceIds)
        // A held workspace takes no row: the person still signs in, and its Audit has nothing of it.
        await unlessHeld(() =>
          recordAuditAfter(db, { workspaceId, ownerId: userId, actor: { type: "user", userId }, action, resource: { type: "user", id: userId }, details }),
        );
    }),
  );
}

export const get = signedInProcedure.use(notJob).handler(async ({ context }) => {
  const [row] = await context.db.select({ description: user.description }).from(user).where(eq(user.id, context.ownerId));
  return { description: row?.description ?? null };
});

export const update = signedInProcedure
  .use(notJob)
  .input(z.object({ description: Description }))
  .handler(async ({ context, input }) => {
    const description = input.description || null;
    const userId = context.ownerId;
    // Better Auth's table is written through authDb; the audit rows, with no text, in db once it is saved.
    await withIdentity(
      context,
      async (tx) => {
        await tx.update(user).set({ description }).where(eq(user.id, userId));
      },
      async () => {},
    );
    await auditPerson(context.db, userId, "profile.updated");
    return { description };
  });

/** Guesses of a person's password through a link: Better Auth's own limit where it asks one, per person here. */
const PASSWORD_TRIES = { window: 10, max: 3 };

/**
 * Starts linking an identity provider to the person's account, their password asked first: the address to send the
 * browser to. Better Auth ends the link at its callback, for this session only and for the account's own verified address,
 * then sends the browser to `/profile?linked=<provider>`, or to `/profile?link=<provider>&error=<code>` when it refused: Your profile says what came of it.
 */
export const linkProvider = signedInProcedure
  .use(notJob)
  .input(z.object({ provider: z.enum(PROVIDER_IDS), password: z.string().min(1).max(128) }))
  .handler(async ({ context, input }) => {
    const { auth, headers } = context;
    const tries = await context.rateLimits?.consume(`password:${context.ownerId}`, PASSWORD_TRIES);
    if (tries && !tries.allowed) throw new ORPCError("TOO_MANY_REQUESTS", message("auth.passwordThrottled"));
    await auth.api.verifyPassword({ headers, body: { password: input.password } }).catch((err: unknown) => {
      if (isAPIError(err) && err.body?.code === "INVALID_PASSWORD") throw new ORPCError("FORBIDDEN", message("auth.wrongPassword"));
      throw err;
    });
    const started = await auth.api
      .linkSocialAccount({
        headers,
        body: {
          provider: input.provider,
          callbackURL: `/profile?linked=${input.provider}`,
          errorCallbackURL: `/profile?link=${input.provider}`,
          disableRedirect: true,
        },
        returnHeaders: true,
      })
      .catch((err: unknown) => {
        // Not set on this install, or its discovery can't be read now.
        if (isAPIError(err) && err.body?.code === "PROVIDER_NOT_FOUND") throw new ORPCError("SERVICE_UNAVAILABLE", message("auth.providerUnavailable"));
        throw err;
      });
    // The callback only takes the browser that holds this cookie.
    for (const cookie of started.headers.getSetCookie()) context.resHeaders.append("set-cookie", cookie);
    return { url: started.response.url };
  });

export const profile = { get, update, linkProvider };
