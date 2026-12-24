import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin, type BetterAuthRateLimitStorage } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { twoFactor } from "better-auth/plugins/two-factor";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type AuditAction, type AuditDetails, PROVIDER_IDS, type ProviderId } from "./audit/model.ts";
import { connectorPlugins, type ProviderOptions } from "./connector/provider.ts";
import type { Db, Tx } from "./db/client.ts";
import * as schema from "./db/schema.ts";
import { confirmInvited, invitationProvider, noteInvitedName } from "./invitation-provider.ts";
import { logError } from "./log.ts";
import { PersonName, StorableText } from "./text.ts";

/** The header a sign-out names the workspace the person leaves from in (`signOut` in the web app sends it). */
const LAST_WORKSPACE_HEADER = "x-last-workspace";
const LastWorkspace = StorableText(100);

type ResetOptions = NonNullable<BetterAuthOptions["emailAndPassword"]>;

type OAuthClient = { clientId: string; clientSecret: string };
/** The identity providers people may sign in with besides their password, once each has linked theirs. */
export type SignInProviders = {
  /** An OpenID Connect provider, found by its issuer's discovery document; `name` is what its button says. */
  oidc?: OAuthClient & { issuer: string; name: string };
  google?: OAuthClient;
  /**
   * `tenantId`: the one Entra tenant to accept; by default Better Auth's `common`. The Entra app must be set to emit `email` and
   * `verified_primary_email` in the ID token, which it doesn't by default: Better Auth counts the address as verified only
   * by that claim, `verified_secondary_email` or `email_verified`, never by `xms_edov`, and a link needs a verified address.
   */
  microsoft?: OAuthClient & { tenantId?: string };
};

/** What the sign-in page may know of each provider: never its client. */
export function providerNames(providers: SignInProviders = {}): { id: ProviderId; name: string }[] {
  const names = { oidc: providers.oidc?.name ?? "", google: "Google", microsoft: "Microsoft" };
  return PROVIDER_IDS.filter((id) => providers[id]).map((id) => ({ id, name: names[id] }));
}

/** Both: a request may ask past the implicit one alone (`requestSignUp`). */
const noSignUp = { disableImplicitSignUp: true, disableSignUp: true };

const isProvider = (id: string): id is ProviderId => (PROVIDER_IDS as readonly string[]).includes(id);

/** Better Auth's paths no browser may call: a link starts from `profile.linkProvider`, which asks the password, and nothing reads a provider's tokens. */
const CLOSED_PATHS = ["/link-social", "/get-access-token", "/refresh-token", "/account-info"];

/**
 * Better Auth's generic provider, without its discovery at start: that fetch has no time limit, and every auth request
 * waits for it, so a provider that never answers would hold up password sign-in too. Left pending, the plugin fetches it
 * at the first request that names the provider, for 10 s at most, and again at the next one if that failed.
 */
function oidcProvider({ issuer, ...client }: NonNullable<SignInProviders["oidc"]>) {
  const config = {
    ...client,
    providerId: "oidc" as const,
    discoveryUrl: `${issuer.endsWith("/") ? issuer.slice(0, -1) : issuer}/.well-known/openid-configuration`,
    requireIdTokenVerification: true,
    scopes: ["openid", "email", "profile"],
    pkce: true,
    // A subject is unique only at its issuer. Without one, empty: Better Auth refuses it.
    accountSubject: ({ profile }: { profile: { sub?: unknown } }) => (typeof profile.sub === "string" && profile.sub ? `${issuer} ${profile.sub}` : ""),
    ...noSignUp,
  };
  return { ...genericOAuth({ config: [config] }), init: () => ({ context: { genericOAuthPendingDiscovery: new Map([[config.providerId, config]]) } }) };
}

/**
 * Better Auth keys a Microsoft identity by its `oid` alone, unique only within its tenant, and its `microsoft` provider has no
 * option for it: this replaces the built provider's `accountSubject`. Without either claim, empty: Better Auth refuses it.
 */
const microsoftSubject = (): BetterAuthPlugin => ({
  id: "microsoft-subject",
  init: ({ socialProviders }) => ({
    context: {
      socialProviders: socialProviders.map((provider) =>
        provider.id === "microsoft"
          ? {
              ...provider,
              accountSubject: ({ profile }: { profile: { tid?: string; oid?: string } }) => (profile.tid && profile.oid ? `${profile.tid} ${profile.oid}` : ""),
            }
          : provider,
      ),
    },
  }),
});

export type AuthOptions = {
  /** Public URL of the app. */
  baseURL: string;
  secret: string;
  /** Throttle sign-in attempts (Better Auth only does by default when NODE_ENV is production). */
  rateLimit: boolean;
  /** Where throttling counts attempts; by default Better Auth's memory store, in this process. */
  rateLimitStorage?: BetterAuthRateLimitStorage;
  /**
   * Password reset by e-mail (`/request-password-reset`), for an edition that sends mail: `send` mails the link, only ever
   * to an address marked verified (`emailVerified`), since the link goes to whoever reads that mailbox; `done` is told once
   * a reset through it changed the password, for the edition's Audit. A reset ends the person's sessions. Unset, as on a
   * self-hosted install, the request is refused (Better Auth's `RESET_PASSWORD_DISABLED`).
   */
  resetEmail?: { send: NonNullable<ResetOptions["sendResetPassword"]>; done: NonNullable<ResetOptions["onPasswordReset"]> };
  /**
   * Records what a person did to their own account through Better Auth, in each workspace they can open: `createAuth`'s
   * database may be a login with no right on `audit`. Told once the change is made; a failure is logged, and changes nothing.
   */
  audit?: (userId: string, action: AuditAction, details: AuditDetails) => Promise<void>;
  /**
   * Identity providers, none by default. None signs a person up: an identity signs in only as the person who linked it
   * (`profile.linkProvider`, or as they made their account from an invitation, `invitation-provider.ts`): the same address links nothing.
   */
  providers?: SignInProviders;
  /**
   * Tests only: how passwords are hashed and checked instead of Better Auth's scrypt, which is slow
   * on purpose. The app never sets it (`app-build.test.ts` checks).
   */
  testPasswords?: { hash: (password: string) => Promise<string>; verify: (data: { hash: string; password: string }) => Promise<boolean> };
  /** Tests only: how AI hosts' client documents are fetched (`connector/provider.ts`). */
  fetchClientDocument?: ProviderOptions["fetchClientDocument"];
};

/**
 * Better Auth with email + password. Sign-up is disabled: the owner is created only
 * through the `auth.setup` procedure. Every option whose Better Auth default depends on
 * NODE_ENV is set here, so nothing about auth changes with the runtime environment.
 */
export function createAuth(db: Db, opts: AuthOptions) {
  const reset = opts.resetEmail;
  const record = async (userId: string, action: AuditAction, details: AuditDetails = {}) => {
    await opts.audit?.(userId, action, details).catch((err: unknown) => logError("audit write failed", err));
  };
  const { oidc, google, microsoft } = opts.providers ?? {};
  const auditProvider = async (row: { userId: string; providerId: string }, action: "profile.providerLinked" | "profile.providerUnlinked") => {
    if (!isProvider(row.providerId)) return;
    await opts.audit?.(row.userId, action, { provider: row.providerId }).catch((err: unknown) => logError("audit write failed", err));
  };
  return betterAuth({
    baseURL: opts.baseURL,
    secret: opts.secret,
    database: drizzleAdapter(db, { provider: "pg", schema }),
    // The page language the user chose; null (unset) follows the browser's. Better Auth doesn't
    // check an enum's values on its own: the validator does.
    user: {
      // Refuses nothing: it is where a provider's name for its person passes before a link.
      validateUserInfo: async ({ user: person }) => noteInvitedName(person.name),
      additionalFields: {
        language: { type: ["en", "fr"], required: false, input: true, validator: { input: z.enum(["en", "fr"]).nullable() } },
        // The person's own note of where they were: it opens nothing, `workspace.mine` says what they can open.
        lastWorkspaceId: { type: "string", required: false, input: true, validator: { input: StorableText(100).nullable() } },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      ...(reset && {
        // An unverified address may not be the person's: no link goes there (the request still answers as if it had).
        sendResetPassword: async (data, request) => {
          if (data.user.emailVerified) await reset.send(data, request);
        },
        onPasswordReset: reset.done,
        revokeSessionsOnPasswordReset: true,
      }),
      ...(opts.testPasswords && { password: opts.testPasswords }),
    },
    socialProviders: {
      ...(google && { google: { ...google, ...noSignUp } }),
      ...(microsoft && { microsoft: { ...microsoft, ...noSignUp } }),
    },
    // Never `trustedProviders`: it skips the provider's own check of the address.
    account: { encryptOAuthTokens: true, accountLinking: { disableImplicitLinking: true } },
    disabledPaths: CLOSED_PATHS,
    databaseHooks: {
      account: {
        // `encryptOAuthTokens` leaves the ID token in plain, and nothing reads it: not stored.
        create: {
          before: async (row, ctx) => {
            await confirmInvited(db, row, ctx);
            return { data: { idToken: null } };
          },
          after: (row) => auditProvider(row, "profile.providerLinked"),
        },
        update: { before: async () => ({ data: { idToken: null } }) },
        delete: { after: (row) => auditProvider(row, "profile.providerUnlinked") },
      },
      user: {
        // A provider sign-in would mark the person's address verified here: no option stops it, and it is all that sign-in writes on them.
        // `/update-user` takes any name: a person's is held to what an invitation asks.
        update: {
          before: async (changed, ctx) => {
            if (ctx?.path === "/callback/:id" || ctx?.path === "/sign-in/social") return false;
            if (changed.name === undefined) return;
            const name = PersonName.safeParse(changed.name);
            if (!name.success) throw new APIError("BAD_REQUEST", { message: "A name has 1 to 200 characters" });
            return { data: { ...changed, name: name.data } };
          },
        },
      },
      // A deleted (archived) person signs in no more: no session is made for them.
      session: {
        create: {
          before: async (made) => {
            const [person] = await db.select({ archivedAt: schema.user.archivedAt }).from(schema.user).where(eq(schema.user.id, made.userId));
            if (person?.archivedAt) return false;
          },
        },
      },
    },
    hooks: {
      // Signing out saves the workspace the person leaves from in the same request that ends the session, so a save from
      // another tab or device is written before it, bar one already in flight: the next sign-in opens that workspace. A failed save doesn't stop the sign-out.
      before: createAuthMiddleware(async (ctx) => {
        // No device is trusted: whatever a code's request asks, the next sign-in asks for a code again.
        if (ctx.path?.startsWith("/two-factor/") && (ctx.body as { trustDevice?: unknown } | undefined)?.trustDevice)
          return { context: { body: { trustDevice: false } } };
        // A token the browser brings skips PKCE, `state` and the nonce kept for its sign-in: only the provider's callback signs in.
        if (ctx.path === "/sign-in/social" && (ctx.body as { idToken?: unknown } | undefined)?.idToken)
          throw new APIError("BAD_REQUEST", { code: "ID_TOKEN_REFUSED", message: "Sign in through the provider" });
        // Every account keeps its password.
        const unlinked = ctx.path === "/unlink-account" && (ctx.body as { accountId?: unknown } | undefined)?.accountId;
        if (typeof unlinked === "string") {
          const [row] = await db.select({ providerId: schema.account.providerId }).from(schema.account).where(eq(schema.account.id, unlinked));
          if (row?.providerId === "credential") throw new APIError("BAD_REQUEST", { code: "PASSWORD_REQUIRED", message: "An account keeps its password" });
        }
        if (ctx.path !== "/sign-out") return;
        // Whatever fails, the session still ends. The Audit rows are written here, as the endpoint forgets whose session it ended.
        const session = await getSessionFromCtx(ctx).catch(() => null);
        if (!session) return;
        const named = LastWorkspace.safeParse(ctx.headers?.get(LAST_WORKSPACE_HEADER));
        // Only a shortcut for the next sign-in: not saved, it opens the first workspace.
        if (named.success) await ctx.context.internalAdapter.updateUser(session.user.id, { lastWorkspaceId: named.data }).catch(() => {});
        await record(session.user.id, "profile.signedOut");
      }),
      // Better Auth sends the session's cookie again with each profile save. Arriving late, after a new sign-in, it would
      // bring the ended session's back and sign the person out. The app caches nothing in it: it isn't sent.
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/update-user") ctx.context.responseHeaders?.delete("set-cookie");
        // `was` is who the request came signed in as, none at a sign-in; `made` whose session it made, if any.
        const was = ctx.context.session?.user;
        const made = ctx.context.newSession?.user;
        // A provider's return answers with a redirect. It stands for the password, never for the code: a person with
        // two-factor on is sent back to sign in with their password and code, the session it made ended at once.
        if (made && (ctx.path?.startsWith("/callback/") || ctx.path?.startsWith("/oauth2/callback/"))) {
          if (!made.twoFactorEnabled) return record(made.id, "profile.signedIn");
          deleteSessionCookie(ctx, true);
          await ctx.context.internalAdapter.deleteSession(ctx.context.newSession!.session.token);
          ctx.context.setNewSession(null);
          const provider = encodeURIComponent(String(ctx.params?.id ?? ctx.params?.providerId ?? ""));
          throw ctx.redirect(`/login?provider=${provider}&error=two_factor_required`);
        }
        if (isAPIError(ctx.context.returned)) return;
        // A sign-in is complete once it made a session that lasts. This runs before the two-factor plugin's own hook, which
        // ends the password step's session when a code is still to come: that step is no sign-in, the code's is.
        const byPassword = ctx.path === "/sign-in/email" && !made?.twoFactorEnabled;
        const byCode = !was && (ctx.path === "/two-factor/verify-totp" || ctx.path === "/two-factor/verify-backup-code");
        if (made && (byPassword || byCode)) return record(made.id, "profile.signedIn");
        if (!was) return;
        if (ctx.path === "/change-password") return record(was.id, "profile.passwordChanged");
        // On once a code is confirmed (not at `/two-factor/enable`, which only makes the secret): the person's two-factor was the other way before a change.
        const turned = ({ "/two-factor/verify-totp": true, "/two-factor/disable": false } as Record<string, boolean>)[ctx.path];
        if (turned === undefined || was.twoFactorEnabled === turned) return;
        await record(was.id, turned ? "profile.twoFactorEnabled" : "profile.twoFactorDisabled", { by: "self" });
      }),
    },
    // The authorization server AI hosts sign in through; its HTTP routes are gated in `connector/oauth.ts`.
    plugins: [
      ...connectorPlugins({ appUrl: opts.baseURL, ...(opts.fetchClientDocument && { fetchClientDocument: opts.fetchClientDocument }) }),
      // An authenticator app's codes and ten backup codes; no code by e-mail or SMS (no `sendOTP`).
      twoFactor({ issuer: "Dispand" }),
      invitationProvider(),
      microsoftSubject(),
      ...(oidc ? [oidcProvider(oidc)] : []),
    ],
    rateLimit: { enabled: opts.rateLimit, ...(opts.rateLimitStorage ? { customStorage: opts.rateLimitStorage } : {}) },
    trustedOrigins: [opts.baseURL],
    // Never Better Auth's own printing: a failed query's error holds its parameters (a session token, an e-mail, a
    // password hash). An error a route doesn't answer goes up to the server entry, which logs it without them;
    // what Better Auth logs itself goes through `logError`, its message left out.
    onAPIError: { throw: true },
    logger: {
      log: (level, _message, ...args) => {
        if (level === "error" || level === "warn")
          logError(
            `auth ${level}`,
            args.find((a) => a instanceof Error),
          );
      },
    },
    advanced: {
      useSecureCookies: opts.baseURL.startsWith("https://"),
      disableOriginCheck: false,
      // The reverse proxy in front of the app sets X-Real-IP to the peer it saw; read nothing
      // else for the rate-limit identity.
      ipAddress: { ipAddressHeaders: ["x-real-ip"] },
      // One statement per session lookup (session joined to its person), through the relations in `db/schema.ts`.
      database: { joins: true },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Creates an identity in Better Auth's tables on `authDb`, then the domain rows on `db`. On the
 * same database (self-hosted) both run in one transaction. A database adapter may serve Better
 * Auth's tables through another login: the identity then commits first, in its own transaction,
 * and a failure after it leaves an identity with no membership, which grants nothing.
 */
export async function withIdentity<T>(
  { db, authDb }: { db: Db; authDb: Db },
  identity: (authTx: Tx) => Promise<void>,
  domain: (tx: Tx) => Promise<T>,
  // `domainFirst`: on another login, the domain rows commit first (a removal whose identity change then fails grants nothing).
  order: "identityFirst" | "domainFirst" = "identityFirst",
): Promise<T> {
  if (authDb === db) {
    return db.transaction(async (tx) => {
      if (order === "identityFirst") await identity(tx);
      const done = await domain(tx);
      if (order === "domainFirst") await identity(tx);
      return done;
    });
  }
  if (order === "identityFirst") {
    await authDb.transaction(identity);
    return db.transaction(domain);
  }
  const done = await db.transaction(domain);
  await authDb.transaction(identity);
  return done;
}
