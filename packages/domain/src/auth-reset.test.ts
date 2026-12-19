import { call } from "@orpc/server";
import { expect, test, vi } from "vitest";
import { createAuth } from "./auth.ts";
import { router } from "./rpc/router.ts";
import { emptyContext } from "./runners/test-support.ts";

const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery", setupCode: "test-setup-code-0123456789" };
const options = { baseURL: "https://dispand.test", secret: "test-secret-test-secret-test-secret", rateLimit: false };
const cookieOf = (headers: Headers) =>
  new Headers({
    cookie: headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });

test("without sendResetPassword (self-hosted), a reset e-mail is refused", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  await expect(context.auth.api.requestPasswordReset({ body: { email: owner.email } })).rejects.toMatchObject({ body: { code: "RESET_PASSWORD_DISABLED" } });
});

test("with sendResetPassword, the link goes to the person, and resetting with it ends their sessions", async () => {
  const send = vi.fn<(data: { user: { email: string }; url: string; token: string }) => Promise<void>>(async () => {});
  const empty = await emptyContext();
  const done = vi.fn<(data: { user: { email: string } }) => Promise<void>>(async () => {});
  const auth = createAuth(empty.db, { ...options, sendResetPassword: send, onPasswordReset: done });
  await call(router.auth.setup, owner, { context: { ...empty, auth } });
  const signed = await auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
  const before = cookieOf(signed.headers);

  await auth.api.requestPasswordReset({ body: { email: owner.email, redirectTo: "/reset" } });
  expect(send).toHaveBeenCalledOnce();
  const [{ user, url, token }] = send.mock.calls[0]!;
  expect(user.email).toBe(owner.email);
  expect(url).toContain(`https://dispand.test/api/auth/reset-password/${token}`);

  await auth.api.resetPassword({ body: { token, newPassword: "a brand new one" } });
  expect(done.mock.calls[0]![0].user.email).toBe(owner.email);
  expect(await auth.api.getSession({ headers: before })).toBeNull();
  await expect(auth.api.signInEmail({ body: { email: owner.email, password: owner.password } })).rejects.toBeInstanceOf(Error);
  expect(await auth.api.signInEmail({ body: { email: owner.email, password: "a brand new one" } })).toMatchObject({ token: expect.any(String) });
});
