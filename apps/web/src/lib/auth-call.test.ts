import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createI18n } from "./i18n.ts";

const client = vi.hoisted(() => ({
  signOut: vi.fn(),
  signIn: { email: vi.fn(), social: vi.fn() },
  getSession: vi.fn(),
  changePassword: vi.fn(),
  twoFactor: { verifyTotp: vi.fn(), verifyBackupCode: vi.fn() },
}));
vi.mock("better-auth/react", () => ({ createAuthClient: () => client }));
const push = vi.hoisted(() => ({ unsubscribeDevice: vi.fn(async () => {}) }));
vi.mock("./push.ts", () => push);
const {
  AuthCallError,
  authCall,
  authErrorMessage,
  changePassword,
  codeErrorMessage,
  confirmTwoFactor,
  signIn,
  signInWithCode,
  signInWithProvider,
  signOut,
  twoFactorState,
} = await import("./auth-call.ts");

test("authCall returns the data when the call succeeds", async () => {
  await expect(authCall(async () => ({ data: { ok: true }, error: null }))).resolves.toEqual({ ok: true });
});

test("authCall throws when the call resolves with an error", async () => {
  const error = await authCall(async () => ({ data: null, error: { status: 500 } })).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AuthCallError);
  expect(error).toMatchObject({ status: 500 });
});

test("authCall throws when the call rejects, without exposing the cause", async () => {
  const error = await authCall(async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5");
  }).catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 0, message: "Authentication request failed" });
});

test("authErrorMessage maps statuses to client-safe text, in the page's language", () => {
  const en = createI18n("en").getFixedT(null, "auth");
  const fr = createI18n("fr").getFixedT(null, "auth");
  expect(authErrorMessage(en, new AuthCallError(401))).toBe("Wrong email or password.");
  expect(authErrorMessage(en, new AuthCallError(429))).toMatch(/Too many/);
  expect(authErrorMessage(en, new AuthCallError(500))).toBe("Something went wrong. Try again.");
  expect(authErrorMessage(en, new Error("anything"))).toMatch(/reach the server/);
  expect(authErrorMessage(fr, new AuthCallError(401))).toBe("E-mail ou mot de passe incorrect.");
});

test("signOut names the workspace the person leaves from in a header, for the server to save", async () => {
  client.signOut.mockResolvedValue({ data: {}, error: null });
  await signOut("ws_b");
  expect(client.signOut).toHaveBeenLastCalledWith({ fetchOptions: { headers: { "x-last-workspace": "ws_b" } } });
  await signOut();
  expect(client.signOut).toHaveBeenLastCalledWith(undefined);
  client.signOut.mockReset();
});

test("signOut tells the other tabs once the session has ended, and not when it hasn't", async () => {
  const heard = vi.fn();
  const channel = new BroadcastChannel("dispand-sign-out");
  channel.onmessage = heard;
  client.signOut.mockResolvedValueOnce({ data: {}, error: null });
  await signOut();
  await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce());
  client.signOut.mockResolvedValueOnce({ data: null, error: { status: 500 } });
  await expect(signOut()).rejects.toBeInstanceOf(AuthCallError);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(heard).toHaveBeenCalledOnce();
  channel.close();
});

test("the Better Auth client is only used inside auth-call.ts", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
  const offenders = files(join(import.meta.dirname, ".."))
    .filter((file) => !/auth-call(\.test)?\.ts$/.test(file))
    .filter((file) => /authClient|better-auth\/(react|client)/.test(readFileSync(file, "utf8")));
  expect(offenders).toEqual([]);
});

test("successful sign-in broadcasts the session change", async () => {
  const heard = vi.fn();
  const channel = new BroadcastChannel("dispand-sign-out");
  channel.onmessage = (event) => heard(event.data);
  try {
    client.signIn.email.mockResolvedValueOnce({ data: {}, error: null });
    await signIn("ada@example.com", "test");
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith("signed-in"));
  } finally {
    channel.close();
  }
});

test("leaving for a provider tells no other tab, and is noted for the page it comes back to", async () => {
  const heard = vi.fn();
  const channel = new BroadcastChannel("dispand-sign-out");
  channel.onmessage = heard;
  const setItem = vi.fn();
  vi.stubGlobal("sessionStorage", { setItem });
  try {
    client.signIn.social.mockResolvedValueOnce({ data: { url: "https://id.example.com", redirect: true }, error: null });
    await signInWithProvider("oidc", "/", "/login?provider=oidc");
    expect(setItem).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    channel.close();
  }
});

test("a provider sign-in that couldn't start leaves no note", async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  try {
    client.signIn.social.mockResolvedValueOnce({ data: null, error: { status: 404 } });
    await expect(signInWithProvider("oidc", "/", "/login?provider=oidc")).rejects.toBeInstanceOf(AuthCallError);
    expect(kept.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a password that still needs a code tells no other tab: the code's own sign-in does", async () => {
  const heard = vi.fn();
  const channel = new BroadcastChannel("dispand-sign-out");
  channel.onmessage = (event) => heard(event.data);
  try {
    client.signIn.email.mockResolvedValueOnce({ data: { twoFactorRedirect: true, twoFactorMethods: ["totp"] }, error: null });
    expect(await signIn("ada@example.com", "test")).toEqual({ needsCode: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard).not.toHaveBeenCalled();
    client.twoFactor.verifyTotp.mockResolvedValueOnce({ data: {}, error: null });
    await signInWithCode("123456");
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith("signed-in"));
  } finally {
    channel.close();
  }
});

test("six digits, spaces and hyphens dropped, are an authenticator code; anything else is a backup code as it was made; no device is asked to be trusted", async () => {
  client.twoFactor.verifyTotp.mockReset().mockResolvedValue({ data: {}, error: null });
  client.twoFactor.verifyBackupCode.mockReset().mockResolvedValue({ data: {}, error: null });
  await signInWithCode(" 123 456 ");
  await signInWithCode("123-456");
  expect(client.twoFactor.verifyTotp.mock.calls).toEqual([[{ code: "123456" }], [{ code: "123456" }]]);
  // Better Auth compares the whole code, its hyphen after the fifth character included.
  await signInWithCode(" aB3dE-fG7hI ");
  await signInWithCode("aB3dE fG7hI");
  await signInWithCode("aB3dEfG7hI");
  expect(client.twoFactor.verifyBackupCode.mock.calls).toEqual(Array(3).fill([{ code: "aB3dE-fG7hI" }]));
  await signInWithCode("12345");
  expect(client.twoFactor.verifyBackupCode).toHaveBeenCalledTimes(4);
  expect(client.twoFactor.verifyTotp).toHaveBeenCalledTimes(2);
  await confirmTwoFactor("654-321");
  expect(client.twoFactor.verifyTotp).toHaveBeenLastCalledWith({ code: "654321" });
});

test("twoFactorState says whether two-factor is on, and for which email; with no session it throws the 401, never Off", async () => {
  client.getSession.mockResolvedValueOnce({ data: { user: { email: "ada@example.com", twoFactorEnabled: true } }, error: null });
  expect(await twoFactorState()).toEqual({ on: true, email: "ada@example.com" });
  client.getSession.mockResolvedValueOnce({ data: { user: { email: "ada@example.com", twoFactorEnabled: null } }, error: null });
  expect(await twoFactorState()).toEqual({ on: false, email: "ada@example.com" });
  client.getSession.mockResolvedValueOnce({ data: null, error: null });
  await expect(twoFactorState()).rejects.toMatchObject({ status: 401 });
});

test("codeErrorMessage says what the two-factor plugin refused, by its code, and never blames the email", () => {
  const en = createI18n("en").getFixedT(null, "auth");
  const says = (status: number, code?: string) => codeErrorMessage(en, new AuthCallError(status, code));
  expect(says(401, "INVALID_CODE")).toBe("That code didn't work. Codes change every 30 seconds, so enter the latest one.");
  expect(says(401, "INVALID_BACKUP_CODE")).toBe("That code didn't work. Codes change every 30 seconds, so enter the latest one.");
  expect(says(429, "ACCOUNT_TEMPORARILY_LOCKED")).toBe("Too many attempts. Wait a few minutes, then try again.");
  expect(says(400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE")).toBe("Too many attempts. Wait a few minutes, then try again.");
  expect(says(401, "INVALID_TWO_FACTOR_COOKIE")).toBe("This sign-in took too long. Enter your password again.");
  expect(says(400, "INVALID_PASSWORD")).toBe("That password isn't right. Try again.");
  // The plugin's limit on requests has no code of its own.
  expect(says(429)).toBe("Too many attempts. Wait a moment and try again.");
  expect(says(400, "TOTP_NOT_ENABLED")).toBe("Something went wrong. Try again.");
  expect(says(0)).toBe("Could not reach the server. Try again.");
  // No session any more: Better Auth's own code, or none (`twoFactorState`).
  expect(says(401, "UNAUTHORIZED")).toBe("Your session ended. Sign in again, then try again.");
  expect(says(401)).toBe("Your session ended. Sign in again, then try again.");
});

test("changePassword ends the person's other sessions", async () => {
  client.changePassword.mockResolvedValueOnce({ data: { token: "t" }, error: null });
  await changePassword("old-password", "new-password");
  expect(client.changePassword).toHaveBeenCalledWith({ currentPassword: "old-password", newPassword: "new-password", revokeOtherSessions: true });
});

test("signOut turns off this browser's notifications while still signed in, Sign out and Switch account alike", async () => {
  const order: string[] = [];
  push.unsubscribeDevice.mockImplementationOnce(async () => void order.push("device"));
  client.signOut.mockImplementationOnce(async () => (order.push("session"), { data: {}, error: null }));
  await signOut();
  expect(order).toEqual(["device", "session"]);
});
