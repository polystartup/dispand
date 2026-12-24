import { and, eq, like } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { createAuth } from "../auth.ts";
import { audit, organizations, organizationMembers, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { cookiesOf, enrollTwoFactor, ownerContext, personContext, refusing, secondWorkspace, totpCode } from "../runners/test-support.ts";

const PASSWORD = "correct horse battery";
type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** The rows of the person's own account but two-factor's, oldest first, whole but for their id, time and trace. */
const rowsOf = async ({ db }: Pick<Owner, "db">, userId: string) =>
  (
    await db
      .select()
      .from(audit)
      .where(and(eq(audit.ownerId, userId), like(audit.action, "profile.%")))
      .orderBy(audit.at, audit.id)
  )
    .filter((r) => !r.action.startsWith("profile.twoFactor"))
    .map(({ id: _id, at: _at, traceId: _traceId, ...row }) => row);
const rowOf = (action: string, userId: string, workspaceId: string) => ({
  action,
  workspaceId,
  ownerId: userId,
  actor: { type: "user", userId },
  actorAgentId: null,
  jobId: null,
  resourceType: "user",
  resourceId: userId,
  result: "ok",
  details: {},
});
const signIn = (context: Pick<Owner, "auth">, password = PASSWORD, email = "ada@example.com") =>
  context.auth.api.signInEmail({
    body: { email, password },
    headers: new Headers({ "user-agent": "Secret Browser 1.0", "x-real-ip": "203.0.113.77" }),
    returnHeaders: true,
  });
const cookie = (headers: Headers) => new Headers({ cookie: cookiesOf(headers) });

test("signing in, changing the password and signing out each write one row in every workspace the person can open, with ids only", async () => {
  const owner = await ownerContext();
  const { b } = await secondWorkspace(owner);
  await owner.db.insert(organizations).values({ id: "org_refused", name: "Refused" });
  await owner.db.insert(workspaces).values({ id: "ws_refused", organizationId: "org_refused" });
  await owner.db.insert(organizationMembers).values({ organizationId: "org_refused", userId: owner.ownerId, role: "owner" });
  refusing(owner.db, "org_refused", { key: "workspace.notFound", link: "/" });
  const both = (action: string) => [owner.workspaceId, b.workspaceId].map((id) => rowOf(action, owner.ownerId, id));
  const sorted = async () => (await rowsOf(owner, owner.ownerId)).sort((x, y) => x.workspaceId.localeCompare(y.workspaceId));
  const expected = (...actions: string[]) => actions.flatMap(both).sort((x, y) => x.workspaceId.localeCompare(y.workspaceId));

  const headers = cookie((await signIn(owner)).headers);
  expect(await sorted()).toEqual(expected("profile.signedIn"));
  await owner.auth.api.changePassword({ headers, body: { currentPassword: PASSWORD, newPassword: "a brand new one" } });
  expect(await sorted()).toEqual(expected("profile.signedIn", "profile.passwordChanged"));
  await owner.auth.api.signOut({ headers });
  expect(await sorted()).toEqual(expected("profile.signedIn", "profile.passwordChanged", "profile.signedOut"));
  // The session keeps the browser and the address; no row does.
  const kept = JSON.stringify(await owner.db.select().from(audit));
  for (const hidden of ["Secret Browser", "203.0.113.77", "ada@example.com"]) expect(kept).not.toContain(hidden);
});

test("a member's sign-in is recorded in their workspaces alone", async () => {
  const owner = await ownerContext();
  await secondWorkspace(owner);
  await personContext(owner, "pat", "member");
  await signIn(owner, "pat's password", "pat@example.com");
  expect(await rowsOf(owner, "pat")).toEqual([rowOf("profile.signedIn", "pat", owner.workspaceId)]);
  await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  await signIn(owner, "pat's password", "pat@example.com");
  expect(await rowsOf(owner, "pat")).toHaveLength(1);
});

test("a sign-in that makes no session writes no row: a wrong password, an archived person", async () => {
  const owner = await ownerContext();
  await expect(signIn(owner, "wrong password")).rejects.toMatchObject({ statusCode: 401 });
  await owner.db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, owner.ownerId));
  await expect(signIn(owner)).rejects.toBeDefined();
  expect(await rowsOf(owner, owner.ownerId)).toEqual([]);
});

test("with two-factor on, the password step writes nothing; the code or backup code that makes the session writes the sign-in", async () => {
  const owner = await ownerContext();
  const signedIn = rowOf("profile.signedIn", owner.ownerId, owner.workspaceId);
  const { totpURI, backupCodes, headers } = await enrollTwoFactor(owner, PASSWORD);
  // Turning it on replaced the session: no sign-in.
  expect(await rowsOf(owner, owner.ownerId)).toEqual([]);

  const pending = cookie((await signIn(owner)).headers);
  await expect(owner.auth.api.verifyTOTP({ headers: pending, body: { code: "not a code" } })).rejects.toMatchObject({ statusCode: 401 });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([]);
  await owner.auth.api.verifyTOTP({ headers: pending, body: { code: totpCode(totpURI) } });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([signedIn]);
  const again = cookie((await signIn(owner)).headers);
  await owner.auth.api.verifyBackupCode({ headers: again, body: { code: backupCodes[0]! } });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([signedIn, signedIn]);

  // A right code that makes no session: one given while signed in, and one asked to make none.
  await owner.auth.api.verifyTOTP({ headers, body: { code: totpCode(totpURI) } });
  const none = cookie((await signIn(owner)).headers);
  await owner.auth.api.verifyBackupCode({ headers: none, body: { code: backupCodes[1]!, disableSession: true } });
  // Turning it off replaces the session too.
  await owner.auth.api.disableTwoFactor({ headers, body: { password: PASSWORD } });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([signedIn, signedIn]);
});

test("a password change that signs out the other devices writes the change, never a sign-in; a refused one writes nothing", async () => {
  const owner = await ownerContext();
  const change = (currentPassword: string) =>
    owner.auth.api.changePassword({ headers: owner.headers, body: { currentPassword, newPassword: "a brand new one", revokeOtherSessions: true } });
  await expect(change("wrong password")).rejects.toMatchObject({ statusCode: 400 });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([]);
  // A session was made for it.
  expect(await change(PASSWORD)).toMatchObject({ token: expect.any(String) });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([rowOf("profile.passwordChanged", owner.ownerId, owner.workspaceId)]);
});

test("a session the server makes by itself writes no sign-in", async () => {
  const owner = await ownerContext();
  const { internalAdapter } = await owner.auth.$context;
  expect(await internalAdapter.createSession(owner.ownerId)).toBeTruthy();
  expect(await rowsOf(owner, owner.ownerId)).toEqual([]);
});

test("a sign-out with no session, or an ended one, writes no row", async () => {
  const owner = await ownerContext();
  await owner.auth.api.signOut({ headers: new Headers() });
  await owner.auth.api.signOut({ headers: owner.headers });
  await owner.auth.api.signOut({ headers: owner.headers });
  expect(await rowsOf(owner, owner.ownerId)).toEqual([rowOf("profile.signedOut", owner.ownerId, owner.workspaceId)]);
});

test("rows that can't be written stop neither the sign-in, the password change nor the sign-out", async () => {
  const owner = await ownerContext();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const told: string[] = [];
  const auth = createAuth(owner.db, {
    baseURL: "https://dispand.test",
    secret: "test-secret-test-secret-test-secret",
    rateLimit: false,
    testPasswords: { hash: async (password) => `plain:${password}`, verify: async ({ hash, password }) => Object.is(hash, `plain:${password}`) },
    audit: async (_userId, action) => {
      told.push(action);
      throw new Error("audit not reachable");
    },
  });
  await (await auth.$context).internalAdapter.updatePassword(owner.ownerId, `plain:${PASSWORD}`);
  const signedIn = await signIn({ auth });
  expect(signedIn.response).toMatchObject({ token: expect.any(String) });
  const headers = cookie(signedIn.headers);
  await auth.api.changePassword({ headers, body: { currentPassword: PASSWORD, newPassword: "a brand new one" } });
  headers.set("x-last-workspace", "ws_left");
  await auth.api.signOut({ headers });
  expect(await auth.api.getSession({ headers })).toBeNull();
  expect((await owner.db.select({ last: user.lastWorkspaceId }).from(user))[0]).toEqual({ last: "ws_left" });
  expect(told).toEqual(["profile.signedIn", "profile.passwordChanged", "profile.signedOut"]);
});
