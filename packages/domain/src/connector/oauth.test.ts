import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { createAuth } from "../auth.ts";
import { audit, connectorGrants, oauthClient, oauthRefreshToken } from "../db/schema.ts";
import { ensureAssistant } from "../agents/builtin.ts";
import { enrollTwoFactor, harnessIn, ownerContext, setHeld } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { sweepGrants } from "./grants.ts";
import { ADDRESS_LIMIT, memoryRateLimits } from "./limits.ts";
import { handleConnectorMcp, protectedResourceMetadataResponse } from "./mcp.ts";
import { clientLabel } from "./model.ts";
import { authServerMetadataResponse, connectorAuthHandler, PLUGIN_PREFIXES, SERVED } from "./oauth.ts";
import { CODE_TTL_S, connecting, connectorPlugins } from "./provider.ts";

const APP_URL = "https://dispand.test";
const API = `${APP_URL}/api/auth`;
const MCP = `${APP_URL}/mcp`;
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";

const publicClient = { token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
/** Claude's client documents, as claude.ai serves them; any other URL is unknown. */
const documents: Record<string, object> = {
  [CLAUDE]: { client_id: CLAUDE, client_name: "Claude", redirect_uris: [CALLBACK], ...publicClient },
  [CLAUDE_CODE]: {
    client_id: CLAUDE_CODE,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    ...publicClient,
  },
};

/** The owner signed in, and the app's auth with client documents served from `documents`, every fetch recorded. */
async function install() {
  const owner = await ownerContext();
  const fetched: string[] = [];
  const auth = createAuth(owner.db, {
    baseURL: APP_URL,
    secret: "test-secret-test-secret-test-secret",
    rateLimit: false,
    fetchClientDocument: async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      const doc = documents[url];
      return doc ? Response.json(doc, { headers: { "cache-control": "max-age=3600" } }) : new Response(null, { status: 404 });
    },
  });
  // The workspace's Stem, whose conversations a connection holds.
  await ensureAssistant(owner.db, owner.ownerId, (await harnessIn(owner.db, owner.workspaceId, owner.ownerId)).harnessId, owner.workspaceId);
  const stores = { db: owner.db, authDb: owner.db, rateLimits: memoryRateLimits() };
  const http = connectorAuthHandler((request) => auth.handler(request), stores);
  return { ...owner, auth, http, fetched, stores, app: { ...owner, ...stores, appUrl: APP_URL } };
}
type Installed = Awaited<ReturnType<typeof install>>;

const form = (path: string, body: Record<string, string>) =>
  new Request(`${API}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });

/**
 * A whole Connect for the owner, as Dispand's consent page will make it: a navigation to authorize
 * (straight to the plugin, as Dispand's consent page calls it), the press binding a new grant, and the
 * exchange over HTTP. Returns the grant and the host's tokens.
 */
async function connect(app: Installed, grantId: string) {
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE,
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "host-state",
    scope: "offline_access",
    resource: MCP,
  });
  const navigation = await app.auth.handler(
    new Request(`${API}/oauth2/authorize?${query.toString()}`, { headers: { cookie: app.headers.get("cookie")!, accept: "text/html" } }),
  );
  const consentPage = new URL(navigation.headers.get("location")!, APP_URL);
  expect(consentPage.pathname).toBe("/connect");
  expect(consentPage.searchParams.has("code")).toBe(false);
  const grant = {
    id: grantId,
    userId: app.ownerId,
    organizationId: app.organizationId,
    workspaceId: app.workspaceId,
    clientId: CLAUDE,
    label: clientLabel(CLAUDE),
  };
  await app.db.insert(connectorGrants).values(grant);
  const pressed = await connecting.run({ grantId }, () =>
    app.auth.api.oauth2Consent({ body: { accept: true, oauth_query: consentPage.search.slice(1) }, headers: app.headers }),
  );
  const code = new URL((pressed as { url: string }).url).searchParams.get("code")!;
  const exchanged = await app.http(
    form("/oauth2/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: CLAUDE, code_verifier: verifier, resource: MCP }),
  );
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as { access_token: string; refresh_token: string; scope: string };
}

const refresh = (app: Installed, token: string) => app.http(form("/oauth2/token", { grant_type: "refresh_token", refresh_token: token, client_id: CLAUDE }));

const stemStart = (app: Installed, token: string) =>
  handleConnectorMcp(
    new Request(MCP, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${token}`,
        "x-real-ip": "192.0.2.1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "stem_start", arguments: {} } }),
    }),
    app.app,
  );

const endOf = async (app: Installed, grantId: string) =>
  (
    await app.db.select({ endedAt: connectorGrants.endedAt, endReason: connectorGrants.endReason }).from(connectorGrants).where(eq(connectorGrants.id, grantId))
  )[0];

test("a held workspace's app is told to try its refresh again later, never that its sign-in is over, and the same token refreshes once released", async () => {
  const app = await install();
  const { refresh_token } = await connect(app, "g1");
  const tokens = () => app.db.select().from(oauthRefreshToken).orderBy(oauthRefreshToken.id);
  const before = await tokens();
  await setHeld(app, true);
  const later = async (response: Response) => {
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
  };
  await later(await refresh(app, refresh_token));
  expect(await tokens()).toEqual(before);
  await setHeld(app, false);

  // Held once the plugin has the request: the database refuses what it writes.
  const late = connectorAuthHandler(async (request) => {
    await setHeld(app, true);
    return app.auth.handler(request);
  }, app.stores);
  await later(await late(form("/oauth2/token", { grant_type: "refresh_token", refresh_token, client_id: CLAUDE })));
  expect(await tokens()).toEqual(before);

  await setHeld(app, false);
  const rotated = await refresh(app, refresh_token);
  expect(rotated.status).toBe(200);
  // Revoked while held, it ends at once.
  const next = ((await rotated.json()) as { refresh_token: string }).refresh_token;
  await setHeld(app, true);
  expect((await app.http(form("/oauth2/revoke", { token: next, client_id: CLAUDE }))).status).toBe(200);
  expect((await tokens()).every((t) => t.revoked !== null)).toBe(true);
});

test("a Connect through the real plugin: the code's tokens call /mcp, a refresh rotates them, and they still do", async () => {
  const app = await install();
  const first = await connect(app, "g1");
  expect(first).toMatchObject({ access_token: expect.stringMatching(/^dc_/), refresh_token: expect.stringMatching(/^dcr_/), scope: "offline_access" });
  expect((await stemStart(app, first.access_token)).status).toBe(200);

  const rotated = await refresh(app, first.refresh_token);
  expect(rotated.status).toBe(200);
  const second = (await rotated.json()) as { access_token: string; refresh_token: string };
  expect(second.refresh_token).not.toBe(first.refresh_token);
  const answer = await stemStart(app, second.access_token);
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('"workspace"');
  expect(await endOf(app, "g1")).toEqual({ endedAt: null, endReason: null });
});

test("a connected app's refresh asks for no code once its person turns two-factor on", async () => {
  const app = await install();
  const { refresh_token } = await connect(app, "g1");
  // The test contexts' owner has a test hash, which this auth can't check: it hashes the password again.
  const ctx = await app.auth.$context;
  await ctx.internalAdapter.updatePassword(app.ownerId, await ctx.password.hash("correct horse battery"));
  await enrollTwoFactor(app, "correct horse battery");
  const rotated = await refresh(app, refresh_token);
  expect(rotated.status).toBe(200);
  expect(await rotated.json()).toMatchObject({ access_token: expect.stringMatching(/^dc_/), refresh_token: expect.stringMatching(/^dcr_/) });
});

test("a JSON body, a repeated field or a token with a scheme is refused before the plugin reads it", async () => {
  const app = await install();
  const { refresh_token } = await connect(app, "g1");
  const json = (path: string, body: object) =>
    new Request(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const twice = new Request(`${API}/oauth2/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=dcr_other&token=${refresh_token}&client_id=${encodeURIComponent(CLAUDE)}`,
  });
  for (const request of [
    json("/oauth2/token", { grant_type: "refresh_token", refresh_token, client_id: CLAUDE }),
    json("/oauth2/revoke", { token: refresh_token, client_id: CLAUDE }),
    twice,
    form("/oauth2/revoke", { token: `Bearer ${refresh_token}`, client_id: CLAUDE }),
  ]) {
    const res = await app.http(request);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  }
  // The token was never touched: it still refreshes.
  expect((await refresh(app, refresh_token)).status).toBe(200);
  expect(await endOf(app, "g1")).toEqual({ endedAt: null, endReason: null });
});

test("an address past its minute gets 429 at the token and revocation endpoints, before the client is looked up; /mcp's sign-in counts apart", async () => {
  const app = await install();
  // A flood of `/mcp`'s sign-in answers from the address leaves the token endpoint's count alone.
  for (let i = 0; i < ADDRESS_LIMIT.max + 1; i++)
    await handleConnectorMcp(new Request(MCP, { method: "POST", headers: { "x-real-ip": "198.51.100.9" } }), app.app);
  const unknown = (path: string) => {
    const request = form(path, { grant_type: "refresh_token", refresh_token: "x", token: "x", client_id: "https://unknown.example/client" });
    request.headers.set("x-real-ip", "198.51.100.9");
    return request;
  };
  for (let i = 0; i < ADDRESS_LIMIT.max; i++) expect((await app.http(unknown(i % 2 ? "/oauth2/token" : "/oauth2/revoke"))).status).toBe(401);
  for (const path of ["/oauth2/token", "/oauth2/revoke"]) {
    const limited = await app.http(unknown(path));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  }
});

test("the plugin resumes a signed authorization at consent only, never from a sign-in", async () => {
  const [provider] = connectorPlugins({ appUrl: APP_URL });
  const hooks = (provider as { hooks: { before: { matcher: (ctx: unknown) => unknown }[]; after: unknown[] } }).hooks;
  expect(hooks.after).toEqual([]);
  const body = { oauth_query: "client_id=x&sig=y" };
  for (const path of ["/sign-in/email", "/sign-in/social", "/oauth2/token", "/oauth2/revoke", "/update-user"]) {
    expect(
      hooks.before.some((hook) => hook.matcher({ path, body })),
      path,
    ).toBe(false);
  }
  expect(hooks.before.some((hook) => hook.matcher({ path: "/oauth2/consent", body }))).toBeTruthy();
  // A sign-in carrying one is an ordinary sign-in: the query isn't even checked.
  const app = await install();
  const res = await app.http(
    new Request(`${API}/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_URL },
      body: JSON.stringify({ email: "ada@example.com", password: "wrong password", ...body }),
    }),
  );
  expect(await res.text()).not.toContain("invalid_signature");
});

test("two refreshes of one token at once leave the grant open with a working token, or ended as a reuse", async () => {
  const app = await install();
  const { refresh_token } = await connect(app, "g1");
  const answers = await Promise.all([refresh(app, refresh_token), refresh(app, refresh_token)]);
  const grant = await endOf(app, "g1");
  if (grant?.endedAt) {
    expect(grant.endReason).toBe("reuse");
    return;
  }
  const won = answers.find((r) => r.ok);
  expect(won).toBeDefined();
  const next = (await won!.json()) as { refresh_token: string; access_token: string };
  expect((await stemStart(app, next.access_token)).status).toBe(200);
  expect((await refresh(app, next.refresh_token)).status).toBe(200);
});

test("a rotated-out refresh token within the minute gets the same pair; a reuse after it ends every grant of that person and client", async () => {
  const app = await install();
  const a = await connect(app, "ga");
  const b = await connect(app, "gb");
  const rotated = (await (await refresh(app, a.refresh_token)).json()) as { refresh_token: string };
  const retried = (await (await refresh(app, a.refresh_token)).json()) as { refresh_token: string };
  expect(retried.refresh_token).toBe(rotated.refresh_token);

  // A minute later, the old token presented again is a reuse.
  await app.db
    .update(oauthRefreshToken)
    .set({ rotationReplayExpiresAt: new Date(Date.now() - 1000) })
    .where(eq(oauthRefreshToken.referenceId, "ga"));
  const reuse = await refresh(app, a.refresh_token);
  expect(reuse.status).toBe(400);
  expect(await reuse.json()).toMatchObject({ error: "invalid_grant" });
  expect(await endOf(app, "ga")).toMatchObject({ endReason: "reuse" });
  expect(await endOf(app, "gb")).toMatchObject({ endReason: "reuse" });
  expect((await refresh(app, b.refresh_token)).status).toBe(400);
  const rows = await app.db.select({ id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "connector.revoked"));
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: "ga", details: { clientLabel: "Claude", reason: "reuse" } },
      { id: "gb", details: { clientLabel: "Claude", reason: "reuse" } },
    ]),
  );
});

test("the client revoking its refresh token ends its grant, and only that one", async () => {
  const app = await install();
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const a = await connect(app, "ga");
  const b = await connect(app, "gb");
  const res = await app.http(form("/oauth2/revoke", { token: a.refresh_token, token_type_hint: "refresh_token", client_id: CLAUDE }));
  expect(res.status).toBe(200);
  expect(await endOf(app, "ga")).toMatchObject({ endReason: "client" });
  expect(await endOf(app, "gb")).toEqual({ endedAt: null, endReason: null });
  expect((await stemStart(app, b.access_token)).status).toBe(200);
  expect(await telemetry.metrics()).toContainEqual({
    name: "dispand.connector.oauth_requests",
    attributes: { "dispand.connector.endpoint": "revoke", "dispand.result": "ok" },
  });
});

test("the hourly pass ends a grant whose code went unexchanged and one whose refresh tokens expired", async () => {
  const app = await install();
  const kept = await connect(app, "kept");
  await connect(app, "lapsed");
  const old = new Date(Date.now() - (CODE_TTL_S + 60) * 1000);
  await app.db.update(connectorGrants).set({ createdAt: old });
  await app.db.insert(connectorGrants).values({
    id: "pending",
    userId: app.ownerId,
    organizationId: app.organizationId,
    workspaceId: app.workspaceId,
    clientId: CLAUDE,
    label: "Claude",
    createdAt: old,
  });
  await app.db
    .insert(connectorGrants)
    .values({ id: "fresh", userId: app.ownerId, organizationId: app.organizationId, workspaceId: app.workspaceId, clientId: CLAUDE, label: "Claude" });
  await app.db
    .update(oauthRefreshToken)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(oauthRefreshToken.referenceId, "lapsed"));

  await sweepGrants(app.stores, new Date());
  expect(await endOf(app, "pending")).toMatchObject({ endReason: "never-exchanged" });
  expect(await endOf(app, "lapsed")).toMatchObject({ endReason: "expired" });
  expect(await endOf(app, "fresh")).toEqual({ endedAt: null, endReason: null });
  expect(await endOf(app, "kept")).toEqual({ endedAt: null, endReason: null });
  expect((await stemStart(app, kept.access_token)).status).toBe(200);
});

test("of the plugin's paths, only the token and revocation endpoints answer over HTTP", async () => {
  const app = await install();
  const paths = connectorPlugins({ appUrl: APP_URL }).flatMap((plugin) =>
    Object.values(("endpoints" in plugin && plugin.endpoints) || {}).map((e) => (e as { path: string }).path),
  );
  expect(paths.length).toBeGreaterThan(SERVED.size);
  for (const path of paths) {
    // Every plugin path sits under a gated prefix, so a path an upgrade adds is refused by default.
    expect(
      PLUGIN_PREFIXES.some((prefix) => path.startsWith(prefix)),
      path,
    ).toBe(true);
    if (SERVED.has(path)) continue;
    const url = `${API}${path.replace(/:\w+/g, "x")}`;
    for (const method of ["GET", "POST"]) {
      const res = await app.http(
        new Request(url, {
          method,
          headers: { cookie: app.headers.get("cookie")!, origin: APP_URL, "content-type": "application/json" },
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
      );
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  }
  // However the path is spelled, Better Auth's router never gets a plugin path the gate let pass.
  for (const variant of [
    "//oauth2/get-clients",
    "/oauth2/get-clients/",
    "/%6fauth2/get-clients",
    "/OAUTH2/get-clients",
    "/oauth2//get-clients",
    "/./oauth2/get-clients",
    "/oauth2/get-clients%2F",
  ]) {
    const res = await app.http(new Request(`${API}${variant}`, { headers: { cookie: app.headers.get("cookie")! } }));
    expect(res.status, variant).toBe(404);
  }
  expect([...SERVED].sort()).toEqual(["/oauth2/revoke", "/oauth2/token"]);
});

test("the authorization server's metadata lists exactly what hosts may use", async () => {
  const app = await install();
  const res = await authServerMetadataResponse(app.auth, new Request(`${APP_URL}/.well-known/oauth-authorization-server/api/auth`));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    issuer: API,
    authorization_endpoint: `${APP_URL}/connect/authorize`,
    token_endpoint: `${API}/oauth2/token`,
    revocation_endpoint: `${API}/oauth2/revoke`,
    scopes_supported: ["offline_access"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  });
  // The issuer `/mcp`'s 401 points hosts to.
  expect(((await protectedResourceMetadataResponse(app.app).json()) as { authorization_servers: string[] }).authorization_servers).toEqual([API]);
});

test("a client document is fetched only for a signed-in person, and never from the install's own host", async () => {
  const app = await install();
  const authorize = (clientId: string, cookie?: string) =>
    app.auth.handler(
      new Request(
        `${API}/oauth2/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: MCP }).toString()}`,
        {
          headers: { accept: "text/html", ...(cookie ? { cookie } : {}) },
        },
      ),
    );
  // At the token endpoint, a client nobody consented to is refused before the plugin looks it up.
  const unknown = await app.http(form("/oauth2/token", { grant_type: "refresh_token", refresh_token: "dcr_x", client_id: CLAUDE }));
  expect(unknown.status).toBe(401);
  expect(await unknown.json()).toEqual({ error: "invalid_client" });
  // Straight at the plugin, as Dispand's consent page will front it: without a session, nothing is fetched.
  await authorize(CLAUDE);
  expect(app.fetched).toEqual([]);
  expect(await app.db.select().from(oauthClient)).toEqual([]);

  await authorize(CLAUDE_CODE, app.headers.get("cookie")!);
  expect(app.fetched).toEqual([CLAUDE_CODE]);
  expect(await app.db.select({ clientId: oauthClient.clientId, userId: oauthClient.userId }).from(oauthClient)).toEqual([
    { clientId: CLAUDE_CODE, userId: null },
  ]);

  await authorize(`${APP_URL}/client.json`, app.headers.get("cookie")!);
  expect(app.fetched).toEqual([CLAUDE_CODE]);
});

test("a client's label comes from its client_id: a known one's name, else its host", () => {
  expect(clientLabel(CLAUDE)).toBe("Claude");
  expect(clientLabel(CLAUDE_CODE)).toBe("Claude Code");
  expect(clientLabel("https://Agents.Example.com:8443/oauth/client.json")).toBe("agents.example.com:8443");
  expect(clientLabel("https://claude.ai/oauth/other")).toBe("claude.ai");
  expect(clientLabel("https://x.test/toString")).toBe("x.test");
});
