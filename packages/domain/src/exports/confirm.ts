import { ORPCError } from "@orpc/server";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { memoryRateLimits } from "../connector/limits.ts";
import { message } from "../messages/index.ts";
import { type InitialContext, orgOwnerProcedure } from "../rpc/context.ts";
import { meter } from "../telemetry/index.ts";

// Confirming who one is again, for the two acts a session alone isn't enough for: an export of a workspace, and the release
// of one exported to move. Better Auth checks the password and keeps the confirmation, of one session, for five minutes.
// Someone with no password here signs in again: a session made in the last five minutes is their confirmation.

export const CONFIRMED_MS = 5 * 60_000;
/** Wrong or right, a person's tries at their password in a minute: Better Auth counts those of its own routes alone. */
const TRIES = { window: 60, max: 5 };
/** Where they are counted without the install's own storage. */
const ownLimits = memoryRateLimits();

const confirmations = meter("workspace").counter("dispand.workspace.confirmations", { description: "Confirmations of who an owner is, by how each ended" });

type Asked = InitialContext & { ownerId: string };
const nowOf = (context: InitialContext) => context.now?.() ?? new Date();
const identifierOf = (sessionId: string) => `confirmed:${sessionId}`;

/** The session a request is made in; it isn't renewed. */
async function sessionOf(context: Asked) {
  const found = await context.auth.api.getSession({ headers: context.headers, query: { disableRefresh: true } });
  if (found?.user.id !== context.ownerId) throw new ORPCError("UNAUTHORIZED", message("auth.signIn"));
  return found.session;
}

/** How this person confirms who they are, and whether they did in the last five minutes, in this session. */
async function confirmationOf(context: Asked): Promise<{ by: "password" | "signIn"; confirmed: boolean }> {
  const session = await sessionOf(context);
  const { internalAdapter } = await context.auth.$context;
  const now = nowOf(context).getTime();
  const account = await internalAdapter.findCredentialAccount(context.ownerId);
  if (!account?.password) {
    const age = now - new Date(session.createdAt).getTime();
    return { by: "signIn", confirmed: age >= 0 && age < CONFIRMED_MS };
  }
  const kept = await internalAdapter.findVerificationValue(identifierOf(session.id));
  return { by: "password", confirmed: kept?.value === context.ownerId && new Date(kept.expiresAt).getTime() > now };
}

/** Throws unless the person confirmed who they are in the last five minutes, in this session: asked by each procedure that needs it, never by its page alone. */
export async function requireConfirmed(context: Asked): Promise<void> {
  const { by, confirmed } = await confirmationOf(context);
  if (!confirmed) throw new ORPCError("FORBIDDEN", message(by === "password" ? "export.notConfirmed" : "export.signInAgain"));
}

export const confirmation = orgOwnerProcedure.handler(({ context }) => confirmationOf(context));

/** Checks the person's password again, and keeps that they gave it for five minutes, for this session. */
export const confirm = orgOwnerProcedure.input(z.object({ password: z.string().min(1).max(256) })).handler(async ({ context, input }) => {
  const counted = await (context.rateLimits ?? ownLimits).consume(`confirm:${context.ownerId}`, TRIES);
  if (!counted.allowed) {
    confirmations.add(1, { "dispand.result": "limited" });
    throw new ORPCError("TOO_MANY_REQUESTS", message("export.tooManyTries"));
  }
  const session = await sessionOf(context);
  try {
    await context.auth.api.verifyPassword({ body: input, headers: context.headers });
  } catch (err) {
    if (!(err instanceof APIError)) throw err;
    confirmations.add(1, { "dispand.result": "refused" });
    throw new ORPCError("FORBIDDEN", message("export.wrongPassword"));
  }
  const { internalAdapter } = await context.auth.$context;
  const identifier = identifierOf(session.id);
  await internalAdapter.deleteVerificationByIdentifier(identifier);
  await internalAdapter.createVerificationValue({ identifier, value: context.ownerId, expiresAt: new Date(nowOf(context).getTime() + CONFIRMED_MS) });
  confirmations.add(1, { "dispand.result": "ok" });
  return { confirmed: true };
});
