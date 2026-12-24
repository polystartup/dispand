import { call, ORPCError } from "@orpc/server";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { expect, test, vi } from "vitest";
import { createAuth } from "./auth.ts";
import { eq } from "drizzle-orm";
import { audit, marketplaces, organizationMembers, organizations, workspaces, user } from "./db/schema.ts";
import { BUILT_IN_MARKETPLACES } from "./plugins/marketplace.ts";
import { router } from "./rpc/router.ts";
import { emptyContext, testDb } from "./runners/test-support.ts";

const CODE = "test-setup-code-0123456789";
const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery", setupCode: CODE };

test("setup creates the owner when none exists", async () => {
  const context = await emptyContext();
  const out = await call(router.auth.setup, { ...owner, organizationName: " Northwind ", workspaceName: " Design " }, { context });
  expect(out.ownerId).toBeTruthy();
  expect(await context.db.select().from(organizations)).toMatchObject([{ name: "Northwind" }]);
  expect(await context.db.select().from(workspaces)).toMatchObject([{ name: "Design" }]);
  expect(await context.db.select({ url: marketplaces.url }).from(marketplaces)).toHaveLength(BUILT_IN_MARKETPLACES.length);
  const memberships = await context.db
    .select({ userId: organizationMembers.userId, role: organizationMembers.role, workspaceId: workspaces.id })
    .from(organizationMembers)
    .innerJoin(workspaces, eq(workspaces.organizationId, organizationMembers.organizationId));
  expect(memberships).toEqual([{ userId: out.ownerId, role: "owner", workspaceId: expect.any(String) }]);
  const res = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password } });
  expect(res.user.id).toBe(out.ownerId);
});

test("setup is refused once an owner exists", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  await expect(call(router.auth.setup, { ...owner, email: "b@example.com" }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

test("concurrent setup calls create exactly one owner", async () => {
  const context = await emptyContext();
  const results = await Promise.allSettled([
    call(router.auth.setup, owner, { context }),
    call(router.auth.setup, { ...owner, email: "b@example.com" }, { context }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const failed = results.find((r) => r.status === "rejected");
  expect(failed).toMatchObject({ reason: { code: "FORBIDDEN" } });
  expect((await context.db.select().from(user)).length).toBe(1);
});

test("sign-up through Better Auth stays disabled", async () => {
  const context = await emptyContext();
  await expect(context.auth.api.signUpEmail({ body: { email: "x@example.com", password: "whatever-long", name: "X" } })).rejects.toBeInstanceOf(Error);
});

test("signed-in procedures reject without session", async () => {
  const context = await emptyContext();
  const err = await call(router.auth.me, undefined, { context }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ORPCError);
  expect(err).toMatchObject({ code: "UNAUTHORIZED" });
});

test("signed-in procedures accept the owner's session", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const res = await context.auth.api.signInEmail({
    body: { email: owner.email, password: owner.password },
    returnHeaders: true,
  });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const out = await call(router.auth.me, undefined, {
    context: { ...context, headers: new Headers({ cookie }) },
  });
  expect(out.ownerId).toBe(res.response.user.id);
});

test("a refused setup does not hash the password", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const ctx = await context.auth.$context;
  const hash = vi.spyOn(ctx.password, "hash");
  await expect(call(router.auth.setup, { ...owner, email: "b@example.com" }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(hash).not.toHaveBeenCalled();
});

test("setup rejects passwords Better Auth would refuse at sign-in", async () => {
  const context = await emptyContext();
  await expect(call(router.auth.setup, { ...owner, password: "x".repeat(129) }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.auth.setup, { ...owner, password: "x".repeat(128) }, { context })).resolves.toBeTruthy();
});

test("signed-in procedures forward the session cookie Better Auth refreshes", async () => {
  const context = await emptyContext();
  const refreshed = new Headers({ "set-cookie": "better-auth.session_token=fresh; Path=/" });
  const auth = {
    api: { getSession: async () => ({ headers: refreshed, response: { user: { id: "user_1" } } }) },
  } as unknown as typeof context.auth;
  const out = await call(router.auth.me, undefined, { context: { ...context, auth } });
  expect(out.ownerId).toBe("user_1");
  expect(context.resHeaders.getSetCookie()).toEqual(["better-auth.session_token=fresh; Path=/"]);
});

test("production config throttles wrong sign-ins per client IP", async () => {
  const db = await testDb();
  const auth = createAuth(db, {
    baseURL: "https://app.example",
    secret: "test-secret-test-secret-test-secret",
    rateLimit: true,
  });
  // The reverse proxy in front of the app sets X-Real-IP; X-Forwarded-For (which a client can prefill) is ignored.
  const attempt = (ip: string, forwardedFor = `198.51.100.${Math.floor(Math.random() * 250)}`) =>
    auth.handler(
      new Request("https://app.example/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example", "x-real-ip": ip, "x-forwarded-for": forwardedFor },
        body: JSON.stringify({ email: "ada@example.com", password: "wrong password" }),
      }),
    );
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await attempt("203.0.113.7")).status);
  expect(statuses.slice(0, 3)).not.toContain(429);
  expect(statuses[3]).toBe(429);
  expect((await attempt("203.0.113.8")).status).not.toBe(429); // other clients are not throttled
});

test("a given throttle storage counts every throttled attempt, through Better Auth's consume(key, rule)", async () => {
  const db = await testDb();
  const consumed: { key: string; rule: { window: number; max: number } }[] = [];
  // Its own count, as a storage other processes share would keep it: the third attempt is refused, for 7 s.
  const storage = {
    consume: async (key: string, rule: { window: number; max: number }) => {
      consumed.push({ key, rule });
      return consumed.length < 3 ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: 7 };
    },
  } satisfies BetterAuthRateLimitStorage;
  const auth = createAuth(db, { baseURL: "https://app.example", secret: "test-secret-test-secret-test-secret", rateLimit: true, rateLimitStorage: storage });
  const attempt = () =>
    auth.handler(
      new Request("https://app.example/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example", "x-real-ip": "192.0.2.21" },
        body: JSON.stringify({ email: "ada@example.com", password: "wrong password" }),
      }),
    );
  const answers = [await attempt(), await attempt(), await attempt()];
  expect(answers.slice(0, 2).map((r) => r.status)).not.toContain(429);
  expect(answers[2]!.status).toBe(429);
  expect(answers[2]!.headers.get("X-Retry-After")).toBe("7");
  // One call per attempt, keyed by the client's address and the path, with the sign-in rule.
  expect(consumed).toEqual(Array(3).fill({ key: "192.0.2.21|/sign-in/email", rule: { window: 10, max: 3 } }));
});

test("with setup turned off, auth.setup is refused on an empty database and auth.status says setup isn't available and accounts aren't made here", async () => {
  const context = { ...(await emptyContext()), setup: false };
  const ctx = await context.auth.$context;
  const hash = vi.spyOn(ctx.password, "hash");
  await expect(call(router.auth.setup, owner, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(hash).not.toHaveBeenCalled();
  expect(await context.db.select().from(user)).toHaveLength(0);
  expect(await call(router.auth.status, undefined, { context })).toEqual({ needsSetup: false, enrollsAccounts: false, providers: [] });
});

test("by default, auth.status says this server makes accounts", async () => {
  expect(await call(router.auth.status, undefined, { context: await emptyContext() })).toEqual({ needsSetup: true, enrollsAccounts: true, providers: [] });
});

test("a wrong setup code is refused before anything happens: no user, no hash", async () => {
  const context = await emptyContext();
  const ctx = await context.auth.$context;
  const hash = vi.spyOn(ctx.password, "hash");
  await expect(call(router.auth.setup, { ...owner, setupCode: "wrong-code-wrong-code" }, { context })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(hash).not.toHaveBeenCalled();
  expect(await context.db.select().from(user)).toHaveLength(0);
  // the right code still works afterwards
  await expect(call(router.auth.setup, owner, { context })).resolves.toBeTruthy();
});

const wrongCode = { ...owner, setupCode: "wrong-code-wrong-code" };

test("four wrong setup codes from one address still let the right code in from it", async () => {
  const context = await emptyContext();
  const from = { ...context, headers: new Headers({ "x-real-ip": "203.0.113.7" }) };
  for (let i = 0; i < 4; i++) await expect(call(router.auth.setup, wrongCode, { context: from })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.auth.setup, owner, { context: from })).resolves.toBeTruthy();
});

test("after five wrong setup codes from one address, even the right code is refused from it until the window ends; other addresses aren't", async () => {
  const context = await emptyContext();
  let now = new Date("2026-11-27T10:00:00Z");
  const from = (ip: string) => ({ ...context, now: () => now, headers: new Headers({ "x-real-ip": ip }) });
  for (let i = 0; i < 5; i++) await expect(call(router.auth.setup, wrongCode, { context: from("203.0.113.7") })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const ctx = await context.auth.$context;
  const hash = vi.spyOn(ctx.password, "hash");
  await expect(call(router.auth.setup, owner, { context: from("203.0.113.7") })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(hash).not.toHaveBeenCalled();
  expect(await context.db.select().from(user)).toHaveLength(0);
  // Fourteen minutes on, still refused; fifteen after the first wrong code, the address is let in again.
  now = new Date("2026-11-27T10:14:00Z");
  await expect(call(router.auth.setup, owner, { context: from("203.0.113.7") })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(call(router.auth.setup, owner, { context: from("203.0.113.8") })).resolves.toBeTruthy();
});

test("twenty wrong setup codes in all refuse the right code from any address, a new one included", async () => {
  const context = await emptyContext();
  let now = new Date("2026-11-27T10:00:00Z");
  const from = (ip: string) => ({ ...context, now: () => now, headers: new Headers({ "x-real-ip": ip }) });
  for (let i = 0; i < 20; i++)
    await expect(call(router.auth.setup, wrongCode, { context: from(`198.51.100.${i}`) })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.auth.setup, owner, { context: from("192.0.2.1") })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(await context.db.select().from(user)).toHaveLength(0);
  now = new Date("2026-11-27T10:15:00Z");
  await expect(call(router.auth.setup, owner, { context: from("192.0.2.1") })).resolves.toBeTruthy();
});

test("the owner saves a page language, English or French, or none to follow the browser", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
  const headers = new Headers({
    cookie: signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });
  const saved = async () => (await context.auth.api.getSession({ headers }))?.user.language;
  expect(await saved()).toBeNull();
  await context.auth.api.updateUser({ headers, body: { language: "fr" } });
  expect(await saved()).toBe("fr");
  await expect(context.auth.api.updateUser({ headers, body: { language: "de" as never } })).rejects.toBeInstanceOf(Error);
  expect(await saved()).toBe("fr");
  await context.auth.api.updateUser({ headers, body: { language: null } });
  expect(await saved()).toBeNull();
});

test("the workspace a person last worked in is saved with their account, read at their next sign-in, and gives no access", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const signIn = async () => {
    const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
    return new Headers({
      cookie: signed.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });
  };
  const headers = await signIn();
  const own = await call(router.workspace.mine, undefined, { context: { ...context, headers } });
  const saved = await context.auth.api.updateUser({ headers, body: { lastWorkspaceId: "ws_of_someone_else" }, returnHeaders: true });
  // A save answered late, after another sign-in, must not bring this session's cookie back.
  expect(saved.response.status).toBe(true);
  expect(saved.headers?.getSetCookie() ?? []).toEqual([]);
  for (const lastWorkspaceId of ["w".repeat(101), "ws\0"])
    await expect(context.auth.api.updateUser({ headers, body: { lastWorkspaceId } })).rejects.toMatchObject({ statusCode: 400 });
  const later = await signIn();
  expect((await context.auth.api.getSession({ headers: later }))?.user.lastWorkspaceId).toBe("ws_of_someone_else");
  expect(await call(router.workspace.mine, undefined, { context: { ...context, headers: later } })).toEqual(own);
});

test("signing out saves the workspace the person leaves from, after whatever another session saved", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const signIn = async () => {
    const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
    return signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  };
  const leaving = await signIn();
  const other = new Headers({ cookie: await signIn() });
  await context.auth.api.updateUser({ headers: other, body: { lastWorkspaceId: "ws_other" } });
  // A header that can't be stored is ignored: the session still ends.
  await context.auth.api.signOut({ headers: new Headers({ cookie: leaving, "x-last-workspace": "w".repeat(101) }) });
  expect(await context.auth.api.getSession({ headers: new Headers({ cookie: leaving }) })).toBeNull();
  expect((await context.auth.api.getSession({ headers: other }))?.user.lastWorkspaceId).toBe("ws_other");
  const again = await signIn();
  await context.auth.api.signOut({ headers: new Headers({ cookie: again, "x-last-workspace": "ws_left" }) });
  expect(await context.auth.api.getSession({ headers: new Headers({ cookie: again }) })).toBeNull();
  expect((await context.auth.api.getSession({ headers: other }))?.user.lastWorkspaceId).toBe("ws_left");
});

test("a session is looked up in one statement, with its person (Better Auth joins)", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
  const headers = new Headers({
    cookie: signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });
  // The logger every statement of this database goes through, on PGlite and on a PostgreSQL pool alike.
  const { logger } = (context.db as unknown as { _: { session: { logger: { logQuery: (query: string, params: unknown[]) => void } } } })._.session;
  const logged = vi.spyOn(logger, "logQuery");
  for (const disableRefresh of [false, true]) {
    logged.mockClear();
    const found = await context.auth.api.getSession({ headers, query: { disableRefresh } });
    expect(found?.user.email).toBe(owner.email);
    expect(logged.mock.calls.map(([query]) => query)).toEqual([expect.stringMatching(/from "session".*"user"/s)]);
  }
});

const signInCookie = async (context: Awaited<ReturnType<typeof emptyContext>>, password: string) => {
  const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password }, returnHeaders: true });
  return new Headers({
    cookie: signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });
};

test("the setup code resets a password: the new one signs in, the old one doesn't, the sessions end, and each workspace gets an Audit row", async () => {
  const context = await emptyContext();
  const { ownerId } = await call(router.auth.setup, owner, { context });
  const before = await signInCookie(context, owner.password);
  expect(await call(router.auth.resetPassword, { email: "ADA@example.com", setupCode: CODE, password: "a brand new one" }, { context })).toEqual({
    done: true,
  });
  expect(await context.auth.api.getSession({ headers: before })).toBeNull();
  await expect(signInCookie(context, owner.password)).rejects.toBeInstanceOf(Error);
  expect(await context.auth.api.getSession({ headers: await signInCookie(context, "a brand new one") })).toBeTruthy();
  const rows = await context.db.select().from(audit).where(eq(audit.action, "profile.passwordReset"));
  expect(rows.map((r) => ({ ownerId: r.ownerId, resourceId: r.resourceId, details: r.details }))).toEqual([{ ownerId, resourceId: ownerId, details: {} }]);
});

test("a reset gives the same answer whether or not an account uses the address, and hashes either way", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const hash = vi.spyOn((await context.auth.$context).password, "hash");
  expect(await call(router.auth.resetPassword, { email: "nobody@example.com", setupCode: CODE, password: "a brand new one" }, { context })).toEqual({
    done: true,
  });
  expect(hash).toHaveBeenCalledOnce();
  expect(await context.db.select().from(audit).where(eq(audit.action, "profile.passwordReset"))).toHaveLength(0);
  expect(await context.auth.api.getSession({ headers: await signInCookie(context, owner.password) })).toBeTruthy();
});

test("a wrong setup code resets nothing and counts with setup's wrong codes; with setup turned off, a reset is refused", async () => {
  const context = await emptyContext();
  await call(router.auth.setup, owner, { context });
  const from = { ...context, headers: new Headers({ "x-real-ip": "203.0.113.9" }) };
  const reset = { email: owner.email, password: "a brand new one" };
  for (let i = 0; i < 3; i++)
    await expect(call(router.auth.resetPassword, { ...reset, setupCode: "wrong-code" }, { context: from })).rejects.toMatchObject({ code: "FORBIDDEN" });
  for (let i = 0; i < 2; i++) await expect(call(router.auth.setup, wrongCode, { context: from })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.auth.resetPassword, { ...reset, setupCode: CODE }, { context: from })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(call(router.auth.resetPassword, { ...reset, setupCode: CODE }, { context: { ...context, setup: false } })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await context.auth.api.getSession({ headers: await signInCookie(context, owner.password) })).toBeTruthy();
});

test("a person's name has 1 to 200 characters wherever it is written, and the owner's address the length of any other", async () => {
  const context = await emptyContext();
  const setup = (over: object) => call(router.auth.setup, { ...owner, ...over }, { context });
  for (const over of [{ name: "x".repeat(201) }, { name: " " }, { name: "a\0" }, { email: `ada@${"example.".repeat(35)}com` }])
    await expect(setup(over)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await setup({ name: ` ${"x".repeat(200)} ` });
  const signed = await context.auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, returnHeaders: true });
  const headers = new Headers({
    cookie: signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });
  const rename = (name: string) => context.auth.api.updateUser({ headers, body: { name } });
  const names = async () => (await context.db.select({ name: user.name }).from(user)).map((u) => u.name);
  for (const name of ["", "  ", "x".repeat(201)]) await expect(rename(name)).rejects.toMatchObject({ statusCode: 400 });
  expect(await names()).toEqual(["x".repeat(200)]);
  await rename(" Ada Example ");
  expect(await names()).toEqual(["Ada Example"]);
});
