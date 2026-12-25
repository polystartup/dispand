import { eq } from "drizzle-orm";
import { z } from "zod";
import { withIdentity } from "../auth.ts";
import type { AuditAction, AuditDetails } from "../audit/model.ts";
import { recordAuditAfter } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { currentScope, eachScope, inScope, refusalOf, SYSTEM } from "../db/scope.ts";
import { user } from "../db/schema.ts";
import { StorableText } from "../text.ts";
import { mine } from "./authorize.ts";
import { signedInProcedure, notJob } from "../rpc/context.ts";

/** What the person knows and can answer, at most 1,000 characters (the column's check says the same). Empty clears it. */
const Description = z.string().trim().pipe(StorableText(1000));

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
        await recordAuditAfter(db, { workspaceId, ownerId: userId, actor: { type: "user", userId }, action, resource: { type: "user", id: userId }, details });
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

export const profile = { get, update };
