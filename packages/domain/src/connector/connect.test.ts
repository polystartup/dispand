import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { createAuth } from "../auth.ts";
import { audit, connectorGrants, oauthClient, oauthConsent, organizationMembers, organizations, workspaces } from "../db/schema.ts";
import { harnessIn, ownerContext, personContext, refusing, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { beginConnect, describeConnect, KEPT, MAX_FIELD, pressConnect, type ConnectView } from "./connect.ts";
import { memoryRateLimits } from "./limits.ts";
import { handleConnectorMcp } from "./mcp.ts";
import { connectorAuthHandler } from "./oauth.ts";

const APP_URL = "https://dispand.test";
const MCP = `${APP_URL}/mcp`;
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const TOOL = "https://tool.example/oauth/client.json";
const TOOL_CALLBACK = "https://tool.example/callback";
const SKIPPER = "https://skip.example/oauth/client.json";
const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";

const publicClient = { token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
const documents: Record<string, object> = {
  [CLAUDE]: { client_id: CLAUDE, client_name: "Claude", redirect_uris: [CALLBACK], ...publicClient },
  [CLAUDE_CODE]: {
    client_id: CLAUDE_CODE,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    ...publicClient,
  },
  // A client Dispand doesn't know, which calls itself Claude.
  [TOOL]: { client_id: TOOL, client_name: "Claude", redirect_uris: [TOOL_CALLBACK], ...publicClient },
  // One whose document asks to skip consent.
  [SKIPPER]: { client_id: SKIPPER, client_name: "Skip", redirect_uris: ["https://skip.example/callback"], skip_consent: true, ...publicClient },
};

/** The owner signed in, with a model in their workspace, and the app's auth with client documents served from `documents`. */
async function install({ model = true } = {}) {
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
  if (model) await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const app = { ...owner, authDb: owner.db, auth, appUrl: APP_URL };
  return { ...owner, auth, app, fetched, jar: new Map<string, string>() };
}
type Installed = Awaited<ReturnType<typeof install>>;

const verifier = randomBytes(32).toString("base64url");
const authorizeUrl = (over: Record<string, string> = {}) =>
  new URL(
    `${APP_URL}/connect/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE,
      redirect_uri: CALLBACK,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "host-state",
      scope: "offline_access",
      resource: MCP,
      ...over,
    }).toString()}`,
  );

/** This browser's cookies under `/connect`, as it sends them. */
const cookieHeader = (jar: Map<string, string>, session: Headers) =>
  [session.get("cookie"), ...[...jar].map(([name, value]) => `${name}=${value}`)].filter(Boolean).join("; ");

/** Authorize in this browser: the handle it went to, its cookies kept as a browser keeps them. */
function begin(app: Installed, over?: Record<string, string>, session = app.headers) {
  const begun = beginConnect(app.app, authorizeUrl(over), cookieHeader(app.jar, session));
  if (!begun) return undefined;
  for (const set of begun.setCookies) {
    const [pair, ...attributes] = set.split("; ");
    const at = pair!.indexOf("=");
    const [name, value] = [pair!.slice(0, at), pair!.slice(at + 1)];
    expect(attributes).toEqual(expect.arrayContaining(["Path=/connect", "HttpOnly", "SameSite=Lax", "Secure"]));
    if (attributes.includes("Max-Age=0")) app.jar.delete(name);
    else app.jar.set(name, value);
  }
  return begun.handle;
}

const headersOf = (app: Installed, session = app.headers, origin: string | null = APP_URL) =>
  new Headers({ cookie: cookieHeader(app.jar, session), ...(origin ? { origin } : {}) });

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
    { ...app.app, rateLimits: memoryRateLimits() },
  );

const press = (app: Installed, handle: string, body: { workspaceId: string } | { cancel: true }, headers = headersOf(app)) =>
  pressConnect(app.app, handle, headers, body);

test("a Connect: the page shows the request, the press grants once, binds the code to the grant and leaves no consent behind", async () => {
  const app = await install();
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const handle = begin(app)!;
  expect(app.fetched).toEqual([]);

  const view = await describeConnect(app.app, handle, headersOf(app));
  expect(view).toEqual({
    state: "ready",
    client: "Claude",
    known: true,
    redirectHost: "claude.ai",
    loopback: false,
    workspaces: [{ workspaceId: app.workspaceId, name: expect.any(String), manages: true, hasModel: true, managers: [] }],
  } satisfies ConnectView);

  const pressed = await press(app, handle, { workspaceId: app.workspaceId });
  const back = new URL((pressed as { url: string }).url);
  expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
  expect(back.searchParams.get("state")).toBe("host-state");
  expect(back.searchParams.get("iss")).toBe(`${APP_URL}/api/auth`);

  const grantId = `cg_${handle}`;
  const [grant] = await app.db.select().from(connectorGrants).where(eq(connectorGrants.id, grantId));
  expect(grant).toMatchObject({ userId: app.ownerId, workspaceId: app.workspaceId, clientId: CLAUDE, label: "Claude", endedAt: null });
  expect(await app.db.select().from(audit).where(eq(audit.action, "connector.granted"))).toEqual([
    expect.objectContaining({ resourceType: "connector", resourceId: grantId, details: { clientLabel: "Claude" } }),
  ]);
  expect(await app.db.select().from(oauthConsent)).toEqual([]);
  expect(await telemetry.metrics()).toContainEqual({ name: "dispand.connector.grants_made", attributes: { "dispand.connector.client": "Claude" } });

  // The code is the grant's: its exchange gives tokens of that grant.
  const http = connectorAuthHandler((request) => app.auth.handler(request), { ...app.app, rateLimits: memoryRateLimits() });
  const exchanged = await http(
    new Request(`${APP_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        redirect_uri: CALLBACK,
        client_id: CLAUDE,
        code_verifier: verifier,
        resource: MCP,
      }),
    }),
  );
  expect(exchanged.status).toBe(200);
  const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string };
  expect((await stemStart(app, tokens.access_token)).status).toBe(200);
  // With no consent record left, the refresh token still rotates, and the new access token still reaches /mcp.
  const rotated = await http(
    new Request(`${APP_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLAUDE }),
    }),
  );
  expect(rotated.status).toBe(200);
  expect((await stemStart(app, ((await rotated.json()) as { access_token: string }).access_token)).status).toBe(200);
  expect((await app.db.select({ endedAt: connectorGrants.endedAt }).from(connectorGrants))[0]).toEqual({ endedAt: null });

  // The same request pressed again grants nothing more.
  expect(await press(app, handle, { workspaceId: app.workspaceId })).toEqual({ refused: "used" });
  expect(await app.db.select({ id: connectorGrants.id }).from(connectorGrants)).toEqual([{ id: grantId }]);
});

test("Cancel sends the client access_denied with the issuer, and grants nothing", async () => {
  const app = await install();
  const handle = begin(app)!;
  const back = new URL(((await press(app, handle, { cancel: true })) as { url: string }).url);
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(back.searchParams.get("iss")).toBe(`${APP_URL}/api/auth`);
  expect(back.searchParams.get("state")).toBe("host-state");
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
});

test("a press into a held workspace grants nothing, and goes through once it is released", async () => {
  const app = await install();
  const handle = begin(app)!;
  await setHeld(app, true);
  expect(await press(app, handle, { workspaceId: app.workspaceId })).toEqual({ refused: "held" });
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
  await setHeld(app, false);
  expect(await press(app, handle, { workspaceId: app.workspaceId })).toHaveProperty("url");
});

test("a press from another site, without a session, or for a request this browser doesn't hold grants nothing", async () => {
  const app = await install();
  const handle = begin(app)!;
  const body = { workspaceId: app.workspaceId };
  expect(await press(app, handle, body, headersOf(app, app.headers, "https://attacker.example"))).toEqual({ refused: "origin" });
  expect(await press(app, handle, body, headersOf(app, app.headers, null))).toEqual({ refused: "origin" });
  expect(await press(app, handle, body, headersOf(app, new Headers()))).toEqual({ refused: "signIn" });
  expect(await describeConnect(app.app, handle, headersOf(app, new Headers()))).toEqual({ state: "signIn", client: "Claude" });

  // Another browser holds no cookie for the handle; a made-up handle names nothing.
  const elsewhere = new Headers({ cookie: app.headers.get("cookie")!, origin: APP_URL });
  expect(await press(app, handle, body, elsewhere)).toEqual({ refused: "lost" });
  expect(await press(app, "A".repeat(22), body)).toEqual({ refused: "lost" });
  // A cookie sealed for one handle doesn't open under another's name.
  const [name, value] = [...app.jar][0]!;
  const other = "B".repeat(22);
  const swapped = new Headers({ cookie: `${app.headers.get("cookie")}; ${name.replace(handle, other)}=${value}`, origin: APP_URL });
  expect(await press(app, other, body, swapped)).toEqual({ refused: "lost" });
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
});

test("a second request in another tab is unaffected by the first's Connect, and a browser keeps only the newest few", async () => {
  const app = await install();
  const first = begin(app)!;
  const second = begin(app, { state: "second" })!;
  await press(app, first, { workspaceId: app.workspaceId });
  expect(await describeConnect(app.app, second, headersOf(app))).toMatchObject({ state: "ready" });

  for (let i = 0; i < 20; i++) begin(app, { state: `s${i}` });
  expect(app.jar.size).toBe(KEPT);
  expect(await describeConnect(app.app, second, headersOf(app))).toEqual({ state: "lost" });
});

test("a request whose shape is wrong is refused before anything is kept or fetched", () => {
  const app = { secrets: { seal: () => "x", open: () => "x" } as never, appUrl: APP_URL };
  const refused = (over: Record<string, string>) => beginConnect(app, authorizeUrl(over), null);
  expect(refused({ state: "s".repeat(MAX_FIELD + 1) })).toBeUndefined();
  expect(refused({ resource: `${APP_URL}/other` })).toBeUndefined();
  expect(refused({ code_challenge_method: "plain" })).toBeUndefined();
  expect(refused({ code_challenge: "short" })).toBeUndefined();
  expect(refused({ scope: "openid" })).toBeUndefined();
  expect(refused({ client_id: "http://tool.example/client.json" })).toBeUndefined();
  expect(refused({ response_type: "token" })).toBeUndefined();
  // The browser is only ever sent back over https, or to a program on this computer.
  for (const redirect_uri of ["javascript:alert(1)", "com.example.app:/callback", "http://tool.example/callback", "data:text/html,x"]) {
    expect(refused({ redirect_uri })).toBeUndefined();
  }
  expect(refused({ redirect_uri: "http://127.0.0.1:53682/callback" })).toBeDefined();
  const repeated = authorizeUrl();
  repeated.searchParams.append("state", "again");
  expect(beginConnect(app, repeated, null)).toBeUndefined();
  expect(refused({})).toBeDefined();
});

test("a client Dispand doesn't know shows its host and its own name only quoted; one that asks to skip consent isn't taken", async () => {
  const app = await install();
  const handle = begin(app, { client_id: TOOL, redirect_uri: TOOL_CALLBACK })!;
  expect(await describeConnect(app.app, handle, headersOf(app))).toMatchObject({ state: "ready", client: "tool.example", calls: "Claude", known: false });

  const skipping = begin(app, { client_id: SKIPPER, redirect_uri: "https://skip.example/callback" })!;
  expect(await describeConnect(app.app, skipping, headersOf(app))).toEqual({ state: "broken", client: "skip.example" });
  expect(await app.db.select({ skipConsent: oauthClient.skipConsent }).from(oauthClient).where(eq(oauthClient.skipConsent, true))).toEqual([]);
});

test("a redirect its document doesn't list goes nowhere: the page says the request can't be used", async () => {
  const app = await install();
  const handle = begin(app, { redirect_uri: "https://attacker.example/callback" })!;
  expect(await describeConnect(app.app, handle, headersOf(app))).toEqual({ state: "broken", client: "Claude" });
  expect(await press(app, handle, { workspaceId: app.workspaceId })).toEqual({ refused: "broken" });
});

test("only workspaces the person may open are offered, each saying whether it has a model and who manages it", async () => {
  const app = await install({ model: false });
  const { b } = await secondWorkspace(app);
  const member = await personContext(app, "mia", "member");
  const memberHeaders = member.headers;
  const handle = begin(app, undefined, memberHeaders)!;
  const view = await describeConnect(app.app, handle, headersOf(app, memberHeaders));
  expect(view).toMatchObject({ state: "ready", workspaces: [{ workspaceId: app.workspaceId, manages: false, hasModel: false, managers: ["Ada"] }] });
  expect(await press(app, handle, { workspaceId: b.workspaceId }, headersOf(app, memberHeaders))).toEqual({ refused: "workspace" });
  expect(await press(app, handle, { workspaceId: app.workspaceId }, headersOf(app, memberHeaders))).toEqual({ refused: "model" });
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
});

test("a workspace the person only reads is not offered, and a press into it grants nothing", async () => {
  const app = await install();
  const { headers } = await personContext(app, "rae", "reader");
  const handle = begin(app, undefined, headers)!;
  expect(await describeConnect(app.app, handle, headersOf(app, headers))).toMatchObject({ state: "ready", workspaces: [] });
  expect(await press(app, handle, { workspaceId: app.workspaceId }, headersOf(app, headers))).toEqual({ refused: "workspace" });
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
});

test("an organization the install refuses offers no workspace, and a press into it is refused", async () => {
  const app = await install();
  await app.db.insert(organizations).values({ id: "org_b" });
  await app.db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await app.db.insert(organizationMembers).values({ organizationId: "org_b", userId: app.ownerId, role: "owner" });
  refusing(app.db, "org_b", { key: "organization.refused", link: "/refused" });
  const handle = begin(app)!;
  const view = await describeConnect(app.app, handle, headersOf(app));
  expect(view.state === "ready" && view.workspaces.map((w) => w.workspaceId)).toEqual([app.workspaceId]);
  expect(await press(app, handle, { workspaceId: "ws_b" }, headersOf(app))).toEqual({ refused: "workspace" });
  expect(await app.db.select().from(connectorGrants)).toEqual([]);
});

test("Claude Code connects through a loopback redirect on the port it chose", async () => {
  const app = await install();
  const handle = begin(app, { client_id: CLAUDE_CODE, redirect_uri: "http://127.0.0.1:53682/callback" })!;
  expect(await describeConnect(app.app, handle, headersOf(app))).toMatchObject({
    state: "ready",
    client: "Claude Code",
    known: true,
    redirectHost: "127.0.0.1:53682",
    loopback: true,
  });
  const back = new URL(((await press(app, handle, { workspaceId: app.workspaceId })) as { url: string }).url);
  expect(`${back.origin}${back.pathname}`).toBe("http://127.0.0.1:53682/callback");
  expect(back.searchParams.get("code")).toBeTruthy();
});
