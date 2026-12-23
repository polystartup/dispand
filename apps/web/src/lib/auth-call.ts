import type { TFunction } from "i18next";
import type { Auth } from "@dispand/domain";
import { inferAdditionalFields } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import type { Language } from "./i18n.ts";
import { unsubscribeDevice } from "./push.ts";
import { announceSessionChange } from "./sign-out-channel.ts";
import { forgetVoiceChoices } from "./voice-choice.ts";

// The only place the Better Auth client is used (`auth-call.test.ts` enforces it): its calls
// resolve with `{ error }` on HTTP failures instead of rejecting, which is easy to ignore.
const authClient = createAuthClient({ plugins: [inferAdditionalFields<Auth>()] });

/** Failure of an auth call, with nothing but a status the UI can map to a message (0: no response). */
export class AuthCallError extends Error {
  constructor(readonly status: number) {
    super("Authentication request failed");
  }
}

type Result<T> = { data: T | null; error: { status: number } | null };

/** Runs an auth client call; throws `AuthCallError` when it rejects and when it resolves with `error`. */
export async function authCall<T>(call: () => Promise<Result<T>>): Promise<T | null> {
  let result: Result<T>;
  try {
    result = await call();
  } catch {
    throw new AuthCallError(0);
  }
  if (result.error) throw new AuthCallError(result.error.status);
  return result.data;
}

/** Client-safe message for a failed auth call, in the page's language. */
export function authErrorMessage(t: TFunction<"auth">, error: unknown): string {
  const status = error instanceof AuthCallError ? error.status : 0;
  if (status === 401 || status === 400) return t("error.invalid");
  if (status === 429) return t("error.tooMany");
  return t(status === 0 ? "error.unreachable" : "error.other");
}

export const signIn = async (email: string, password: string) => {
  const result = await authCall(() => authClient.signIn.email({ email, password }));
  announceSessionChange("signed-in");
  return result;
};

/**
 * Ends the session (saving `lastWorkspaceId` as the one they last worked in), then tells the other tabs of this browser (`useSessionChange`),
 * whichever page signed out: Sign out and Switch account alike. First, while still signed in, this browser's notifications are turned off.
 */
export const signOut = async (lastWorkspaceId?: string) => {
  await unsubscribeDevice();
  // The server saves the workspace they leave from as it ends the session (`createAuth`'s hook): the next sign-in opens it.
  await authCall(() => authClient.signOut(lastWorkspaceId ? { fetchOptions: { headers: { "x-last-workspace": lastWorkspaceId } } } : undefined));
  // The next person on this browser is asked again before a speech service hears or reads for them.
  forgetVoiceChoices();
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
