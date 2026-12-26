import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { type AuthOptions, createAuth } from "./auth.ts";
import { memoryRateLimits } from "./connector/limits.ts";
import { account, audit, organizationMembers, session, user, verification, workspaceInvitations, workspaceMembers } from "./db/schema.ts";
import { router } from "./rpc/router.ts";
import { cookiesOf, enrollTwoFactor, jobIdentity, ownerContext } from "./runners/test-support.ts";
import { captureTelemetry } from "./telemetry/testing.ts";
import { auditPerson } from "./workspace/profile.ts";

const APP = "https://dispand.test";
const PASSWORD = "correct horse battery";
const CLIENT_SECRET = "sentinel-client-secret";
const ADA = { sub: "subject-1", email: "ada@example.com", email_verified: true, name: "Ada at the provider" };

/** An OpenID Connect provider on 127.0.0.1 that signs in whoever `identity` says. */
async function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const asked = new Map<string, URLSearchParams>();
  const stub = { issuer: "", identity: { ...ADA }, down: false, refuses: false, withoutIdToken: false, sent: [CLIENT_SECRET] };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, stub.issuer);
    const json = (body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      if (stub.down) return void json({}, 503);
      if (url.pathname === "/.well-known/openid-configuration")
        return void json({
          issuer: stub.issuer,
          authorization_endpoint: `${stub.issuer}/authorize`,
          token_endpoint: `${stub.issuer}/token`,
          userinfo_endpoint: `${stub.issuer}/userinfo`,
          jwks_uri: `${stub.issuer}/jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
        });
      if (url.pathname === "/jwks") return void json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
      if (url.pathname === "/userinfo") return void json(stub.identity);
      if (url.pathname === "/authorize") {
        const code = `sentinel-code-${asked.size}`;
        asked.set(code, url.searchParams);
        stub.sent.push(code);
        return void res
          .writeHead(302, {
            // the test's own provider sends the browser back to the app, as any OIDC provider does (a Semgrep open-redirect false positive)
            // nosemgrep
            location: `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({ code, state: url.searchParams.get("state")! }).toString()}`,
          })
          .end();
      }
      const form = new URLSearchParams(body);
      const request = asked.get(form.get("code") ?? "");
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (stub.refuses || !request || form.get("client_secret") !== CLIENT_SECRET || request.get("code_challenge") !== challenge)
        return void json({ error: "invalid_grant" }, 400);
      const now = Math.floor(Date.now() / 1000);
      const claims = { ...stub.identity, iss: stub.issuer, aud: "dispand", iat: now, exp: now + 300, nonce: request.get("nonce") };
      const unsigned = `${b64({ alg: "RS256", kid: "k1" })}.${b64(claims)}`;
      const id_token = `${unsigned}.${sign("sha256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
      const tokens = { access_token: `sentinel-access-${asked.size}`, refresh_token: `sentinel-refresh-${asked.size}`, id_token };
      stub.sent.push(...Object.values(tokens));
      json({ ...tokens, ...(stub.withoutIdToken && { id_token: undefined }), token_type: "Bearer", expires_in: 300 });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  return stub;
}

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** The same install with `providers`, on the same database and secret: who was signed in still is. */
const withProviders = (context: Owner, providers: AuthOptions["providers"]) => ({
  ...context,
  auth: createAuth(context.db, {
    baseURL: APP,
    secret: "test-secret-test-secret-test-secret",
    rateLimit: false,
    testPasswords: context.auth.options.emailAndPassword.password,
    audit: (...did) => auditPerson(context.db, ...did),
    providers,
  }),
});
const oidc = (issuer: string) => ({ oidc: { issuer, clientId: "dispand", clientSecret: CLIENT_SECRET, name: "Example ID" } });

async function install() {
  const stub = await provider();
  return { stub, owner: withProviders(await ownerContext(), oidc(stub.issuer)) };
}

/** What the browser does at the provider and back, with `cookie`: the app's answer to the callback. */
async function through({ auth }: Pick<Owner, "auth">, url: string, cookie: string) {
  // the test's own provider on the loopback (a Semgrep SSRF false positive)
  // nosemgrep
  const back = await fetch(url, { redirect: "manual" });
  const response = await auth.handler(new Request(back.headers.get("location")!, { headers: { cookie } }));
  return {
    response,
    to: response.headers.get("location"),
    signedIn: response.headers.getSetCookie().some((c) => c.includes("session_token=") && !/Max-Age=0/i.test(c)),
  };
}

async function link(context: Owner, password = PASSWORD) {
  const resHeaders = new Headers();
  const { url } = await call(router.profile.linkProvider, { provider: "oidc", password }, { context: { ...context, resHeaders } });
  return through(context, url, `${context.headers.get("cookie")}; ${cookiesOf(resHeaders)}`);
}

const post = ({ auth }: Pick<Owner, "auth">, path: string, body: unknown, cookie?: string) =>
  auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP, ...(cookie && { cookie }) },
      body: JSON.stringify(body),
    }),
  );

async function signIn(context: Pick<Owner, "auth">, body: Record<string, unknown> = {}) {
  const asked = await post(context, "/sign-in/social", { provider: "oidc", callbackURL: "/", errorCallbackURL: "/login", ...body });
  const { url } = (await asked.json()) as { url: string };
  return through(context, url, cookiesOf(asked.headers));
}

const linksOf = ({ db }: Pick<Owner, "db">) => db.select().from(account).where(eq(account.providerId, "oidc"));
const auditOf = async ({ db }: Pick<Owner, "db">) =>
  (await db.select().from(audit).orderBy(audit.id))
    .filter((r) => r.action.startsWith("profile."))
    .map((r) => [r.action, r.workspaceId, r.resourceId, r.details]);

test("a link holds for the provider it was made at: the same subject at another one signs in as nobody", async () => {
  const { owner } = await install();
  await link(owner);
  const other = await provider();
  const moved = withProviders(owner, oidc(other.issuer));
  expect(await signIn(moved)).toMatchObject({ to: "/login?error=account_not_linked", signedIn: false });
  other.identity = { ...ADA, email: "stranger@example.com" };
  expect(await signIn(moved)).toMatchObject({ to: "/login?error=signup_disabled", signedIn: false });
  // Linked again, there too.
  other.identity = { ...ADA };
  expect(await link(moved)).toMatchObject({ to: "/profile?linked=oidc" });
  expect(await signIn(moved)).toMatchObject({ to: "/", signedIn: true });
});

test("an identity without a subject links nothing", async () => {
  const { owner, stub } = await install();
  stub.identity = { ...ADA, sub: undefined as unknown as string };
  stub.withoutIdToken = true;
  expect((await link(owner)).to).toContain("error=");
  expect(await linksOf(owner)).toEqual([]);
});

test("a person links a provider with their password, then signs in with it", async () => {
  const { owner, stub } = await install();
  expect(await link(owner)).toMatchObject({ to: "/profile?linked=oidc", signedIn: false });
  expect(await linksOf(owner)).toMatchObject([{ userId: owner.ownerId, accountId: `${stub.issuer} ${ADA.sub}` }]);

  const back = await signIn(owner);
  expect(back).toMatchObject({ to: "/", signedIn: true });
  expect((await owner.auth.api.getSession({ headers: new Headers({ cookie: cookiesOf(back.response.headers) }) }))?.user.id).toBe(owner.ownerId);

  // The subject is who they are: an address changed at the provider since still signs in, and changes nothing here.
  stub.identity = { ...ADA, email: "renamed@example.com" };
  expect(await signIn(owner)).toMatchObject({ signedIn: true });
  // Neither the name, the address nor its verified mark came from the provider.
  expect(await owner.db.select({ name: user.name, email: user.email, verified: user.emailVerified }).from(user)).toEqual([
    { name: "Ada", email: ADA.email, verified: false },
  ]);
});

test("a wrong password, no session or a Job starts no link, and no other path links without the password", async () => {
  const { owner } = await install();
  await expect(link(owner, "wrong password")).rejects.toMatchObject({ code: "FORBIDDEN", message: "That password isn't right." });
  await expect(link({ ...owner, headers: new Headers() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(link({ ...owner, job: await jobIdentity(owner) } as Owner)).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Only a person can do this, not an agent.",
  });
  for (const path of ["/link-social", "/link-social/", "/link%2Dsocial", "//link-social"])
    expect((await post(owner, path, { provider: "oidc", callbackURL: "/" }, owner.headers.get("cookie")!)).status, path).toBe(404);
  expect(await linksOf(owner)).toEqual([]);
});

test("password guesses through a link are throttled per person", async () => {
  const { owner } = await install();
  const context = { ...owner, rateLimits: memoryRateLimits() };
  for (let i = 0; i < 3; i++) await expect(link(context, "wrong password")).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(link(context)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
});

test.each([
  ["an unverified address", { email_verified: false }, "unable_to_link_account"],
  ["a different address", { email: "other@example.com" }, "email_does_not_match"],
  ["no address", { email: undefined, email_verified: undefined }, "unable_to_link_account"],
])("%s at the provider refuses the link", async (_, claims, error) => {
  const { owner, stub } = await install();
  stub.identity = { ...ADA, ...claims } as typeof ADA;
  expect((await link(owner)).to).toBe(`/profile?link=oidc&error=${error}`);
  expect(await linksOf(owner)).toEqual([]);
  expect(await auditOf(owner)).toEqual([]);
});

test("a provider identity nobody linked makes no session and no row: neither an unknown person nor an account's own address", async () => {
  const { owner, stub } = await install();
  // Even an address marked verified here links nothing.
  await owner.db.update(user).set({ emailVerified: true });
  const sessions = await owner.db.$count(session);
  expect(await signIn(owner)).toMatchObject({ to: "/login?error=account_not_linked", signedIn: false });
  stub.identity = { ...ADA, sub: "subject-2", email: "stranger@example.com" };
  // Asking for an account changes nothing.
  for (const body of [{}, { requestSignUp: true }]) expect(await signIn(owner, body)).toMatchObject({ to: "/login?error=signup_disabled", signedIn: false });
  expect([await owner.db.$count(user), await owner.db.$count(account), await owner.db.$count(session)]).toEqual([1, 1, sessions]);
});

test("a provider identity without an address signs nobody in and makes no row, with the code the sign-in page words", async () => {
  const { owner, stub } = await install();
  const sessions = await owner.db.$count(session);
  stub.identity = { sub: "subject-2", name: "No mailbox" } as typeof ADA;
  for (const body of [{}, { requestSignUp: true }]) expect(await signIn(owner, body)).toMatchObject({ to: "/login?error=email_not_found", signedIn: false });
  expect([await owner.db.$count(user), await owner.db.$count(account), await owner.db.$count(session)]).toEqual([1, 1, sessions]);
});

test("the password can't be unlinked, a provider can, and linking and unlinking each write one Audit row per workspace", async () => {
  const { owner } = await install();
  await link(owner);
  // Linked again, and signed in with: neither is a new link, and the sign-in is recorded as one.
  await link(owner);
  await signIn(owner);
  const cookie = owner.headers.get("cookie")!;
  const [password] = await owner.db.select().from(account).where(eq(account.providerId, "credential"));
  expect((await post(owner, "/unlink-account", { accountId: password!.id }, cookie)).status).toBe(400);
  expect(await owner.db.$count(account)).toBe(2);
  const [linked] = await linksOf(owner);
  expect((await post(owner, "/unlink-account", { accountId: linked!.id }, cookie)).status).toBe(200);
  expect(await linksOf(owner)).toEqual([]);
  expect(await signIn(owner)).toMatchObject({ signedIn: false });
  expect(await auditOf(owner)).toEqual([
    ["profile.providerLinked", owner.workspaceId, owner.ownerId, { provider: "oidc" }],
    ["profile.signedIn", owner.workspaceId, owner.ownerId, {}],
    ["profile.providerUnlinked", owner.workspaceId, owner.ownerId, { provider: "oidc" }],
  ]);
});

test("the setup code's reset unlinks every provider: the old link makes no session, and each workspace gets an Audit row per provider", async () => {
  const { owner } = await install();
  await link(owner);
  await owner.db.insert(account).values({ id: "acct_google", accountId: "subject-1", providerId: "google", userId: owner.ownerId });
  await call(router.auth.resetPassword, { email: ADA.email, setupCode: owner.setupCode, password: "a brand new one" }, { context: owner });
  expect((await owner.db.select().from(account)).map((a) => a.providerId)).toEqual(["credential"]);
  expect(await signIn(owner)).toMatchObject({ to: "/login?error=account_not_linked", signedIn: false });
  expect(await owner.db.$count(session)).toBe(0);
  const rows = await auditOf(owner);
  expect(rows).toHaveLength(4);
  for (const provider of ["oidc", "google"]) expect(rows).toContainEqual(["profile.providerUnlinked", owner.workspaceId, owner.ownerId, { provider }]);
});

test("an ID token sent by the browser signs nobody in: a sign-in goes through the provider", async () => {
  const { owner, stub } = await install();
  await link(owner);
  await signIn(owner);
  const sessions = await owner.db.$count(session);
  const token = stub.sent.findLast((sent) => sent.split(".").length === 3)!;
  const nonce = (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { nonce: string }).nonce;
  const answer = await post(owner, "/sign-in/social", { provider: "oidc", idToken: { token, nonce } });
  expect(answer.status).toBe(400);
  expect(answer.headers.getSetCookie()).toEqual([]);
  expect(await owner.db.$count(session)).toBe(sessions);
});

test("an archived person gets no session through a provider", async () => {
  const { owner } = await install();
  await link(owner);
  await owner.db.update(user).set({ archivedAt: new Date() });
  const sessions = await owner.db.$count(session);
  expect(await signIn(owner)).toMatchObject({ to: "/login?error=unable_to_create_session", signedIn: false });
  expect(await owner.db.$count(session)).toBe(sessions);
});

test("a provider sign-in never skips two-factor: the person signs in with their password and code, and no session is left", async () => {
  const { owner } = await install();
  const { headers } = await enrollTwoFactor(owner, PASSWORD);
  await link({ ...owner, headers });
  const sessions = async () => (await owner.db.select().from(session)).length;
  const [before, rows] = [await sessions(), (await auditOf(owner)).length];
  expect(await signIn(owner)).toMatchObject({ to: "/login?provider=oidc&error=two_factor_required", signedIn: false });
  expect(await sessions()).toBe(before);
  expect((await auditOf(owner)).length).toBe(rows);
});

test("a provider that is down leaves password sign-in working, and works once it is back", async () => {
  const { owner, stub } = await install();
  stub.down = true;
  const { auth } = owner;
  await auth.api.signInEmail({ body: { email: ADA.email, password: PASSWORD } });
  await expect(link(owner)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  expect((await post(owner, "/sign-in/social", { provider: "oidc" })).status).toBe(404);
  stub.down = false;
  expect(await link(owner)).toMatchObject({ to: "/profile?linked=oidc" });
});

test("a provider that never answers doesn't hold up password sign-in", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (silent.closeAllConnections(), silent.close()));
  const owner = withProviders(await ownerContext(), oidc(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`));
  const signed = owner.auth.api.signInEmail({ body: { email: ADA.email, password: PASSWORD } });
  expect(await Promise.race([signed, new Promise((resolve) => setTimeout(resolve, 5_000, "held up"))])).toMatchObject({ token: expect.any(String) });
});

test("without its settings a provider is gone: its links stay and do nothing", async () => {
  const { owner } = await install();
  await link(owner);
  const without = withProviders(owner, undefined);
  expect((await post(without, "/sign-in/social", { provider: "oidc" })).status).toBe(404);
  expect(await linksOf(owner)).toHaveLength(1);
});

test("Google and Microsoft, where an edition sets them, make no account and link nothing either", async () => {
  const client = { clientId: "id", clientSecret: "secret" };
  const { auth } = withProviders(await ownerContext(), { google: client, microsoft: client });
  const { socialProviders, trustedProviders } = await auth.$context;
  expect(socialProviders.map((p) => [p.id, p.options?.disableSignUp])).toEqual([
    ["google", true],
    ["microsoft", true],
  ]);
  expect(trustedProviders).toEqual([]);
});

test("a Microsoft identity is its tenant and its object there: another tenant's same object signs in as nobody, and one without a tenant links nothing", async () => {
  const owner = withProviders(await ownerContext(), { microsoft: { clientId: "id", clientSecret: "secret" } });
  let claims: Record<string, unknown> = {};
  // Microsoft's token endpoint, whose ID token is only decoded; no photo.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (!String(input instanceof Request ? input.url : input).startsWith("https://login.microsoftonline.com/")) return new Response(null, { status: 404 });
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return Response.json({ access_token: "access", token_type: "Bearer", id_token: `${part({ alg: "RS256" })}.${part(claims)}.${part("unsigned")}` });
  });
  onTestFinished(() => void vi.restoreAllMocks());
  const back = async (url: string, cookie: string) => {
    const query = new URLSearchParams({ code: "code", state: new URL(url).searchParams.get("state")! });
    const response = await owner.auth.handler(new Request(`${APP}/api/auth/callback/microsoft?${query.toString()}`, { headers: { cookie } }));
    return response.headers.get("location");
  };
  const linkMicrosoft = async () => {
    const resHeaders = new Headers();
    const { url } = await call(router.profile.linkProvider, { provider: "microsoft", password: PASSWORD }, { context: { ...owner, resHeaders } });
    return back(url, `${owner.headers.get("cookie")}; ${cookiesOf(resHeaders)}`);
  };
  const signInMicrosoft = async () => {
    const asked = await post(owner, "/sign-in/social", { provider: "microsoft", callbackURL: "/", errorCallbackURL: "/login" });
    return back(((await asked.json()) as { url: string }).url, cookiesOf(asked.headers));
  };
  const links = () => owner.db.select({ accountId: account.accountId }).from(account).where(eq(account.providerId, "microsoft"));

  claims = { oid: "object-1", name: "Ada", email: ADA.email, email_verified: true };
  expect(await linkMicrosoft()).toBe("/profile?link=microsoft&error=unable_to_get_user_info");
  expect(await links()).toEqual([]);
  claims.tid = "tenant-1";
  expect(await linkMicrosoft()).toBe("/profile?linked=microsoft");
  expect(await links()).toEqual([{ accountId: "tenant-1 object-1" }]);
  expect(await signInMicrosoft()).toBe("/");
  claims.tid = "tenant-2";
  expect(await signInMicrosoft()).toBe("/login?error=account_not_linked");
  // A work account without a mailbox: Microsoft sends no address claim at all.
  claims = { tid: "tenant-1", oid: "object-2", name: "No mailbox" };
  const people = await owner.db.$count(user);
  expect(await signInMicrosoft()).toBe("/login?error=email_not_found");
  expect(await linkMicrosoft()).toBe("/profile?link=microsoft&error=unable_to_link_account");
  expect(await links()).toEqual([{ accountId: "tenant-1 object-1" }]);
  expect(await owner.db.$count(user)).toBe(people);
});

const NEW = { sub: "subject-new", email: "new@example.com", email_verified: true, name: "New at the provider" };
const NEW_PASSWORD = "the new person's password";

/** An install with a pending invitation for `NEW`, who has no account and no session, and whom the provider signs in. */
async function invited() {
  const { owner, stub } = await install();
  stub.identity = { ...NEW };
  const scope = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  const invite = (email = NEW.email) => call(router.workspace.invite, { ...scope, email, role: "manager" }, { context: owner });
  const { token, id } = await invite();
  return { owner, stub, scope, invite, token, id, guest: { ...owner, headers: new Headers() } };
}

/** The invitation page's button, the provider and back: where the browser lands, and the page's calls with the cookies it then holds. */
async function continueWith(guest: Owner, token: string, email = NEW.email) {
  const resHeaders = new Headers();
  const { url } = await call(router.workspace.invitationProvider, { token, email, provider: "oidc" }, { context: { ...guest, resHeaders } });
  const { response, to, signedIn } = await through(guest, url, cookiesOf(resHeaders));
  const jar = new Map(
    `${cookiesOf(resHeaders)}; ${cookiesOf(response.headers)}`
      .split("; ")
      .filter(Boolean)
      .map((c) => [c.slice(0, c.indexOf("=")), c]),
  );
  const back = { ...guest, headers: new Headers({ cookie: [...jar.values()].join("; ") }), resHeaders: new Headers() };
  return {
    url,
    to,
    signedIn,
    back,
    returned: () => call(router.workspace.invitationReturn, undefined, { context: back }),
    accept: (over: { token?: string; email?: string } = {}) =>
      call(router.workspace.registerInvitation, { token, email, name: "New", password: NEW_PASSWORD, provider: "oidc", ...over }, { context: back }),
  };
}

/** Everything a refused provider step must leave as it was. */
const people = async ({ db }: Pick<Owner, "db">) => [
  await db.$count(user),
  await db.$count(account),
  await db.$count(session),
  await db.$count(workspaceMembers),
];

test("an invited person back from the provider chooses a password: the account, its link and the invitation in one", async () => {
  const { owner, guest, scope, token, stub } = await invited();
  const before = await people(owner);
  const step = await continueWith(guest, token);
  expect(step).toMatchObject({ to: "/invitation?provider=oidc", signedIn: false });
  // Back from the provider nothing exists yet: the password comes first.
  expect(await people(owner)).toEqual(before);
  expect(await step.returned()).toEqual({ token, email: NEW.email, provider: "oidc", confirmed: true, name: NEW.name });
  expect(await step.accept()).toEqual({ ...scope, workspaces: [{ workspaceId: scope.workspaceId, role: "manager" }], deleted: [] });
  // The browser forgets the step.
  expect(step.back.resHeaders.getSetCookie()).toEqual([expect.stringMatching(/invitation=;.*Max-Age=0/i)]);

  const [made] = await owner.db.select().from(user).where(eq(user.email, NEW.email));
  expect(made).toMatchObject({ name: "New", emailVerified: true });
  const accounts = await owner.db.select().from(account).where(eq(account.userId, made!.id));
  expect(accounts.map((a) => [a.providerId, a.accountId, !!a.password]).sort()).toEqual([
    ["credential", made!.id, true],
    ["oidc", `${stub.issuer} ${NEW.sub}`, false],
  ]);
  const rows = await owner.db.select().from(audit).where(eq(audit.ownerId, made!.id)).orderBy(audit.id);
  expect(rows.map((r) => [r.action, r.workspaceId, r.details]).sort()).toEqual([
    ["profile.providerLinked", scope.workspaceId, { provider: "oidc" }],
    ["workspace.invitationAccepted", scope.workspaceId, {}],
  ]);
  expect((await owner.auth.api.signInEmail({ body: { email: NEW.email, password: NEW_PASSWORD } })).user.id).toBe(made!.id);
  // From a browser with no session: the provider alone opens the new account.
  const again = await signIn(owner);
  expect(again).toMatchObject({ to: "/", signedIn: true });
  expect((await owner.auth.api.getSession({ headers: new Headers({ cookie: cookiesOf(again.response.headers) }) }))?.user.id).toBe(made!.id);
  // Used once.
  await expect(step.accept()).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a provider's address in other letters is the invitation's, as with a password", async () => {
  const { guest, token, stub } = await invited();
  stub.identity = { ...NEW, email: "NEW@Example.com" };
  const step = await continueWith(guest, token, "New@example.com");
  expect(await step.returned()).toMatchObject({ email: NEW.email, confirmed: true });
  await expect(step.accept()).resolves.toMatchObject({ workspaces: [{ role: "manager" }] });
});

test.each([
  ["an unverified address", { email_verified: false }, "unable_to_link_account"],
  ["another address", { email: "other@example.com" }, "email_does_not_match"],
  ["no address", { email: undefined, email_verified: undefined }, "unable_to_link_account"],
])("%s at the provider makes no account and no link from an invitation", async (_, claims, error) => {
  const { owner, guest, token, stub } = await invited();
  stub.identity = { ...NEW, ...claims } as typeof NEW;
  const before = await people(owner);
  const step = await continueWith(guest, token);
  expect(step).toMatchObject({ to: `/invitation?provider=oidc&error=${error}`, signedIn: false });
  expect(await step.returned()).toEqual({ token, email: NEW.email, provider: "oidc", confirmed: false, name: null });
  await expect(step.accept()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await people(owner)).toEqual(before);
  // The password alone still accepts it, and links nothing.
  await call(router.workspace.registerInvitation, { token, email: NEW.email, name: "New", password: NEW_PASSWORD }, { context: step.back });
  expect(await linksOf(owner)).toEqual([]);
  expect((await owner.db.select().from(user).where(eq(user.email, NEW.email)))[0]).toMatchObject({ emailVerified: false });
});

test.each([
  ["revoked", (s: Awaited<ReturnType<typeof invited>>) => call(router.workspace.revokeInvitation, { ...s.scope, id: s.id }, { context: s.owner })],
  ["replaced", (s: Awaited<ReturnType<typeof invited>>) => s.invite()],
  ["ended", (s: Awaited<ReturnType<typeof invited>>) => s.owner.db.update(workspaceInvitations).set({ expiresAt: new Date(0) })],
  ["no longer vouched for by an owner", (s: Awaited<ReturnType<typeof invited>>) => s.owner.db.update(organizationMembers).set({ role: "member" })],
])("an invitation %s while its person is at the provider makes no account and no link", async (_, meanwhile) => {
  const s = await invited();
  const before = await people(s.owner);
  const step = await continueWith(s.guest, s.token);
  await meanwhile(s);
  // What the page reads on its return, then what accepting answers.
  await expect(call(router.workspace.registrationPreview, { token: s.token, email: NEW.email }, { context: step.back })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(step.accept()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await people(s.owner)).toEqual(before);
  // Nor does another try start.
  await expect(continueWith(s.guest, s.token)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a person who has an account gets no second one and no link through an invitation", async () => {
  const { owner, guest, token, stub, invite } = await invited();
  // At the provider while their account is made elsewhere.
  const resHeaders = new Headers();
  const { url } = await call(router.workspace.invitationProvider, { token, email: NEW.email, provider: "oidc" }, { context: { ...guest, resHeaders } });
  const late = await continueWith(guest, token);
  await owner.db.insert(user).values({ id: "user_new", name: "New", email: NEW.email });
  const before = await people(owner);
  expect(await through(guest, url, cookiesOf(resHeaders))).toMatchObject({ to: "/invitation?provider=oidc&error=account_exists", signedIn: false });
  await expect(late.accept()).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(continueWith(guest, token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await people(owner)).toEqual(before);
  // The provider's identity is another person's link already, whatever its address is now.
  stub.identity = { ...ADA };
  await link(owner);
  stub.identity = { ...ADA, email: "second@example.com" };
  const { token: second } = await invite("second@example.com");
  expect((await continueWith(guest, second, "second@example.com")).to).toBe("/invitation?provider=oidc&error=account_already_linked_to_different_user");
  expect(await linksOf(owner)).toHaveLength(1);
});

test("a provider identity linked to another person after the step came back is not linked again", async () => {
  const { owner, guest, token, stub } = await invited();
  const step = await continueWith(guest, token);
  await owner.db.insert(account).values({ id: "acct_taken", accountId: `${stub.issuer} ${NEW.sub}`, providerId: "oidc", userId: owner.ownerId });
  const before = await people(owner);
  await expect(step.accept()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await people(owner)).toEqual(before);
});

test("the provider step is good for its own invitation, address and browser only", async () => {
  const { owner, guest, token, invite } = await invited();
  const { token: other } = await invite("other@example.com");
  const step = await continueWith(guest, token);
  const before = await people(owner);
  await expect(step.accept({ token: other, email: "other@example.com" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const accept = (headers: Headers) =>
    call(
      router.workspace.registerInvitation,
      { token, email: NEW.email, name: "New", password: NEW_PASSWORD, provider: "oidc" },
      { context: { ...guest, headers } },
    );
  await expect(accept(new Headers())).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(accept(new Headers({ cookie: "__Secure-better-auth.invitation=made-up" }))).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await call(router.workspace.invitationReturn, undefined, { context: guest })).toBeNull();
  expect(await people(owner)).toEqual(before);
});

test("a provider's return with another invitation's step confirms nothing: that address gets no account from someone else's identity", async () => {
  const { owner, guest, token, stub, invite } = await invited();
  const { token: own } = await invite("other@example.com");
  const start = async (token: string, email: string) => {
    const resHeaders = new Headers();
    const { url } = await call(router.workspace.invitationProvider, { token, email, provider: "oidc" }, { context: { ...guest, resHeaders } });
    const cookies = cookiesOf(resHeaders).split("; ");
    const isStep = (c: string) => c.includes(".invitation=");
    return { url, step: cookies.find(isStep)!, state: cookies.filter((c) => !isStep(c)).join("; ") };
  };
  const mine = await start(own, "other@example.com");
  const theirs = await start(token, NEW.email);
  const before = await people(owner);
  stub.identity = { ...NEW, sub: "subject-other", email: "other@example.com" };
  const { to, signedIn, response } = await through(guest, mine.url, `${mine.state}; ${theirs.step}`);
  expect({ to, signedIn }).toEqual({ to: "/invitation?provider=oidc&error=state_mismatch", signedIn: false });
  expect(cookiesOf(response.headers)).not.toContain(".invitation=");
  const back = { ...guest, headers: new Headers({ cookie: theirs.step }), resHeaders: new Headers() };
  expect(await call(router.workspace.invitationReturn, undefined, { context: back })).toMatchObject({ email: NEW.email, confirmed: false });
  await expect(
    call(router.workspace.registerInvitation, { token, email: NEW.email, name: "New", password: NEW_PASSWORD, provider: "oidc" }, { context: back }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await people(owner)).toEqual(before);
});

test("the provider step ends 30 minutes after it started, however late the provider came back", async () => {
  const { guest, token } = await invited();
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const started = Date.now();
  const at = (minutes: number) => vi.setSystemTime(started + minutes * 60_000);
  const resHeaders = new Headers();
  const { url } = await call(router.workspace.invitationProvider, { token, email: NEW.email, provider: "oidc" }, { context: { ...guest, resHeaders } });
  at(5);
  const { response } = await through(guest, url, cookiesOf(resHeaders));
  const kept = response.headers.getSetCookie().find((c) => c.includes(".invitation="));
  expect(Number(/Max-Age=(\d+)/i.exec(kept!)![1])).toBeLessThanOrEqual(25 * 60);
  const returned = () =>
    call(router.workspace.invitationReturn, undefined, { context: { ...guest, headers: new Headers({ cookie: cookiesOf(response.headers) }) } });
  at(29);
  expect(await returned()).toMatchObject({ confirmed: true });
  at(31);
  expect(await returned()).toBeNull();
});

test("an uninvited address makes no account through any provider route", async () => {
  const { owner, guest, token, stub } = await invited();
  stub.identity = { ...NEW, sub: "subject-x", email: "stranger@example.com" };
  const before = await people(owner);
  const errors = [];
  // The browser may put what it likes in a sign-in's request, not in what the server keeps of it.
  const forged = { invitation: true, serverContext: { invitation: true }, link: { email: "stranger@example.com", userId: "user_x" } };
  for (const body of [{}, { requestSignUp: true }, { additionalData: forged }, { requestSignUp: true, additionalData: forged }])
    errors.push((await signIn(owner, body)).to);
  expect(errors).toEqual(Array(4).fill("/login?error=signup_disabled"));
  // The invited address too, outside its invitation.
  stub.identity = { ...NEW };
  expect(await signIn(owner, { additionalData: forged })).toMatchObject({ to: "/login?error=signup_disabled", signedIn: false });
  await expect(continueWith(guest, token, "stranger@example.com")).rejects.toMatchObject({ code: "NOT_FOUND" });
  const elsewhere = { ...guest, setup: false };
  await expect(continueWith(elsewhere, token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const path of ["/start-invitation-provider", "/invitation-step", "/invitation-provider"]) expect((await post(owner, path, {})).status).toBe(404);
  expect(await people(owner)).toEqual(before);
});

test("the invitation's token is in no address of the round trip, and not in clear in the database or the cookie", async () => {
  const { owner, guest, token } = await invited();
  const resHeaders = new Headers();
  const { url } = await call(router.workspace.invitationProvider, { token, email: NEW.email, provider: "oidc" }, { context: { ...guest, resHeaders } });
  expect(await owner.db.$count(verification)).toBe(1);
  expect(JSON.stringify(await owner.db.select().from(verification))).not.toContain(token);
  const { to, response } = await through(guest, url, cookiesOf(resHeaders));
  expect([url, to, cookiesOf(resHeaders), cookiesOf(response.headers)].join()).not.toContain(token);
  for (const cookie of [...resHeaders.getSetCookie(), ...response.headers.getSetCookie()].filter((c) => c.includes("invitation=")))
    expect(cookie).toMatch(/HttpOnly/i);
});

test("a provider that is down starts nothing from an invitation", async () => {
  const { guest, token, stub } = await invited();
  stub.down = true;
  await expect(continueWith(guest, token)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
});

test("the provider's secret and tokens reach no log, span, Audit row or browser, and are stored encrypted or not at all", async () => {
  const captured = await captureTelemetry();
  onTestFinished(() => captured.stop());
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(
      (...args) => void lines.push(args.map((a) => (a instanceof Error ? `${a.stack}` : JSON.stringify(a))).join(" ")),
    );
  onTestFinished(() => void vi.restoreAllMocks());
  const { owner, stub } = await install();
  await link(owner);
  expect(await linksOf(owner)).toMatchObject([{ idToken: null }]);
  await signIn(owner);
  stub.refuses = true;
  expect(await signIn(owner)).toMatchObject({ to: "/login?error=invalid_code" });
  expect(stub.sent.length).toBeGreaterThan(6);

  const [linked] = await linksOf(owner);
  expect(linked).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String), idToken: null });
  const cookie = owner.headers.get("cookie")!;
  const answers = await Promise.all([
    owner.auth.handler(new Request(`${APP}/api/auth/list-accounts`, { headers: { cookie } })),
    owner.auth.handler(new Request(`${APP}/api/auth/account-info?accountId=${linked!.id}`, { headers: { cookie } })),
    post(owner, "/get-access-token", { accountId: linked!.id }, cookie),
    post(owner, "/refresh-token", { accountId: linked!.id }, cookie),
  ]);
  expect(answers.map((a) => a.status)).toEqual([200, 404, 404, 404]);
  const seen = [
    ...lines,
    await captured.all(),
    JSON.stringify([linked, await owner.db.select().from(audit)]),
    ...(await Promise.all(answers.map((a) => a.text()))),
    JSON.stringify(await call(router.auth.status, undefined, { context: { ...owner, providers: [{ id: "oidc", name: "Example ID" }] } })),
  ].join("\n");
  for (const secret of stub.sent) expect(seen).not.toContain(secret);
});

test("the sign-in page may read which providers exist", async () => {
  const context = await ownerContext();
  expect(await call(router.auth.status, undefined, { context })).toMatchObject({ providers: [] });
  const providers = [{ id: "oidc" as const, name: "Example ID" }];
  expect(await call(router.auth.status, undefined, { context: { ...context, providers } })).toMatchObject({ providers });
  expect(await call(router.auth.status, undefined, { context: { ...context, setup: false, providers } })).toMatchObject({ providers });
});
