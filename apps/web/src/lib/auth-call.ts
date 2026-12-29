import type { TFunction } from "i18next";
import type { Auth } from "@dispand/domain";
import { inferAdditionalFields, twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import type { Language } from "./i18n.ts";
import { unsubscribeDevice } from "./push.ts";
import { announceSessionChange, forgetProviderSignIn, noteProviderSignIn } from "./sign-out-channel.ts";
import { forgetConversationFilters } from "./conversation-filter.ts";
import { forgetVoiceChoices } from "./voice-choice.ts";

// The only place the Better Auth client is used (`auth-call.test.ts` enforces it): its calls
// resolve with `{ error }` on HTTP failures instead of rejecting, which is easy to ignore.
const authClient = createAuthClient({ plugins: [inferAdditionalFields<Auth>(), twoFactorClient()] });

/** Failure of an auth call, with nothing but a status (0: no response) and Better Auth's code, which the UI can map to a message. */
export class AuthCallError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super("Authentication request failed");
  }
}

type Result<T> = { data: T | null; error: { status: number; code?: string } | null };

/** Runs an auth client call; throws `AuthCallError` when it rejects and when it resolves with `error`. */
export async function authCall<T>(call: () => Promise<Result<T>>): Promise<T | null> {
  let result: Result<T>;
  try {
    result = await call();
  } catch {
    throw new AuthCallError(0);
  }
  if (result.error) throw new AuthCallError(result.error.status, result.error.code);
  return result.data;
}

/** Client-safe message for a failed auth call, in the page's language. */
export function authErrorMessage(t: TFunction<"auth">, error: unknown): string {
  const status = error instanceof AuthCallError ? error.status : 0;
  if (status === 401 || status === 400) return t("error.invalid");
  if (status === 429) return t("error.tooMany");
  return t(status === 0 ? "error.unreachable" : "error.other");
}

/** The two-factor plugin's refusals that have words of their own, by its code. */
const codeErrors = {
  INVALID_CODE: "error.wrongCode",
  INVALID_BACKUP_CODE: "error.wrongCode",
  // The account's lock, then the end of this one sign-in's tries.
  ACCOUNT_TEMPORARILY_LOCKED: "error.tooManyCodes",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "error.tooManyCodes",
  INVALID_TWO_FACTOR_COOKIE: "error.signInExpired",
  INVALID_PASSWORD: "error.wrongPassword",
} as const;

/** Client-safe message for a failed two-factor call; `authErrorMessage`'s for what isn't about a code, but never its "wrong email". */
export function codeErrorMessage(t: TFunction<"auth">, error: unknown): string {
  const { status, code } = error instanceof AuthCallError ? error : new AuthCallError(0);
  if (code && code in codeErrors) return t(codeErrors[code as keyof typeof codeErrors]);
  if (status === 401) return t("error.sessionEnded");
  return status === 400 ? t("error.other") : authErrorMessage(t, error);
}

/**
 * Whether a refusal of a signed-in person's two-factor call means their session ended. With none, Better Auth takes a code for a
 * sign-in's, and says that sign-in has no cookie.
 */
export const sessionEnded = (error: unknown) => error instanceof AuthCallError && error.status === 401 && error.code !== "INVALID_CODE";

/** Whether a call failed without the server's answer to it, so what it asked for may be done: nothing came back, or a 5xx. */
export const answerLost = (error: unknown) => error instanceof AuthCallError && (error.status === 0 || error.status >= 500);

/** Whether the account's codes, backup codes included, are refused for now. */
export const codesAreLocked = (error: unknown) => error instanceof AuthCallError && error.code === "ACCOUNT_TEMPORARILY_LOCKED";

/** Whether the sign-in a code was for is over, so only the password starts another: its cookie expired, or it has no tries left. */
export const signInIsOver = (error: unknown) =>
  error instanceof AuthCallError && (error.code === "INVALID_TWO_FACTOR_COOKIE" || error.code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE");

/** `needsCode`: the password was right, and `signInWithCode` finishes the sign-in. */
export const signIn = async (email: string, password: string) => {
  const result = await authCall(() => authClient.signIn.email({ email, password }));
  const needsCode = result !== null && "twoFactorRedirect" in result;
  if (!needsCode) announceSessionChange("signed-in");
  return { needsCode };
};

/** Starts a provider's sign-in: the browser leaves for the provider, and comes back to `callbackURL`, or to `errorCallbackURL` with `?error=<code>`. */
export const signInWithProvider = async (provider: string, callbackURL: string, errorCallbackURL: string) => {
  // Before the call: its answer already sends the browser away.
  noteProviderSignIn();
  try {
    return await authCall(() => authClient.signIn.social({ provider, callbackURL, errorCallbackURL }));
  } catch (error) {
    forgetProviderSignIn();
    throw error;
  }
};

/** The providers the signed-in person has linked, with the id Better Auth unlinks by and when they linked it; their password is not one. */
export const linkedProviders = async () =>
  ((await authCall(() => authClient.listAccounts())) ?? [])
    .filter((row) => row.providerId !== "credential")
    .map((row) => ({ accountId: row.id, provider: row.providerId, since: new Date(row.createdAt) }));

/** Unlinks one of `linkedProviders`. Better Auth refuses (`SESSION_NOT_FRESH`) when the session is older than a day: `sessionIsOld`. */
export const unlinkProvider = (accountId: string) => authCall(() => authClient.unlinkAccount({ accountId } as never));

/** Takes the browser to the provider's address (a full page load, away from the app). */
export const goTo = (url: string) => window.location.assign(url);

export const sessionIsOld = (error: unknown) => error instanceof AuthCallError && error.code === "SESSION_NOT_FRESH";

/** A typed code without its spaces and hyphens. */
export const bareCode = (typed: string) => typed.replace(/[\s-]/g, "");

/** Finishes a sign-in with six digits from an authenticator app, or anything else as a backup code; spaces and hyphens don't count. */
export const signInWithCode = async (typed: string) => {
  const code = bareCode(typed);
  await (/^\d{6}$/.test(code)
    ? authCall(() => authClient.twoFactor.verifyTotp({ code }))
    : // Better Auth compares the whole code, with the hyphen it put after the fifth character.
      authCall(() => authClient.twoFactor.verifyBackupCode({ code: `${code.slice(0, 5)}-${code.slice(5)}` })));
  announceSessionChange("signed-in");
};

/**
 * Ends the session (saving `lastWorkspaceId` as the one they last worked in), then tells the other tabs of this browser (`useSessionChange`),
 * whichever page signed out: Sign out and Switch account alike. First, while still signed in, this browser's notifications are turned off.
 */
export const signOut = async (lastWorkspaceId?: string) => {
  await unsubscribeDevice();
  // The server saves the workspace they leave from as it ends the session (`createAuth`'s hook): the next sign-in opens it.
  await authCall(() => authClient.signOut(lastWorkspaceId ? { fetchOptions: { headers: { "x-last-workspace": lastWorkspaceId } } } : undefined));
  // The next person on this browser is asked again before a speech service hears or reads for them, and sees their own conversations first.
  forgetVoiceChoices();
  forgetConversationFilters();
  announceSessionChange("signed-out");
};

/** Saves the user's page language; null follows the browser's. */
export const saveLanguage = (language: Language | null) => authCall(() => authClient.updateUser({ language }));

/** Saves the workspace the user works in, opened at their next sign-in on any device. */
export const saveLastWorkspace = (lastWorkspaceId: string) => authCall(() => authClient.updateUser({ lastWorkspaceId }));

/**
 * Changes the signed-in person's password and ends their other sessions (this one gets a new cookie).
 * Better Auth answers 400 both for a wrong current password and for a new one under 8 characters: the form checks the length first.
 */
export const changePassword = (currentPassword: string, newPassword: string) =>
  authCall(() => authClient.changePassword({ currentPassword, newPassword, revokeOtherSessions: true }));

/** Whether the signed-in person has two-factor sign-in on, and their email. No session is an answer to Better Auth, not an error: it throws the 401 here. */
export const twoFactorState = async () => {
  const session = await authCall(() => authClient.getSession());
  if (!session) throw new AuthCallError(401);
  return { on: !!session.user.twoFactorEnabled, email: session.user.email };
};

/** Makes the secret and the backup codes, for the person's password; two-factor stays off until `confirmTwoFactor`. */
export const startTwoFactor = async (password: string) => {
  const made = await authCall(() => authClient.twoFactor.enable({ password }));
  if (made?.method !== "totp") throw new AuthCallError(500);
  return { totpURI: made.totpURI, backupCodes: made.backupCodes };
};

/** Turns two-factor on with a code that proves the app has the secret (spaces and hyphens ignored). */
export const confirmTwoFactor = (code: string) => authCall(() => authClient.twoFactor.verifyTotp({ code: bareCode(code) }));

export const stopTwoFactor = (password: string) => authCall(() => authClient.twoFactor.disable({ password }));

/** Ten new backup codes: the ones before no longer work. */
export const renewBackupCodes = async (password: string) => {
  const made = await authCall(() => authClient.twoFactor.generateBackupCodes({ password }));
  if (!made) throw new AuthCallError(500);
  return made.backupCodes;
};
