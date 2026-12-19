import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { createAuth } from "./auth.ts";
import { user } from "./db/schema.ts";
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

test("without resetEmail (self-hosted), a reset e-mail is refused", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  await expect(context.auth.api.requestPasswordReset({ body: { email: owner.email } })).rejects.toMatchObject({ body: { code: "RESET_PASSWORD_DISABLED" } });
});

test("with resetEmail, the link goes only to a verified address; resetting with it ends the sessions and tells the edition", async () => {
  const send = vi.fn<(data: { user: { email: string }; url: string; token: string }) => Promise<void>>(async () => {});
  const done = vi.fn<(data: { user: { email: string } }) => Promise<void>>(async () => {});
  const empty = await emptyContext();
  const auth = createAuth(empty.db, { ...options, resetEmail: { send, done } });
  await call(router.auth.setup, owner, { context: { ...empty, auth } });
  const before = cookieOf((await auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true })).headers);

  // Setup doesn't verify the owner's address: the request answers, and nothing is sent.
  await auth.api.requestPasswordReset({ body: { email: owner.email } });
  expect(send).not.toHaveBeenCalled();

  await empty.db.update(user).set({ emailVerified: true }).where(eq(user.email, owner.email));
  await auth.api.requestPasswordReset({ body: { email: owner.email, redirectTo: "/reset" } });
  expect(send).toHaveBeenCalledOnce();
  const [{ user: to, url, token }] = send.mock.calls[0]!;
  expect(to.email).toBe(owner.email);
  expect(url).toContain(`https://dispand.test/api/auth/reset-password/${token}`);

  await auth.api.resetPassword({ body: { token, newPassword: "a brand new one" } });
  expect(done.mock.calls[0]![0].user.email).toBe(owner.email);
  expect(await auth.api.getSession({ headers: before })).toBeNull();
  await expect(auth.api.signInEmail({ body: { email: owner.email, password: owner.password } })).rejects.toBeInstanceOf(Error);
  expect(await auth.api.signInEmail({ body: { email: owner.email, password: "a brand new one" } })).toMatchObject({ token: expect.any(String) });
});
