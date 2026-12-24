import { addOAuthServerContext, APIError, createAuthEndpoint, getOAuthState } from "better-auth/api";
import { expireCookie } from "better-auth/cookies";
import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";
import { generateIdTokenNonce, generateState, getOAuthCallbackPath } from "better-auth/oauth2";
import { eq } from "drizzle-orm";
import type { GenericEndpointContext } from "better-auth";
import { z } from "zod";
import { PROVIDER_IDS } from "./audit/model.ts";
import type { Db } from "./db/client.ts";
import { user } from "./db/schema.ts";
import { newId } from "./ids.ts";

/** How long an invited person has, from leaving for the provider to accepting with a password. */
const STEP_SECONDS = 30 * 60;
const COOKIE = "invitation";

const Start = z.object({ token: z.string(), email: z.string(), provider: z.enum(PROVIDER_IDS) });
/**
 * `exp`: when the step ends, in seconds, set as it starts and kept on the callback. `accountId` and `name` once the provider
 * confirmed the address: the identity to link, and what the provider calls its person.
 */
const Step = Start.extend({ exp: z.number(), accountId: z.string().optional(), name: z.string().optional() });

const now = () => Math.floor(Date.now() / 1000);

/** The page the provider's round trip ends on; Better Auth adds `&error=<code>` when it refuses. */
const pageOf = (provider: string) => `/invitation?provider=${provider}`;

/** Keeps the step in this browser alone, encrypted: the invitation's token is stored nowhere else, and in no address. */
async function keep(ctx: GenericEndpointContext, step: z.infer<typeof Step>) {
  const left = step.exp - now();
  const { name, attributes } = ctx.context.createAuthCookie(COOKIE, { maxAge: left });
  ctx.setCookie(name, await symmetricEncodeJWT(step, ctx.context.secretConfig, COOKIE, left), attributes);
}

async function kept(ctx: GenericEndpointContext) {
  const value = ctx.getCookie(ctx.context.createAuthCookie(COOKIE).name);
  return Step.safeParse(value && (await symmetricDecodeJWT(value, ctx.context.secretConfig, COOKIE))).data;
}

/**
 * An invited person's way through a provider before they have an account. It is Better Auth's link of an identity to the
 * invitation's address, so its callback makes the same checks (the provider says the address is verified, and it is that
 * one), stopped before the link is written: `confirmInvited` keeps the identity for `workspace.registerInvitation`,
 * which makes the account with its password. Server only: neither endpoint has a path.
 */
export const invitationProvider = () => ({
  id: "invitation-provider",
  endpoints: {
    startInvitationProvider: createAuthEndpoint.serverOnly({ method: "POST", body: Start }, async (ctx) => {
      const provider = ctx.context.socialProviders.find((p) => p.id === ctx.body.provider);
      if (!provider) throw new APIError("NOT_FOUND", { code: "PROVIDER_NOT_FOUND", message: "Provider not found" });
      // In the server's part of the state: what a browser puts in a sign-in's request never reads as this.
      await addOAuthServerContext({ invitation: true });
      const idTokenNonce = generateIdTokenNonce(provider);
      const page = pageOf(provider.id);
      const { state, codeVerifier } = await generateState(
        { ...ctx, body: { callbackURL: page, errorCallbackURL: page } },
        // No one has this id: an identity already linked is always someone else's.
        { link: { email: ctx.body.email, userId: newId("user") }, idTokenNonce },
      );
      const url = await provider.createAuthorizationURL({
        state,
        codeVerifier,
        idTokenNonce,
        redirectURI: `${ctx.context.baseURL}${getOAuthCallbackPath(provider)}`,
      });
      await keep(ctx, { ...ctx.body, exp: now() + STEP_SECONDS });
      return { url: url.toString() };
    }),
    /** The step this browser is at, null without one; `end` forgets it. */
    invitationStep: createAuthEndpoint.serverOnly({ method: "POST", requireHeaders: true, body: z.object({ end: z.boolean() }) }, async (ctx) => {
      if (ctx.body.end) expireCookie(ctx, ctx.context.createAuthCookie(COOKIE));
      return (await kept(ctx)) ?? null;
    }),
  },
});

const invitationState = async () => {
  const context = (await getOAuthState())?.serverContext;
  return context?.invitation === true ? context : undefined;
};

/** Notes the provider's name for its person (`user.validateUserInfo`): the account Better Auth then links doesn't carry it. */
export async function noteInvitedName(name: unknown) {
  const state = await invitationState();
  if (state && typeof name === "string") state.name = name;
}

/** Before Better Auth writes a link: an invited person's isn't written, but kept for their registration, and the browser goes back to the invitation. */
export async function confirmInvited(db: Db, linked: { providerId: string; accountId: string }, ctx: GenericEndpointContext | null) {
  const state = await invitationState();
  if (!state || !ctx) return;
  const step = await kept(ctx);
  const page = pageOf(linked.providerId);
  // Better Auth checked the provider's address against the state's: the step must be for that one too, not another invitation's.
  const confirmed = (await getOAuthState())?.link?.email.toLowerCase();
  if (!step || step.provider !== linked.providerId || step.email.toLowerCase() !== confirmed) throw ctx.redirect(`${page}&error=state_mismatch`);
  const [taken] = await db.select({ id: user.id }).from(user).where(eq(user.email, step.email));
  if (taken) throw ctx.redirect(`${page}&error=account_exists`);
  // The form's own limit for a name.
  const name = z.string().trim().min(1).max(200).safeParse(state.name).data;
  await keep(ctx, { ...step, accountId: linked.accountId, name });
  throw ctx.redirect(page);
}
