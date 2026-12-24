import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, session, twoFactor, user, verification } from "./db/schema.ts";
import { router } from "./rpc/router.ts";
import { cookiesOf, enrollTwoFactor, failingAudit, ownerContext, personContext, totpCode } from "./runners/test-support.ts";
import { captureTelemetry } from "./telemetry/testing.ts";
import { ORGANIZATION_HEADER } from "./workspace/authorize.ts";

const PASSWORD = "correct horse battery";
const EMAIL = "ada@example.com";
type Owner = Awaited<ReturnType<typeof ownerContext>>;

const passwordStep = (context: Pick<Owner, "auth">, password = PASSWORD, cookie?: string) =>
  context.auth.api.signInEmail({ body: { email: EMAIL, password }, returnHeaders: true, ...(cookie && { headers: new Headers({ cookie }) }) });
const flagOf = async ({ db }: Pick<Owner, "db">, id: string) => (await db.select({ on: user.twoFactorEnabled }).from(user).where(eq(user.id, id)))[0]!.on;
const auditOf = async ({ db }: Pick<Owner, "db">) =>
  (await db.select().from(audit).orderBy(audit.id))
    .filter((r) => r.action.startsWith("profile.twoFactor"))
    .map((r) => ({ action: r.action, workspaceId: r.workspaceId, actor: r.actor, resourceId: r.resourceId, details: r.details }));

test("two-factor is on only once a code is confirmed, with the person's password asked first", async () => {
  const owner = await ownerContext();
  await expect(owner.auth.api.enableTwoFactor({ headers: owner.headers, body: { password: "wrong password" } })).rejects.toMatchObject({ statusCode: 400 });
  const made = await owner.auth.api.enableTwoFactor({ headers: owner.headers, body: { password: PASSWORD } });
  if (made.method !== "totp") throw new Error("no secret");
  expect(new URL(made.totpURI).searchParams.get("issuer")).toBe("Dispand");
  expect(made.backupCodes).toHaveLength(10);
  expect(await flagOf(owner, owner.ownerId)).toBe(false);
  // Not confirmed: the password alone still signs in, and nothing is recorded.
  expect((await passwordStep(owner)).response).toMatchObject({ token: expect.any(String) });
  await expect(owner.auth.api.verifyTOTP({ headers: owner.headers, body: { code: "not a code" } })).rejects.toMatchObject({ statusCode: 401 });
  expect(await auditOf(owner)).toEqual([]);

  await owner.auth.api.verifyTOTP({ headers: owner.headers, body: { code: totpCode(made.totpURI) } });
  expect(await flagOf(owner, owner.ownerId)).toBe(true);
});

test("with two-factor on, a correct password makes no session: a code or an unused backup code does", async () => {
  const owner = await ownerContext();
  const { totpURI, backupCodes } = await enrollTwoFactor(owner, PASSWORD);
  const sessions = () => owner.db.$count(session, eq(session.userId, owner.ownerId));
  const before = await sessions();

  const first = await passwordStep(owner);
  expect(first.response).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
  // The session cookie is only ever expired there.
  for (const cookie of first.headers.getSetCookie().filter((c) => c.includes("session"))) expect(cookie).toMatch(/Max-Age=0/i);
  expect(await sessions()).toBe(before);
  const pending = new Headers({ cookie: cookiesOf(first.headers) });
  expect(await owner.auth.api.getSession({ headers: pending })).toBeNull();
  await expect(call(router.auth.me, undefined, { context: { ...owner, headers: pending } })).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  await expect(owner.auth.api.verifyTOTP({ headers: pending, body: { code: "not a code" } })).rejects.toMatchObject({ statusCode: 401 });
  const signed = await owner.auth.api.verifyTOTP({ headers: pending, body: { code: totpCode(totpURI) }, returnHeaders: true });
  expect((await owner.auth.api.getSession({ headers: new Headers({ cookie: cookiesOf(signed.headers) }) }))?.user.id).toBe(owner.ownerId);

  const withBackup = async () =>
    owner.auth.api.verifyBackupCode({ headers: new Headers({ cookie: cookiesOf((await passwordStep(owner)).headers) }), body: { code: backupCodes[0]! } });
  expect(await withBackup()).toMatchObject({ token: expect.any(String) });
  await expect(withBackup()).rejects.toMatchObject({ statusCode: 401 });
});

test("no device is ever trusted: a request that asks for it gets no two-factor cookie that lasts, and the next sign-in asks for a code", async () => {
  const owner = await ownerContext();
  const { totpURI, backupCodes } = await enrollTwoFactor(owner, PASSWORD);
  for (const verify of ["verifyTOTP", "verifyBackupCode"] as const) {
    const code = verify === "verifyTOTP" ? totpCode(totpURI) : backupCodes[0]!;
    const headers = new Headers({ cookie: cookiesOf((await passwordStep(owner)).headers) });
    const signed = await owner.auth.api[verify]({ headers, body: { code, trustDevice: true }, returnHeaders: true });
    const set = signed.headers.getSetCookie();
    expect(set.filter((c) => c.includes("trust"))).toEqual([]);
    for (const cookie of set.filter((c) => c.includes("two_factor"))) expect(cookie).toMatch(/Max-Age=0/i);
    expect((await owner.db.select().from(verification)).filter((v) => v.identifier.startsWith("trust-device"))).toEqual([]);
    expect((await passwordStep(owner, PASSWORD, cookiesOf(signed.headers))).response).toMatchObject({ twoFactorRedirect: true });
  }
});

test("turning two-factor on and off writes one Audit row in each workspace the person can open; signing in and turning off what is off write none", async () => {
  const owner = await ownerContext();
  const turned = (action: string) => ({
    action,
    workspaceId: owner.workspaceId,
    actor: { type: "user", userId: owner.ownerId },
    resourceId: owner.ownerId,
    details: { by: "self" },
  });
  const on = await enrollTwoFactor(owner, PASSWORD);
  expect(await auditOf(owner)).toEqual([turned("profile.twoFactorEnabled")]);
  // A code confirmed again, while signed in and at a sign-in, turns nothing on.
  await owner.auth.api.verifyTOTP({ headers: on.headers, body: { code: totpCode(on.totpURI) } });
  const pending = new Headers({ cookie: cookiesOf((await passwordStep(owner)).headers) });
  await owner.auth.api.verifyTOTP({ headers: pending, body: { code: totpCode(on.totpURI) } });
  await expect(owner.auth.api.disableTwoFactor({ headers: on.headers, body: { password: "wrong password" } })).rejects.toMatchObject({ statusCode: 400 });
  // Neither a profile save nor anything but the plugin's own endpoints changes it.
  await expect(owner.auth.api.updateUser({ headers: on.headers, body: { twoFactorEnabled: false } as never })).rejects.toMatchObject({ statusCode: 400 });
  expect(await auditOf(owner)).toHaveLength(1);

  const off = await owner.auth.api.disableTwoFactor({ headers: on.headers, body: { password: PASSWORD }, returnHeaders: true });
  expect(await owner.db.select().from(twoFactor)).toEqual([]);
  await owner.auth.api.disableTwoFactor({ headers: new Headers({ cookie: cookiesOf(off.headers) }), body: { password: PASSWORD } });
  expect(await auditOf(owner)).toEqual([turned("profile.twoFactorEnabled"), turned("profile.twoFactorDisabled")]);
  expect((await passwordStep(owner)).response).toMatchObject({ token: expect.any(String) });
});

test("the setup code's reset turns two-factor off with the old password: the new one signs in alone", async () => {
  const owner = await ownerContext();
  await enrollTwoFactor(owner, PASSWORD);
  await call(router.auth.resetPassword, { email: EMAIL, setupCode: owner.setupCode, password: "a brand new one" }, { context: owner });
  expect(await owner.db.select().from(twoFactor)).toEqual([]);
  expect(await flagOf(owner, owner.ownerId)).toBe(false);
  expect(await owner.db.$count(session, eq(session.userId, owner.ownerId))).toBe(0);
  expect((await passwordStep(owner, "a brand new one")).response).toMatchObject({ token: expect.any(String) });
});

test("a reset that fails leaves the password, the sessions and two-factor as they were", async () => {
  const owner = await ownerContext();
  const { headers } = await enrollTwoFactor(owner, PASSWORD);
  const failing = failingAudit(owner.db, "profile.passwordReset");
  onTestFinished(() => failing.mockRestore());
  await expect(
    call(router.auth.resetPassword, { email: EMAIL, setupCode: owner.setupCode, password: "a brand new one" }, { context: owner }),
  ).rejects.toBeDefined();
  expect(await flagOf(owner, owner.ownerId)).toBe(true);
  expect(await owner.db.select().from(twoFactor)).toHaveLength(1);
  expect(await owner.auth.api.getSession({ headers })).toBeTruthy();
  expect((await passwordStep(owner)).response).toMatchObject({ twoFactorRedirect: true });
});

test("the people list says, to a manager and the owner, who has two-factor on", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const scope = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  const list = async (context: typeof owner) =>
    (await call(router.workspace.people, scope, { context })).map(({ userId, twoFactor: on }) => [userId, on]).sort();
  const { headers } = await enrollTwoFactor(pat, "pat's password");
  const expected = [
    [owner.ownerId, false],
    ["pat", true],
  ].sort();
  expect(await list(owner)).toEqual(expected);
  expect(await list({ ...pat, headers })).toEqual(expected);
  const eve = await personContext(owner, "eve", "member");
  await expect(list(eve)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("the secret and the codes reach no log, telemetry or Audit row, and the backup codes leave the server only when made", async () => {
  const captured = await captureTelemetry();
  onTestFinished(captured.stop);
  const lines: unknown[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const spy = vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args));
    onTestFinished(() => spy.mockRestore());
  }
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const made = await enrollTwoFactor(pat, "pat's password");
  const again = await owner.auth.api.generateBackupCodes({ headers: made.headers, body: { password: "pat's password" } });
  const pending = async () =>
    new Headers({
      cookie: cookiesOf((await owner.auth.api.signInEmail({ body: { email: "pat@example.com", password: "pat's password" }, returnHeaders: true })).headers),
    });
  const code = totpCode(made.totpURI);
  await owner.auth.api.verifyTOTP({ headers: await pending(), body: { code } });
  // Codes made anew replace the first ones.
  await expect(owner.auth.api.verifyBackupCode({ headers: await pending(), body: { code: made.backupCodes[0]! } })).rejects.toMatchObject({ statusCode: 401 });
  const used = await owner.auth.api.verifyBackupCode({ headers: await pending(), body: { code: again.backupCodes[0]! } });
  const current = await owner.auth.api.getSession({ headers: made.headers });
  const scope = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  const people = await call(router.workspace.people, scope, { context: owner });
  const named = { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, owner.organizationId]]) };
  const switchedOff = await call(router.organization.disableTwoFactor, { userId: "pat" }, { context: named });

  const stored = await owner.db.select().from(audit);
  const said = JSON.stringify([lines, stored, used, current, people, switchedOff]) + (await captured.all());
  const secret = new URL(made.totpURI).searchParams.get("secret")!;
  for (const hidden of [secret, encodeURIComponent(made.totpURI), made.totpURI, ...made.backupCodes, ...again.backupCodes]) expect(said).not.toContain(hidden);
  // Over HTTP nothing reads the codes back.
  const view = await owner.auth.handler(
    new Request("https://dispand.test/api/auth/two-factor/view-backup-codes", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://dispand.test", cookie: made.headers.get("cookie")! },
      body: JSON.stringify({ userId: "pat" }),
    }),
  );
  expect(view.status).toBe(404);
});
