import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { audit, tools, toolSignIns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { isOpenedSecret, stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { createMcpConnector } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { CATALOG, providedClass } from "./catalog.ts";
import { PROVIDED_CLIENTS } from "./provided.ts";
import { GMAIL_URL, GOOGLE_ISSUER, type ProvidedClient } from "./oauth-provider.ts";
import { openState } from "./oauth-store.ts";
import { storedText } from "../messages/index.ts";

// Made-up clients: the install's, another the operator might switch to, and a workspace's own.
const OPERATOR: ProvidedClient = { client_id: "operator-id.apps.example", client_secret: "operator-s3cret-value" };
const OTHER: ProvidedClient = { client_id: "other-id.apps.example", client_secret: "other-s3cret-value" };
const OWN = { clientId: "own-id.apps.example", clientSecret: "own-s3cret-value" };
const CLIENTS = new Map([OPERATOR, OTHER, { client_id: OWN.clientId, client_secret: OWN.clientSecret }].map((c) => [c.client_id, c.client_secret]));
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const PROFILE = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const APP = "https://dispand.test";
const LOOKALIKE = "https://gmailmcp.googleapis.com.evil.example/mcp/v1";

type Seen = { url: string; body: string; authorization: string | null };

/**
 * Google's Gmail server and authorization server, answered in process behind the connector's
 * fetch, at their real addresses (never reached). `names` is the authorization server the Gmail
 * server's metadata names; another one (`https://evil.example`) answers as a server of its own.
 */
function fakeGoogle() {
  const seen: Seen[] = [];
  const codes = new Map<string, string>();
  const access = new Set<string>();
  const refresh = new Map<string, string>();
  /** `mailbox`: whose Gmail's profile says it is, to the token it was asked with; none for a status it refuses with. */
  const state: { names: string; mailbox: string | number } = { names: GOOGLE_ISSUER, mailbox: "ada@example.com" };
  let n = 0;
  const issue = (clientId: string) => {
    n++;
    access.add(`at-${n}`);
    refresh.set(`rt-${n}`, clientId);
    return Response.json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, token_type: "Bearer", expires_in: 3600 });
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.clone().text() : "";
    seen.push({ url: req.url, body, authorization: req.headers.get("authorization") });
    const url = new URL(req.url);
    if (url.hostname.startsWith("gmailmcp.") && url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return Response.json({ resource: `${url.origin}/mcp/v1`, authorization_servers: [state.names] });
    if (url.pathname.startsWith("/.well-known/") && (url.origin === GOOGLE_ISSUER || url.origin === "https://evil.example")) {
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/o/oauth2/v2/auth`,
        token_endpoint: url.origin === GOOGLE_ISSUER ? TOKEN_ENDPOINT : `${url.origin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    }
    if (req.url === TOKEN_ENDPOINT) {
      const form = new URLSearchParams(body);
      const basic = req.headers.get("authorization")?.replace(/^Basic /, "");
      const [id, secret] = basic
        ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent)
        : [form.get("client_id"), form.get("client_secret")];
      if (!id || CLIENTS.get(id) !== secret) return Response.json({ error: "invalid_client" }, { status: 401 });
      const grant = form.get("grant_type") === "authorization_code" ? codes.get(form.get("code") ?? "") : refresh.get(form.get("refresh_token") ?? "");
      if (grant !== id) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return issue(id);
    }
    if (req.url === PROFILE) {
      if (!access.has(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")) return new Response(null, { status: 401 });
      if (typeof state.mailbox === "number") return Response.json({ error: { message: "secret detail" } }, { status: state.mailbox });
      return Response.json({ emailAddress: state.mailbox, messagesTotal: 1, threadsTotal: 1, historyId: "1" });
    }
    if (url.hostname.startsWith("gmailmcp.") && url.pathname === "/mcp/v1") {
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!token || !access.has(token)) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp/v1"` },
        });
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result =
        message.method === "initialize"
          ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "gmail", version: "1" } }
          : { tools: [{ name: "search_threads", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    fetch,
    seen,
    state,
    /** Every access token stops working, as on expiry. */
    expire: () => access.clear(),
    /** What the person's browser does at Google: signs in, and comes back with a code for the client asked for. */
    signIn(authorizationUrl: string) {
      const asked = new URL(authorizationUrl);
      const code = `code-${++n}`;
      codes.set(code, asked.searchParams.get("client_id")!);
      return new URLSearchParams({ code, state: asked.searchParams.get("state")! });
    },
  };
}

type Google = ReturnType<typeof fakeGoogle>;

async function setup(provided: ProvidedClient | null = OPERATOR) {
  const google = fakeGoogle();
  const base = await ownerContext();
  const ctx = { ...base, tools: createMcpConnector({ appUrl: APP, fetch: google.fetch, ...(provided ? { providedClients: { google: provided } } : {}) }) };
  const installed = await call(router.tools.installFromCatalog, { catalogId: "gmail", settings: {} }, { context: ctx });
  if (!("tool" in installed)) throw new Error("expected a tool");
  return { google, ctx, id: installed.tool.id, view: installed.tool };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const sealedState = async ({ ctx, id }: Pick<Setup, "ctx" | "id">) => {
  const [row] = await ctx.db.select().from(tools).where(eq(tools.id, id));
  return { row: row!, state: openState(ctx.secrets, id, row!.oauthSealed) };
};

/** Connect, the browser at Google, the callback. */
async function connect(s: Pick<Setup, "ctx" | "id" | "google">, client?: typeof OWN | null) {
  const { url } = await call(router.tools.authorize, { id: s.id, ...(client !== undefined ? { client } : {}) }, { context: s.ctx });
  return { url: new URL(url), done: await finishToolAuthorization(s.ctx, s.ctx.ownerId, s.google.signIn(url)) };
}

/** Where a secret went: the address of every request that carried it. */
const carried = (google: Google, secret: string) =>
  google.seen
    .filter(
      (r) =>
        r.body.includes(secret) ||
        (r.authorization &&
          Buffer.from(r.authorization.replace(/^Basic /, ""), "base64")
            .toString()
            .includes(secret)),
    )
    .map((r) => r.url);

let warned: ReturnType<typeof vi.spyOn>[] = [];
afterEach(() => {
  // Nothing the console printed during a test holds a secret of the install's client.
  const printed = JSON.stringify(warned.map((spy) => spy.mock.calls));
  for (const spy of warned) spy.mockRestore();
  warned = [];
  for (const secret of [OPERATOR.client_secret, OTHER.client_secret]) expect(printed).not.toContain(secret);
});
const watchConsole = () => (warned = (["log", "warn", "error", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined)));

test("the binding: each Google entry at its own address, exactly, and nothing else", () => {
  const google = CATALOG.filter((e) => e.kind === "http" && e.oauth?.client === "google");
  expect(google.map((e) => e.id).sort()).toEqual(["gmail", "google-calendar", "google-docs", "google-drive", "google-sheets"]);
  for (const e of google) if (e.kind === "http") expect(providedClass({ catalogId: e.id, url: e.url })).toBe("google");
  expect(providedClass({ catalogId: "google-calendar", url: GMAIL_URL })).toBeUndefined();
  for (const e of CATALOG) if (e.kind === "http" && e.oauth?.client !== "google") expect(providedClass({ catalogId: e.id, url: e.url })).not.toBe("google");
});

test("every vendor's client is offered to that vendor's entries alone, and each goes to an https issuer", () => {
  const vendors = Object.keys(PROVIDED_CLIENTS) as (keyof typeof PROVIDED_CLIENTS)[];
  const clients = Object.fromEntries(vendors.map((v) => [v, { client_id: `${v}-id`, client_secret: `${v}-secret` }]));
  for (const v of vendors) {
    expect(new URL(PROVIDED_CLIENTS[v].issuer).protocol).toBe("https:");
    const entries = CATALOG.filter((e) => e.kind === "http" && e.oauth?.client === v);
    expect(entries.length, v).toBeGreaterThan(0);
    for (const e of entries) {
      const tool = { catalogId: e.id, url: e.kind === "http" ? e.url : null };
      expect(createMcpConnector({ providedClients: { [v]: clients[v] } }).providesClient!(tool), e.id).toBe(true);
      // Every other vendor's client, and a moved or look-alike address, get none.
      const others = Object.fromEntries(Object.entries(clients).filter(([k]) => k !== v));
      expect(createMcpConnector({ providedClients: others }).providesClient!(tool), e.id).toBe(false);
      for (const url of [`${tool.url}?x=1`, tool.url!.replace("://", "://evil.example/"), tool.url!.replace(/^(https:\/\/[^/]+)/, "$1.evil.example")])
        expect(createMcpConnector({ providedClients: clients }).providesClient!({ ...tool, url }), `${e.id} ${url}`).toBe(false);
    }
  }
});

test("the binding: the catalog's Gmail entry at Google's address, exactly, and nothing else", () => {
  expect(GMAIL_URL).toBe("https://gmailmcp.googleapis.com/mcp/v1");
  expect(GOOGLE_ISSUER).toBe("https://accounts.google.com");
  expect(providedClass({ catalogId: "gmail", url: GMAIL_URL })).toBe("google");
  for (const tool of [
    { catalogId: null, url: GMAIL_URL },
    { catalogId: "gmail-runner", url: GMAIL_URL },
    { catalogId: "gmail", url: LOOKALIKE },
    { catalogId: "gmail", url: `${GMAIL_URL}?x=1` },
    { catalogId: "gmail", url: "http://gmailmcp.googleapis.com/mcp/v1" },
    { catalogId: "gmail", url: null },
  ])
    expect(providedClass(tool)).toBeUndefined();
});

test("with the install's client, Gmail connects without one entered; its secret goes to Google's token endpoint alone, and nowhere a workspace reads", async () => {
  watchConsole();
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const s = await setup();
  // A workspace learns only that a client is provided.
  expect(s.view).toMatchObject({ providedClient: true, enteredClientId: null });
  const { url, done } = await connect(s);
  expect(url.origin + url.pathname).toBe(`${GOOGLE_ISSUER}/o/oauth2/v2/auth`);
  expect(url.searchParams.get("client_id")).toBe(OPERATOR.client_id);
  expect(done).toEqual({ toolId: s.id, ok: true });
  const view = await call(router.tools.get, { id: s.id }, { context: s.ctx });
  expect(view).toMatchObject({ oauthStatus: "connected", providedClient: true, enteredClientId: null, actions: [{ name: "search_threads" }] });
  const listed = JSON.stringify(await call(router.tools.list, {}, { context: s.ctx }));
  for (const shown of [JSON.stringify(view), listed]) {
    expect(shown).not.toContain(OPERATOR.client_secret);
    expect(shown).not.toContain(OPERATOR.client_id);
  }
  // The tokens record the client that got them; the client itself is never kept in the tool's state.
  const { row, state } = await sealedState(s);
  expect(state.provided).toBe(OPERATOR.client_id);
  expect(state.entered).toBeUndefined();
  expect(JSON.stringify(state)).not.toContain(OPERATOR.client_secret);
  expect(JSON.stringify(row)).not.toContain(OPERATOR.client_secret);
  expect(row.oauthClientId).toBeNull();
  // Refreshes use it, at Google's token endpoint.
  s.google.expire();
  await call(router.tools.refresh, { id: s.id }, { context: s.ctx });
  expect((await sealedState(s)).row).toMatchObject({ oauthStatus: "connected", actionsError: null });
  expect(carried(s.google, OPERATOR.client_secret)).toEqual([TOKEN_ENDPOINT, TOKEN_ENDPOINT]);
  // Redacted as the other OAuth secrets are: telemetry drops it, and so does what the server sends back.
  expect(isOpenedSecret(OPERATOR.client_secret)).toBe(true);
  expect(await t.all()).not.toContain(OPERATOR.client_secret);
});

test("a client the workspace enters wins over the install's, and the install's is never sent", async () => {
  const s = await setup();
  const { url, done } = await connect(s, OWN);
  expect(url.searchParams.get("client_id")).toBe(OWN.clientId);
  expect(done).toEqual({ toolId: s.id, ok: true });
  const { state } = await sealedState(s);
  expect(state.provided).toBeUndefined();
  s.google.expire();
  await call(router.tools.refresh, { id: s.id }, { context: s.ctx });
  expect(carried(s.google, OWN.clientSecret)).toEqual([TOKEN_ENDPOINT, TOKEN_ENDPOINT]);
  expect(carried(s.google, OPERATOR.client_secret)).toEqual([]);
  expect(s.google.seen.some((r) => r.url.includes(OPERATOR.client_id) || r.body.includes(OPERATOR.client_id))).toBe(false);
});

test("switching between the workspace's client and the install's ends the sign-in: it asks to connect again", async () => {
  const s = await setup();
  await connect(s, OWN);
  // Clearing its own client goes back to the install's, and ends what was had with the last one.
  const { url } = await call(router.tools.authorize, { id: s.id, client: null }, { context: s.ctx });
  expect(new URL(url).searchParams.get("client_id")).toBe(OPERATOR.client_id);
  const { row, state } = await sealedState(s);
  expect(row.oauthStatus).toBe("authorize");
  expect(state.issuers).toEqual({});
  expect(await finishToolAuthorization(s.ctx, s.ctx.ownerId, s.google.signIn(url))).toEqual({ toolId: s.id, ok: true });
  expect((await sealedState(s)).state.provided).toBe(OPERATOR.client_id);
});

test.each([
  ["changed", OTHER],
  ["removed", undefined],
])("the install's client %s between sign-in and refresh: the tool asks to re-authorize, and no secret is sent", async (_, next) => {
  const s = await setup();
  await connect(s);
  const before = s.google.seen.length;
  const ctx = { ...s.ctx, tools: createMcpConnector({ appUrl: APP, fetch: s.google.fetch, ...(next ? { providedClients: { google: next } } : {}) }) };
  s.google.expire();
  await call(router.tools.refresh, { id: s.id }, { context: ctx });
  expect((await sealedState(s)).row.oauthStatus).toBe("reauthorize");
  expect(s.google.seen.slice(before).filter((r) => r.url === TOKEN_ENDPOINT)).toEqual([]);
  // Re-authorizing signs in with the client set now.
  if (next) {
    const { url, done } = await connect({ ...s, ctx });
    expect(url.searchParams.get("client_id")).toBe(next.client_id);
    expect(done.ok).toBe(true);
    expect((await sealedState(s)).state.provided).toBe(next.client_id);
  }
});

test("the install's client changed while a sign-in is under way: its callback sends no code and no secret", async () => {
  const s = await setup();
  const { url } = await call(router.tools.authorize, { id: s.id }, { context: s.ctx });
  const ctx = { ...s.ctx, tools: createMcpConnector({ appUrl: APP, fetch: s.google.fetch, providedClients: { google: OTHER } }) };
  expect(await finishToolAuthorization(ctx, ctx.ownerId, s.google.signIn(url))).toMatchObject({ ok: false });
  expect(s.google.seen.filter((r) => r.url === TOKEN_ENDPOINT)).toEqual([]);
});

test("a Gmail server naming another authorization server never gets the install's client", async () => {
  const s = await setup();
  s.google.state.names = "https://evil.example";
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow(/supports neither client metadata documents nor registration/);
  const toEvil = s.google.seen.filter((r) => new URL(r.url).origin === "https://evil.example");
  expect(toEvil.length).toBeGreaterThan(0);
  expect(JSON.stringify(s.google.seen)).not.toContain(OPERATOR.client_id);
  expect(carried(s.google, OPERATOR.client_secret)).toEqual([]);
});

test("a look-alike address, or a custom tool at Google's address, signs in without the install's client", async () => {
  const s = await setup();
  await call(router.tools.update, { id: s.id, url: LOOKALIKE }, { context: s.ctx });
  expect(await call(router.tools.get, { id: s.id }, { context: s.ctx })).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow(/supports neither client metadata documents nor registration/);
  const custom = await call(
    router.tools.create,
    { name: "Mail", url: GMAIL_URL, transport: "streamable-http", headers: {}, auth: "oauth" },
    { context: s.ctx },
  );
  expect(custom).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: custom.id }, { context: s.ctx })).rejects.toThrow(
    /supports neither client metadata documents nor registration/,
  );
  expect(JSON.stringify(s.google.seen)).not.toContain(OPERATOR.client_id);
  expect(carried(s.google, OPERATOR.client_secret)).toEqual([]);
});

test("without the setting, nothing changes: Gmail asks for a client", async () => {
  const s = await setup(null);
  expect(s.view).toMatchObject({ providedClient: false });
  await expect(call(router.tools.authorize, { id: s.id }, { context: s.ctx })).rejects.toThrow(/supports neither client metadata documents nor registration/);
});

test("a sign-in Google refuses with the install's client says so, and how to use one's own", async () => {
  const s = await setup();
  const { url } = await call(router.tools.authorize, { id: s.id }, { context: s.ctx });
  const back = new URLSearchParams({ error: "access_denied", state: new URL(url).searchParams.get("state")! });
  expect(await finishToolAuthorization(s.ctx, s.ctx.ownerId, back)).toEqual({ toolId: s.id, ok: false });
  const { row } = await sealedState(s);
  expect(storedText(row.actionsError!)).toMatchObject({ key: "tools.fail.providedClientRefused" });
  // With the workspace's own client, the usual words.
  const own = await call(router.tools.authorize, { id: s.id, client: OWN }, { context: s.ctx });
  const refused = new URLSearchParams({ error: "access_denied", state: new URL(own.url).searchParams.get("state")! });
  await finishToolAuthorization(s.ctx, s.ctx.ownerId, refused);
  expect(storedText((await sealedState(s)).row.actionsError!)).toMatchObject({ key: "tools.fail.signInRefused" });
});

test("a private Gmail account signed in to again is told apart by its mailbox's address, asked of Gmail once per sign-in, with no scope more, and kept sealed", async () => {
  const sent = await captureTelemetry();
  const { google, ctx, id } = await setup();
  const connectMine = async () => {
    const { url, toolId } = await call(router.tools.connect, { id, account: "private" }, { context: ctx });
    expect(new URL(url).searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose");
    expect(await finishToolAuthorization(ctx, ctx.ownerId, google.signIn(url))).toMatchObject({ ok: true });
    const [own] = await ctx.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, toolId));
    return { toolId, own: own!, view: await call(router.tools.get, { id: toolId }, { context: ctx }) };
  };
  const asked = () => google.seen.filter((r) => r.url === PROFILE).length;
  const again = async (mailbox: string | number) => {
    google.state.mailbox = mailbox;
    await ctx.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
    const { own, view } = await connectMine();
    return [own.id, view.mine?.renewed];
  };
  const first = await connectMine();
  expect(asked()).toBe(1);
  // A refresh asks nothing.
  google.expire();
  await call(router.tools.refresh, { id: first.toolId }, { context: ctx });
  expect(asked()).toBe(1);
  expect(await again("ada@example.com")).toEqual([first.own.id, "kept"]);
  const [other, said] = await again("eve@example.com");
  expect([other === first.own.id, said]).toEqual([false, "ended"]);
  // Gmail's API turned off in the client's project: the sign-in works, and the account can't be told.
  const [unknown, unsaid] = await again(403);
  expect([unknown === other, unsaid]).toEqual([false, "ended"]);

  const { own, view } = await connectMine();
  const shown = JSON.stringify([own, view, await ctx.db.select().from(audit), await sent.all()]);
  expect(shown).not.toMatch(/ada@example|eve@example|secret detail/);
  const counted = (await sent.metrics()).filter((m) => m.name === "dispand.tool.oauth" && m.attributes["dispand.oauth.step"] === "account");
  expect(new Set(counted.map((m) => m.attributes["dispand.result"]))).toEqual(new Set(["ok", "unknown"]));
});

test("a shared Gmail account's address is never asked for", async () => {
  const s = await setup();
  await connect(s);
  expect(s.google.seen.filter((r) => r.url === PROFILE)).toEqual([]);
});
