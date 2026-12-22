import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createI18n } from "./i18n.ts";

const client = vi.hoisted(() => ({ signOut: vi.fn(), signIn: { email: vi.fn() }, changePassword: vi.fn() }));
vi.mock("better-auth/react", () => ({ createAuthClient: () => client }));
const dropAllEdits = vi.hoisted(() => vi.fn());
vi.mock("./draft-edits.ts", () => ({ dropAllEdits }));
const { AuthCallError, authCall, authErrorMessage, changePassword, signIn, signOut } = await import("./auth-call.ts");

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

test("signOut forgets the unsaved mail edits this browser kept, once the session has ended", async () => {
  dropAllEdits.mockClear();
  client.signOut.mockResolvedValueOnce({ data: {}, error: null });
  await signOut();
  expect(dropAllEdits).toHaveBeenCalledOnce();
  client.signOut.mockResolvedValueOnce({ data: null, error: { status: 500 } });
  await expect(signOut()).rejects.toBeInstanceOf(AuthCallError);
  expect(dropAllEdits).toHaveBeenCalledOnce();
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

test("changePassword ends the person's other sessions", async () => {
  client.changePassword.mockResolvedValueOnce({ data: { token: "t" }, error: null });
  await changePassword("old-password", "new-password");
  expect(client.changePassword).toHaveBeenCalledWith({ currentPassword: "old-password", newPassword: "new-password", revokeOtherSessions: true });
});
