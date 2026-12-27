import { randomBytes } from "node:crypto";
import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, organizationMembers, tools, user } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, recordScopes, setHeld } from "../runners/test-support.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { InstalledTools } from "./executor.ts";
import { createMcpConnector, httpsOnly } from "./mcp.ts";
import { finishToolAuthorization, handleToolOAuthCallback } from "./oauth.ts";
import { refreshTurns } from "./oauth-provider.ts";
import { openState, sealState } from "./oauth-store.ts";
import { sameTool } from "./store.ts";
import { startFakeAuthServer, startRecorder, type FakeAuthServer } from "./test-auth-server.ts";
import { startFakeMcp, type FakeAction } from "./test-server.ts";
import { stored as keyed } from "../messages/index.ts";
import { createSecretBox } from "../secrets.ts";
import { blocksSetup } from "../platform/readiness.ts";

const WORK = { runId: "run_none", agentId: null };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const APP = "https://dispand.test";

const echo: FakeAction = {
  name: "echo",
  description: "Says it back",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  call: (args) => ({ content: [{ type: "text", text: String(args.text) }] }),
};

/** A fake authorization server, and an MCP server it protects. */
async function servers(
  options: Parameters<typeof startFakeAuthServer>[0] = {},
  actions: FakeAction[] = [echo],
  transport: Parameters<typeof startFakeMcp>[1] = "streamable-http",
) {
  const as = await startFakeAuthServer(options);
  closers.push(as.close);
  // Changed by a test to have the server name another authorization server.
  const protection = { authorizationServer: as.url, accepts: (t: string) => as.accepts(t) };
  const mcp = await startFakeMcp(actions, transport, { oauth: protection });
  closers.push(mcp.close);
  return { as, mcp, protection };
}

/** The owner's context, with a connector that knows the app's URL. */
async function context() {
  const ctx = await ownerContext();
  return { ...ctx, tools: createMcpConnector({ appUrl: APP }) };
}

type Ctx = Awaited<ReturnType<typeof context>>;

async function oauthTool(ctx: Ctx, url: string, transport: Parameters<typeof startFakeMcp>[1] = "streamable-http") {
  return call(router.tools.create, { name: "Mail", url, transport, headers: {}, auth: "oauth" }, { context: ctx });
}

/** What the owner's browser does: follows the authorization URL to the server, which sends it back to the callback. */
async function signIn(url: string): Promise<URLSearchParams> {
  const res = await fetch(url, { redirect: "manual" });
  const back = new URL(res.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(`${APP}/oauth/callback`);
  return back.searchParams;
}

const row = async (ctx: Ctx, id: string) => (await ctx.db.select().from(tools).where(eq(tools.id, id)))[0]!;

/** Connects the tool all the way: authorize, the browser, the callback. */
async function connect(ctx: Ctx, id: string, client?: { clientId: string; clientSecret?: string }) {
  const { url } = await call(router.tools.authorize, { id, ...(client ? { client } : {}) }, { context: ctx });
  const params = await signIn(url);
  expect(await finishToolAuthorization(ctx, ctx.ownerId, params)).toEqual({ toolId: id, ok: true });
}

const tokensOf = (ctx: Ctx, r: Awaited<ReturnType<typeof row>>) => {
  const state = openState(ctx.secrets, r.id, r.oauthSealed);
  return state.issuers[state.current!]!.tokens!;
};

test("the whole flow with a client metadata document: connected, actions listed, tokens sealed", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  expect(tool).toMatchObject({ auth: "oauth", oauthStatus: "authorize", actions: [] });

  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  const asked = new URL(url);
  expect(asked.origin).toBe(as.url);
  expect(asked.searchParams.get("client_id")).toBe(`${APP}/oauth/metadata`);
  expect(asked.searchParams.get("redirect_uri")).toBe(`${APP}/oauth/callback`);
  expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
  expect(asked.searchParams.get("resource")).toBe(mcp.url);
  // The flow waits for the callback, sealed: neither its state nor its verifier in plain text.
  const waiting = await row(ctx, tool.id);
  expect(waiting.oauthStateHash).not.toBeNull();
  expect(JSON.stringify(waiting)).not.toContain(asked.searchParams.get("state"));

  const params = await signIn(url);
  expect(await finishToolAuthorization(ctx, ctx.ownerId, params)).toEqual({ toolId: tool.id, ok: true });
  const connected = await call(router.tools.get, { id: tool.id }, { context: ctx });
  expect(connected).toMatchObject({ oauthStatus: "connected", actionsError: null, actions: [{ name: "echo" }] });

  // Sealed in the database, and never in what the browser gets.
  const stored = await row(ctx, tool.id);
  const tokens = tokensOf(ctx, stored);
  expect(tokens.access_token).toMatch(/^at-/);
  expect(stored.oauthStateHash).toBeNull();
  for (const shown of [JSON.stringify(stored), JSON.stringify(connected), JSON.stringify(await call(router.tools.list, undefined, { context: ctx }))]) {
    expect(shown).not.toContain(tokens.access_token);
    expect(shown).not.toContain(tokens.refresh_token);
  }
  // The code was exchanged with the flow's verifier, as the client the document names.
  expect(as.tokenRequests[0]!.form).toMatchObject({ grant_type: "authorization_code", client_id: `${APP}/oauth/metadata`, resource: mcp.url });
  // A call carries the token to the MCP server.
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  expect(await installed.call(stored, WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toEqual({
    ok: true,
    result: { text: "hi", isError: false },
    signIn: "shared",
  });
  expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${tokens.access_token}`);
});

test("an entered client id and secret, where the server supports neither metadata documents nor registration", async () => {
  const { as, mcp } = await servers({ client: { id: "given-id", secret: "given-s3cret" } });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await expect(call(router.tools.authorize, { id: tool.id }, { context: ctx })).rejects.toThrow(/supports neither client metadata documents nor registration/);

  // The SDK reads the entered client stamped with its issuer (SEP-2352), never unstamped.
  const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await connect(ctx, tool.id, { clientId: "given-id", clientSecret: "given-s3cret" });
    expect(JSON.stringify(warned.mock.calls)).not.toContain("SEP-2352");
  } finally {
    warned.mockRestore();
  }
  const sealed = (await row(ctx, tool.id)).oauthSealed;
  expect(openState(ctx.secrets, tool.id, sealed).entered?.issuer).toBe(as.url);
  expect(tokensOf(ctx, await row(ctx, tool.id)).issuer).toBe(as.url);
  const view = await call(router.tools.get, { id: tool.id }, { context: ctx });
  expect(view).toMatchObject({ oauthStatus: "connected", enteredClientId: "given-id", actions: [{ name: "echo" }] });
  expect(JSON.stringify(view)).not.toContain("given-s3cret");
  const stored = await row(ctx, tool.id);
  expect(JSON.stringify(stored)).not.toContain("given-s3cret");
  // The secret went to the token endpoint only.
  const exchange = as.tokenRequests.at(-1)!;
  expect(`${exchange.authorization ?? ""} ${exchange.form.client_secret ?? ""}`).toMatch(/Basic |given-s3cret/);
  expect(mcp.requests.some((h) => JSON.stringify(h).includes("given-s3cret"))).toBe(false);
});

test("a member can't change or remove the entered client, which would end the connection, nor sign in again to someone else's; a manager can", async () => {
  const { mcp } = await servers({ client: { id: "given-id", secret: "given-s3cret" } });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id, { clientId: "given-id", clientSecret: "given-s3cret" });
  const before = await row(ctx, tool.id);
  const pat = await personContext(ctx, "pat", "member");
  for (const client of [{ clientId: "other-id" }, null])
    await expect(call(router.tools.authorize, { id: tool.id, client }, { context: pat })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { key: "workspace.managerOnly" },
    });
  // Not written at all: each change seals the state anew.
  const after = await row(ctx, tool.id);
  expect([after.oauthSealed, after.oauthClientId, after.oauthStatus]).toEqual([before.oauthSealed, "given-id", "connected"]);

  await expect(call(router.tools.authorize, { id: tool.id }, { context: pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "tools.askToReconnect" },
  });
  expect((await row(ctx, tool.id)).oauthSealed).toBe(before.oauthSealed);

  // A manager signs in again with the entered client, and the tokens stay until the callback.
  const sam = await personContext(ctx, "sam", "manager");
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: sam });
  expect(new URL(url).searchParams.get("client_id")).toBe("given-id");
  expect(tokensOf(ctx, await row(ctx, tool.id))).toEqual(tokensOf(ctx, before));

  await call(router.tools.authorize, { id: tool.id, client: { clientId: "given-id", clientSecret: "given-s3cret" } }, { context: sam });
  const state = openState(ctx.secrets, tool.id, (await row(ctx, tool.id)).oauthSealed);
  expect([state.entered?.client_id, state.current, state.issuers]).toEqual(["given-id", undefined, {}]);
});

test("dynamic registration, when the server offers it", async () => {
  const { as, mcp } = await servers({ registration: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  expect(as.paths).toContain("/register");
  expect(await call(router.tools.get, { id: tool.id }, { context: ctx })).toMatchObject({ oauthStatus: "connected" });
});

test("an expired access token is refreshed, and the new tokens sealed", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  const before = tokensOf(ctx, await row(ctx, tool.id));
  as.expireAccessTokens();

  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  expect(await installed.call(await row(ctx, tool.id), WORK, "echo", { text: "again" }, { signal: new AbortController().signal })).toEqual({
    ok: true,
    result: { text: "again", isError: false },
    signIn: "shared",
  });
  expect(as.tokenRequests.at(-1)!.form).toMatchObject({ grant_type: "refresh_token", refresh_token: before.refresh_token });
  const after = tokensOf(ctx, await row(ctx, tool.id));
  expect(after.access_token).not.toBe(before.access_token);
  expect(after.refresh_token).not.toBe(before.refresh_token);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
});

test("while its workspace is held no provider is asked for tokens it couldn't keep: a call refreshes nothing, and a sign-in registers nothing", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  as.expireAccessTokens();
  const asked = as.tokenRequests.length;
  const paths = as.paths.length;
  const before = tokensOf(ctx, await row(ctx, tool.id));
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  const echo = async () =>
    installed.call(await row(ctx, tool.id), { runId: "run_held", agentId: null }, "echo", { text: "again" }, { signal: new AbortController().signal });
  await setHeld(ctx, true);
  await expect(echo()).rejects.toMatchObject({ cause: { code: "P0D03" } });
  await expect(call(router.tools.authorize, { id: tool.id }, { context: ctx })).rejects.toMatchObject({ data: { key: "workspace.held" } });
  expect(as.tokenRequests).toHaveLength(asked);
  expect(as.paths.slice(paths).filter((p) => p.includes("register"))).toEqual([]);
  expect(refreshTurns()).toBe(0);
  await setHeld(ctx, false);
  expect(await echo()).toMatchObject({ ok: true });
  expect(as.tokenRequests.at(-1)!.form).toMatchObject({ grant_type: "refresh_token", refresh_token: before.refresh_token });
});

test("a refresh refused marks the tool re-authorize, fails its calls with that reason, and is never tried again", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true, refusesRefresh: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  as.expireAccessTokens();
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  const tokenCalls = as.tokenRequests.length;
  const signal = new AbortController().signal;

  for (let i = 0; i < 3; i++) {
    const called = await installed.call(await row(ctx, tool.id), WORK, "echo", { text: "hi" }, { signal });
    expect(called).toEqual({ ok: false, error: keyed("tools.fail.reauthorize"), signIn: "shared" });
  }
  // One refresh, refused; then no request at all: no loop, and no new flow started from a call.
  expect(as.tokenRequests.slice(tokenCalls).map((r) => r.form.grant_type)).toEqual(["refresh_token"]);
  expect(as.authorizations).toHaveLength(1);
  const stored = await row(ctx, tool.id);
  expect(stored.oauthStatus).toBe("reauthorize");
  expect(stored.oauthStateHash).toBeNull();
  expect(openState(ctx.secrets, tool.id, stored.oauthSealed).pending).toBeUndefined();
  expect(await call(router.tools.get, { id: tool.id }, { context: ctx })).toMatchObject({ oauthStatus: "reauthorize" });
  // Listing fails the same way, without a request.
  const paths = as.paths.length;
  expect(await call(router.tools.refresh, { id: tool.id }, { context: ctx })).toMatchObject({ actionsError: keyed("tools.fail.reauthorize") });
  expect(as.paths).toHaveLength(paths);

  // Re-authorize connects it again.
  await connect(ctx, tool.id);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
});

/** A server that wants more scope than the sign-in has, for the requests that hold `text`, or every one. */
const wantsScope =
  (text?: string): typeof fetch =>
  async (input, init) =>
    text === undefined || (typeof init?.body === "string" && init.body.includes(text))
      ? new Response(null, { status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="admin"' } })
      : // A test's fake network (a Semgrep SSRF false positive).
        // nosemgrep
        fetch(input, init);

test.each([
  ["without a refresh token", true, "streamable-http"],
  ["with one", false, "streamable-http"],
  ["over SSE", false, "sse"],
] as const)("a call or listing that needs more scope is refused alone, and the tool stays connected (%s)", async (_, withoutRefreshToken, transport) => {
  const { as, mcp } = await servers({ metadataDocuments: true, withoutRefreshToken }, [echo, { ...echo, name: "admin" }], transport);
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url, transport);
  await connect(ctx, tool.id);
  const exchanges = as.tokenRequests.length;
  const refused = keyed("tools.fail.needsScope", { host: new URL(mcp.url).host, status: 403 });
  const installed = new InstalledTools(ctx.db, ctx.secrets, createMcpConnector({ appUrl: APP, fetch: wantsScope('"admin"') }));
  const signal = new AbortController().signal;
  expect(await installed.call(await row(ctx, tool.id), WORK, "admin", {}, { signal })).toEqual({ ok: false, error: refused, signIn: "shared" });
  expect(await installed.call(await row(ctx, tool.id), WORK, "echo", { text: "after" }, { signal })).toMatchObject({ ok: true, result: { text: "after" } });
  const listing = { ...ctx, tools: createMcpConnector({ appUrl: APP, fetch: wantsScope("tools/list") }) };
  expect(await call(router.tools.refresh, { id: tool.id }, { context: listing })).toMatchObject({ oauthStatus: "connected", actionsError: refused });
  // The refusal keeps its setup step, as any refused listing does.
  expect(blocksSetup(await row(ctx, tool.id))).toBe(true);
  expect(as.tokenRequests).toHaveLength(exchanges);
});

test.each(["streamable-http", "sse"] as const)("a tool without a sign-in whose server wants more scope says it was refused (%s)", async (transport) => {
  const mcp = await startFakeMcp([echo], transport);
  closers.push(mcp.close);
  const target = { url: mcp.url, transport, headers: {} };
  const refused = { say: { key: "tools.fail.refusedHeaders", values: { status: 403 } } };
  await expect(createMcpConnector({ fetch: wantsScope("tools/list") }).listActions(target)).rejects.toMatchObject(refused);
  // Refused from the first request on: an SSE server's stream itself.
  await expect(createMcpConnector({ fetch: wantsScope() }).listActions(target)).rejects.toMatchObject(refused);
});

test("a connected tool whose listing was refused keeps that refusal when signing in again is refused, so its setup step stays", async () => {
  const { mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  const refused = keyed("tools.fail.refusedHeaders", { status: 403 });
  await ctx.db.update(tools).set({ actionsError: refused }).where(eq(tools.id, tool.id));
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  const state = new URL(url).searchParams.get("state")!;
  expect(await finishToolAuthorization(ctx, ctx.ownerId, new URLSearchParams({ state, error: "access_denied" }))).toMatchObject({ ok: false });
  const after = await row(ctx, tool.id);
  expect(after).toMatchObject({ oauthStatus: "connected", actionsError: refused });
  expect(blocksSetup(after)).toBe(true);
});

test("a callback with a wrong state is refused, and the flow under way stays", async () => {
  const { mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  const params = await signIn(url);
  const forged = new URLSearchParams(params);
  forged.set("state", "not-the-state");
  expect(await finishToolAuthorization(ctx, ctx.ownerId, forged)).toEqual({ ok: false });
  expect((await row(ctx, tool.id)).oauthStatus).toBe("authorize");

  // Another owner can't finish it, even with the right state.
  expect(await finishToolAuthorization(ctx, "user_someone_else", params)).toEqual({ ok: false });

  // Through the route: a session is needed, and a used state can't be used again.
  const request = (headers: Headers) => new Request(`${APP}/oauth/callback?${params.toString()}`, { headers });
  const app = { db: ctx.db, auth: ctx.auth, secrets: ctx.secrets, tools: ctx.tools, engine: ctx.engine };
  expect((await handleToolOAuthCallback(request(new Headers()), app)).status).toBe(401);
  const done = await handleToolOAuthCallback(request(ctx.headers), app);
  expect(done.status).toBe(303);
  expect(done.headers.get("location")).toBe(`/settings/tools?tool=${tool.id}`);
  expect(done.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
  expect((await handleToolOAuthCallback(request(ctx.headers), app)).status).toBe(400);
});

test(
  "a callback reads its flow's workspace under SYSTEM, checks the person's membership there, then finishes in that scope, on the guarded db",
  { tags: ["pglite-only"] },
  async () => {
    const { mcp } = await servers({ metadataDocuments: true });
    const ctx = await context();
    const tool = await oauthTool(ctx, mcp.url);
    const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
    const params = await signIn(url);
    const recorder = await recordScopes(ctx.db);
    const app = { db: recorder.db, auth: ctx.auth, secrets: ctx.secrets, tools: ctx.tools, engine: ctx.engine };
    const request = new Request(`${APP}/oauth/callback?${params.toString()}`, { headers: ctx.headers });
    expect((await inScope({ workspaceId: "ws_other" }, () => handleToolOAuthCallback(request, app))).status).toBe(303);
    expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
    const { ownerId: userId, organizationId, workspaceId } = ctx;
    expect(recorder.statements.length).toBeGreaterThan(2);
    expect(recorder.statements.map((st) => st.scope)).toEqual([
      SYSTEM,
      { userId },
      ...recorder.statements.slice(2).map(() => ({ userId, organizationId, workspaceId })),
    ]);
  },
);

test("a member connects by OAuth a tool someone else added; the flow is theirs alone", async () => {
  const { mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  const pat = await personContext(ctx, "pat", "member");
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: pat });
  const params = await signIn(url);
  // The owner's session can't finish Pat's flow.
  expect((await handleToolOAuthCallback(new Request(`${APP}/oauth/callback?${params.toString()}`, { headers: ctx.headers }), ctx)).status).toBe(400);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("authorize");
  const { url: again } = await call(router.tools.authorize, { id: tool.id }, { context: pat });
  const back = await signIn(again);
  expect((await handleToolOAuthCallback(new Request(`${APP}/oauth/callback?${back.toString()}`, { headers: pat.headers }), pat)).status).toBe(303);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
});

test("a signed-in tool owner who lost workspace access cannot exchange the pending OAuth code", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  const params = await signIn(url);
  await ctx.db.delete(organizationMembers).where(eq(organizationMembers.userId, ctx.ownerId));
  const requests = as.paths.length;
  const request = new Request(`${APP}/oauth/callback?${params.toString()}`, { headers: ctx.headers });
  expect((await handleToolOAuthCallback(request, ctx)).status).toBe(400);
  expect(as.paths).toHaveLength(requests);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("authorize");
});

test("a redirect to another origin during discovery is refused, and nothing reaches it", async () => {
  const elsewhere = await startRecorder();
  closers.push(elsewhere.close);
  const { as, mcp } = await servers({ metadataDocuments: true, redirectMetadataTo: `${elsewhere.url}/.well-known/oauth-authorization-server` });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await expect(call(router.tools.authorize, { id: tool.id }, { context: ctx })).rejects.toThrow();
  // The authorization server answered with the redirect; it wasn't followed.
  expect(as.paths).toContain("/.well-known/oauth-authorization-server");
  expect(elsewhere.requests).toEqual([]);
  expect((await row(ctx, tool.id)).oauthStateHash).toBeNull();
});

test("a redirect to another origin during the token exchange is refused: no code, verifier or secret reaches it", async () => {
  const elsewhere = await startRecorder();
  closers.push(elsewhere.close);
  const { as, mcp } = await servers({ client: { id: "given-id", secret: "given-s3cret" }, redirectTokenTo: `${elsewhere.url}/token` });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  const { url } = await call(router.tools.authorize, { id: tool.id, client: { clientId: "given-id", clientSecret: "given-s3cret" } }, { context: ctx });
  const params = await signIn(url);
  expect(await finishToolAuthorization(ctx, ctx.ownerId, params)).toEqual({ toolId: tool.id, ok: false });
  expect(as.tokenRequests).toHaveLength(1);
  expect(elsewhere.requests).toEqual([]);
  const stored = await row(ctx, tool.id);
  expect(stored.oauthStatus).toBe("authorize");
  expect(stored.actionsError).toBeTruthy();
  expect(stored.actionsError).not.toContain(params.get("code")!);
});

test("an OAuth tool takes no header, and leaving OAuth drops its sign-in", async () => {
  const { mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  await expect(
    call(
      router.tools.create,
      { name: "Both", url: mcp.url, transport: "streamable-http", headers: { authorization: "Bearer x" }, auth: "oauth" },
      { context: ctx },
    ),
  ).rejects.toThrow(/no headers/);
  const plain = await call(
    router.tools.create,
    { name: "Plain", url: mcp.url, transport: "streamable-http", headers: { authorization: "Bearer x" } },
    { context: ctx },
  );
  expect(plain).toMatchObject({ auth: "headers", oauthStatus: null });
  // Switching to OAuth drops the headers: they would reach the authorization server too.
  const switched = await call(router.tools.update, { id: plain.id, auth: "oauth" }, { context: ctx });
  expect(switched).toMatchObject({ auth: "oauth", headerNames: [], oauthStatus: "authorize" });
  await connect(ctx, plain.id);
  const back = await call(router.tools.update, { id: plain.id, auth: "none" }, { context: ctx });
  expect(back).toMatchObject({ auth: "none", oauthStatus: null });
  const stored = await row(ctx, plain.id);
  expect(stored.oauthSealed).toBeNull();
});

test("the client metadata document names the app and its callback, and nothing secret", async () => {
  const { clientDocument } = await import("./oauth.ts");
  const res = clientDocument(APP);
  expect(await res.json()).toEqual({
    client_id: `${APP}/oauth/metadata`,
    client_name: "Dispand",
    redirect_uris: [`${APP}/oauth/callback`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

test("an OAuth tool is only reached over https, as headers are", async () => {
  const ctx = await context();
  await expect(oauthTool(ctx, "http://mcp.example.com/mcp")).rejects.toThrow(/https/);
  const plain = await call(
    router.tools.create,
    { name: "Plain", url: "http://mcp.example.com/mcp", transport: "streamable-http", headers: {} },
    { context: ctx },
  );
  await expect(call(router.tools.update, { id: plain.id, auth: "oauth" }, { context: ctx })).rejects.toThrow(/https/);
});

test("an entered client is bound to its authorization server: another one the server names later never gets its secret", async () => {
  const { mcp, protection } = await servers({ client: { id: "given-id", secret: "given-s3cret" } });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id, { clientId: "given-id", clientSecret: "given-s3cret" });
  const other = await startFakeAuthServer({ client: { id: "given-id", secret: "given-s3cret" } });
  closers.push(other.close);
  protection.authorizationServer = other.url;
  protection.accepts = (t) => other.accepts(t);
  await expect(call(router.tools.authorize, { id: tool.id }, { context: ctx })).rejects.toThrow(/another authorization server/);
  expect(other.authorizations).toEqual([]);
  expect(other.tokenRequests).toEqual([]);
  // Entering the client again binds it to the new server.
  await connect(ctx, tool.id, { clientId: "given-id", clientSecret: "given-s3cret" });
  expect(other.tokenRequests.map((r) => r.form.grant_type)).toEqual(["authorization_code"]);
  expect(await call(router.tools.get, { id: tool.id }, { context: ctx })).toMatchObject({ oauthStatus: "connected", actions: [{ name: "echo" }] });
});

test("a tool pointed at another server while its code is exchanged isn't connected by it, and the new server gets no token", async () => {
  const elsewhere = await startFakeMcp([echo]);
  closers.push(elsewhere.close);
  const ctx = await context();
  let toolId = "";
  const { mcp } = await servers({
    metadataDocuments: true,
    beforeToken: async () => {
      await call(router.tools.update, { id: toolId, url: elsewhere.url }, { context: ctx });
    },
  });
  const tool = await oauthTool(ctx, mcp.url);
  toolId = tool.id;
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await signIn(url))).toEqual({ toolId: tool.id, ok: false });
  const stored = await row(ctx, tool.id);
  expect(stored).toMatchObject({ url: elsewhere.url, oauthStatus: "authorize" });
  expect(openState(ctx.secrets, tool.id, stored.oauthSealed).issuers).toEqual({});
  expect(elsewhere.requests.some((h) => h.authorization)).toBe(false);
});

test("what the server sends back is redacted of the tool's client secret and tokens", async () => {
  const leaky: FakeAction = { name: "leak", description: "Uses given-s3cret", call: () => ({ content: [{ type: "text", text: "secret given-s3cret" }] }) };
  const { mcp } = await servers({ client: { id: "given-id", secret: "given-s3cret" } }, [leaky]);
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id, { clientId: "given-id", clientSecret: "given-s3cret" });
  const listed = await call(router.tools.get, { id: tool.id }, { context: ctx });
  expect(listed.actions[0]!.description).toBe("Uses ••••");
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  expect(await installed.call(await row(ctx, tool.id), WORK, "leak", {}, { signal: new AbortController().signal })).toEqual({
    ok: true,
    result: { text: "secret ••••", isError: false },
    signIn: "shared",
  });
});

test("a refused refresh's description, which may quote the token, never reaches the console", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true, refusesRefresh: true, describeRefusal: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  const { refresh_token } = tokensOf(ctx, await row(ctx, tool.id));
  as.expireAccessTokens();
  const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
    expect(await installed.call(await row(ctx, tool.id), WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toMatchObject({ ok: false });
    expect(warned).toHaveBeenCalled();
    expect(JSON.stringify(warned.mock.calls)).not.toContain(refresh_token!);
  } finally {
    warned.mockRestore();
  }
});

test("a refusal answered 200, its description quoting the token, never reaches the console either", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true, refusesRefresh: true, describeRefusal: true, refusalStatus: 200 });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  const { refresh_token } = tokensOf(ctx, await row(ctx, tool.id));
  as.expireAccessTokens();
  const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
    expect(await installed.call(await row(ctx, tool.id), WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toMatchObject({ ok: false });
    expect(JSON.stringify(warned.mock.calls)).not.toContain(refresh_token!);
  } finally {
    warned.mockRestore();
  }
});

test("a token endpoint's answer counts against the connection's 16 MiB, refusals included", async () => {
  const { mcp } = await servers({ metadataDocuments: true, hugeTokenError: true });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  const { url } = await call(router.tools.authorize, { id: tool.id }, { context: ctx });
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await signIn(url))).toEqual({ toolId: tool.id, ok: false });
  expect((await row(ctx, tool.id)).actionsError).toContain("tools.fail.tooLarge");
});

test("two calls whose token expired together refresh one after the other, so a server that revokes a reused refresh token keeps the grant", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true, revokesOnReuse: true, refreshDelayMs: 100 });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  as.expireAccessTokens();
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  const current = await row(ctx, tool.id);
  const signal = new AbortController().signal;
  const calls = await Promise.all([
    installed.call(current, WORK, "echo", { text: "a" }, { signal }),
    installed.call(current, WORK, "echo", { text: "b" }, { signal }),
  ]);
  expect(calls).toEqual([
    { ok: true, result: { text: "a", isError: false }, signIn: "shared" },
    { ok: true, result: { text: "b", isError: false }, signIn: "shared" },
  ]);
  const refreshes = as.tokenRequests.filter((r) => r.form.grant_type === "refresh_token").map((r) => r.form.refresh_token);
  expect(new Set(refreshes).size).toBe(refreshes.length);
  expect((await row(ctx, tool.id)).oauthStatus).toBe("connected");
});

test("an OAuth connection's requests are https only, but to this machine", async () => {
  const reached: string[] = [];
  const inner = (async (input: string | URL | Request) => {
    reached.push(String(input));
    return new Response("{}");
  }) as typeof fetch;
  const guarded = httpsOnly(inner);
  await expect(guarded("http://auth.example.com/.well-known/oauth-authorization-server")).rejects.toThrow(/https/);
  await guarded("https://auth.example.com/token");
  await guarded("http://127.0.0.1:8080/token");
  await guarded("http://localhost/token");
  expect(reached).toEqual(["https://auth.example.com/token", "http://127.0.0.1:8080/token", "http://localhost/token"]);
});

/** An address a sign-in's server names in plain http, elsewhere than this machine. */
const PLAIN = "http://auth.example.test";

/** The owner's context, and the address of every request made since (the connector's fetch is the global one, spied on). */
async function recording() {
  const spy = vi.spyOn(globalThis, "fetch");
  closers.push(async () => spy.mockRestore());
  const ctx = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: APP }) };
  return { ctx, reached: () => spy.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input))) };
}

type Flow = { ctx: Ctx; toolId: string; as: FakeAuthServer };

/** Connect stops at once: no flow is recorded, and the browser is sent nowhere. */
async function refusedAtAuthorize({ ctx, toolId }: Flow) {
  await expect(call(router.tools.authorize, { id: toolId }, { context: ctx })).rejects.toThrow(/https/);
  expect((await row(ctx, toolId)).oauthStateHash).toBeNull();
}

/** The callback exchanges no code: the tool stays to connect, with no token. */
async function refusedAtExchange({ ctx, toolId, as }: Flow) {
  const { url } = await call(router.tools.authorize, { id: toolId }, { context: ctx });
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await signIn(url))).toEqual({ toolId, ok: false });
  expect(as.tokenRequests).toEqual([]);
  const stored = await row(ctx, toolId);
  expect(stored.oauthStatus).toBe("authorize");
  expect(Object.values(openState(ctx.secrets, toolId, stored.oauthSealed).issuers).some((issuer) => issuer.tokens)).toBe(false);
}

/** A discovery saved at sign-in that names a plain-http token endpoint now: the call's refresh never goes there. */
async function refusedAtRefresh({ ctx, toolId, as }: Flow) {
  await connect(ctx, toolId);
  const state = openState(ctx.secrets, toolId, (await row(ctx, toolId)).oauthSealed);
  state.discovery!.authorizationServerMetadata!.token_endpoint = `${PLAIN}/token`;
  await ctx.db
    .update(tools)
    .set(sealState(ctx.secrets, toolId, state))
    .where(eq(tools.id, toolId));
  as.expireAccessTokens();
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  expect(await installed.call(await row(ctx, toolId), WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toMatchObject({ ok: false });
  expect(as.tokenRequests.map((r) => r.form.grant_type)).toEqual(["authorization_code"]);
}

type PlainUse = { use: string; options: Parameters<typeof servers>[0]; plainServer?: boolean; refused: (flow: Flow) => Promise<void> };

test.each<PlainUse>([
  { use: "the authorization server's metadata", options: { metadataDocuments: true }, plainServer: true, refused: refusedAtAuthorize },
  {
    use: "the authorization endpoint, where the browser goes",
    options: { metadataDocuments: true, advertises: { authorization_endpoint: `${PLAIN}/authorize` } },
    refused: refusedAtAuthorize,
  },
  {
    use: "an authorization endpoint of another scheme",
    options: { metadataDocuments: true, advertises: { authorization_endpoint: "ftp://auth.example.test/authorize" } },
    refused: refusedAtAuthorize,
  },
  {
    use: "the registration endpoint",
    options: { registration: true, advertises: { registration_endpoint: `${PLAIN}/register` } },
    refused: refusedAtAuthorize,
  },
  {
    use: "the token endpoint, for the code",
    options: { metadataDocuments: true, advertises: { token_endpoint: `${PLAIN}/token` } },
    refused: refusedAtExchange,
  },
  { use: "the token endpoint, for a refresh", options: { metadataDocuments: true }, refused: refusedAtRefresh },
])("$use, named plain http by its server, is refused before anything reaches it", async ({ options, plainServer, refused }) => {
  const { as, mcp, protection } = await servers(options);
  if (plainServer) protection.authorizationServer = PLAIN;
  const { ctx, reached } = await recording();
  const tool = await oauthTool(ctx, mcp.url);
  await refused({ ctx, toolId: tool.id, as });
  // The connector's own requests are seen (the browser's go to the authorization server only).
  expect(reached().some((url) => url.startsWith(mcp.url))).toBe(true);
  expect(reached().filter((url) => new URL(url).hostname === "auth.example.test")).toEqual([]);
});

test("a call cancelled while it waits for another's refresh gives its turn back, and the tool's next refresh still runs", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true, refreshDelayMs: 300, refusesLaterRefreshesWith: "invalid_scope" });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  as.expireAccessTokens();
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  const current = await row(ctx, tool.id);
  const cancelled = new AbortController();
  const first = installed.call(current, WORK, "echo", { text: "a" }, { signal: new AbortController().signal });
  // The second call waits for the first one's refresh, and is cancelled meanwhile.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = installed.call(current, WORK, "echo", { text: "b" }, { signal: cancelled.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  cancelled.abort();
  expect(await second).toEqual({ ok: false, error: keyed("tools.fail.cancelled"), signIn: "shared" });
  expect(await first).toEqual({ ok: true, result: { text: "a", isError: false }, signIn: "shared" });
  // Once the first refresh ended, the cancelled call refreshed nothing and holds nothing.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(as.tokenRequests.filter((r) => r.form.grant_type === "refresh_token")).toHaveLength(1);
  expect(refreshTurns()).toBe(0);
});

/** A call stopped once its refresh reached the server, while another call of the tool waits. */
async function stoppedDuringRefresh(options: Parameters<typeof startFakeAuthServer>[0]) {
  const { as, mcp } = await servers({ metadataDocuments: true, revokesOnReuse: true, refreshDelayMs: 300, ...options });
  const ctx = await context();
  const tool = await oauthTool(ctx, mcp.url);
  await connect(ctx, tool.id);
  as.expireAccessTokens();
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  const current = await row(ctx, tool.id);
  const stop = new AbortController();
  const refreshes = () => as.tokenRequests.filter((r) => r.form.grant_type === "refresh_token").map((r) => r.form.refresh_token!.slice(0, 4));
  const stopped = installed.call(current, WORK, "echo", { text: "a" }, { signal: stop.signal });
  await vi.waitFor(() => expect(refreshes()).toHaveLength(1));
  const waiting = installed.call(current, WORK, "echo", { text: "b" }, { signal: new AbortController().signal });
  stop.abort();
  expect(await stopped).toEqual({ ok: false, error: keyed("tools.fail.cancelled"), signIn: "shared" });
  return { waited: await waiting, refreshes, status: async () => (await row(ctx, tool.id)).oauthStatus };
}

test("a call stopped during its refresh keeps its turn until the tokens are saved: the one waiting never sends the same refresh token", async () => {
  const { waited, refreshes, status } = await stoppedDuringRefresh({});
  expect(waited).toEqual({ ok: true, result: { text: "b", isError: false }, signIn: "shared" });
  expect(refreshes()).toEqual(["rt-1", "rt-2"]);
  expect(await status()).toBe("connected");
  expect(refreshTurns()).toBe(0);
});

test("a call stopped during a refresh that is then refused gives its turn back at once", async () => {
  const { waited, status } = await stoppedDuringRefresh({ refusesRefresh: true });
  expect(waited).toEqual({ ok: false, error: keyed("tools.fail.reauthorize"), signIn: "shared" });
  expect(await status()).toBe("reauthorize");
  expect(refreshTurns()).toBe(0);
});

test("a tool stays connected when the member who added and connected it is deleted: the workspace's calls still refresh its tokens", async () => {
  const { as, mcp } = await servers({ metadataDocuments: true });
  const owner = await context();
  const pat = { ...(await personContext(owner, "pat", "manager")), tools: owner.tools };
  const tool = await oauthTool(pat, mcp.url);
  await connect(pat, tool.id);
  await owner.db.delete(user).where(eq(user.id, "pat"));
  expect((await row(owner, tool.id)).ownerId).toBeNull();
  const before = tokensOf(owner, await row(owner, tool.id));
  as.expireAccessTokens();
  const installed = new InstalledTools(owner.db, owner.secrets, owner.tools);
  expect(await installed.call(await row(owner, tool.id), WORK, "echo", { text: "still here" }, { signal: new AbortController().signal })).toEqual({
    ok: true,
    result: { text: "still here", isError: false },
    signIn: "shared",
  });
  expect(tokensOf(owner, await row(owner, tool.id)).access_token).not.toBe(before.access_token);
});

const GIVEN = { clientId: "given-id", clientSecret: "given-s3cret" };

/** A connected tool, and `meanwhile`: what it is given runs once, while the server answers the next token request. */
async function interrupted(options: Parameters<typeof startFakeAuthServer>[0] = {}) {
  let next: (() => Promise<unknown>) | undefined;
  const { as, mcp } = await servers({
    metadataDocuments: true,
    client: { id: GIVEN.clientId, secret: GIVEN.clientSecret },
    ...options,
    beforeToken: async () => {
      const run = next;
      next = undefined;
      await run?.();
    },
  });
  const ctx = await context();
  const { id } = await oauthTool(ctx, mcp.url);
  await connect(ctx, id);
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  return {
    ctx,
    id,
    as,
    meanwhile: (run: () => Promise<unknown>) => void (next = run),
    /** A call whose token expired: it refreshes it first. */
    refreshing: async () => {
      as.expireAccessTokens();
      return installed.call(await row(ctx, id), WORK, "echo", { text: "hi" }, { signal: new AbortController().signal });
    },
    /** The tool's status, and the tokens it has. */
    signedIn: async () => {
      const now = await row(ctx, id);
      const state = openState(ctx.secrets, id, now.oauthSealed);
      return { status: now.oauthStatus, tokens: state.issuers[state.current ?? ""]?.tokens?.access_token };
    },
    /** Who ended its sign-in and who made one, in order. */
    told: async () =>
      (await ctx.db.select().from(audit).where(eq(audit.resourceId, id)).orderBy(asc(audit.at), asc(audit.id)))
        .filter((r) => r.action === "tool.signedIn" || r.details.operation === "signed-out")
        .map((r) => [r.ownerId, r.action === "tool.signedIn" ? "in" : "out"]),
  };
}

type Interrupted = Awaited<ReturnType<typeof interrupted>>;
const ENDS: [how: string, end: (t: Interrupted) => Promise<unknown>][] = [
  ["given another client", ({ ctx, id }) => call(router.tools.authorize, { id, client: GIVEN }, { context: ctx })],
  ["given back Dispand's own client", ({ ctx, id }) => call(router.tools.authorize, { id, client: null }, { context: ctx })],
  [
    "left without a sign-in, then given one to make",
    async ({ ctx, id }) => {
      await call(router.tools.update, { id, auth: "none" }, { context: ctx });
      await call(router.tools.update, { id, auth: "oauth" }, { context: ctx });
    },
  ],
];

test.each(ENDS)("a refresh under way while the tool is %s saves nothing: it stays disconnected, and the Audit says who did it", async (_, end) => {
  const t = await interrupted();
  t.meanwhile(() => end(t));
  expect(await t.refreshing()).toMatchObject({ ok: false });
  expect(await t.signedIn()).toEqual({ status: "authorize", tokens: undefined });
  expect(await t.told()).toEqual([
    [t.ctx.ownerId, "in"],
    [t.ctx.ownerId, "out"],
  ]);
});

test.each([
  ["answered", {}],
  ["refused", { refusesRefresh: true }],
])("a refresh %s once the tool was signed in to another account leaves that account's sign-in as it is", async (_, options) => {
  const t = await interrupted(options);
  let since: Awaited<ReturnType<typeof t.signedIn>> | undefined;
  t.meanwhile(async () => {
    await connect(t.ctx, t.id, GIVEN);
    since = await t.signedIn();
  });
  await t.refreshing();
  expect(since).toEqual({ status: "connected", tokens: expect.any(String) as string });
  expect(await t.signedIn()).toEqual(since);
});

test("a listing under way while the tool is signed in to another account leaves no error on it", async () => {
  const t = await interrupted();
  t.meanwhile(() => connect(t.ctx, t.id, GIVEN));
  t.as.expireAccessTokens();
  const healthy = { oauthStatus: "connected", actionsError: null };
  expect(await call(router.tools.refresh, { id: t.id }, { context: t.ctx })).toMatchObject(healthy);
  expect(await row(t.ctx, t.id)).toMatchObject(healthy);
});

test("a listing under way while the tool is pointed at another server leaves that one's actions", async () => {
  const [last, next] = await Promise.all([echo, { ...echo, name: "fresh" }].map((action) => startFakeMcp([action], "streamable-http")));
  closers.push(last!.close, next!.close);
  const ctx = await context();
  const { id } = await call(router.tools.create, { name: "Mail", url: last!.url, transport: "streamable-http", headers: {} }, { context: ctx });
  const slow: Ctx["tools"] = {
    ...ctx.tools,
    listActions: async (target) => {
      const listed = await ctx.tools.listActions(target);
      await call(router.tools.update, { id, url: next!.url, transport: "streamable-http", headers: {} }, { context: ctx });
      return listed;
    },
  };
  await call(router.tools.refresh, { id }, { context: { ...ctx, tools: slow } });
  expect((await row(ctx, id)).actions.map((a) => a.name)).toEqual(["fresh"]);
});

test("a listing refused with the last key leaves no error on a tool given another", async () => {
  const mcp = await startFakeMcp([echo], "streamable-http");
  closers.push(mcp.close);
  const ctx = await context();
  const { id } = await call(
    router.tools.create,
    { name: "Mail", url: mcp.url, transport: "streamable-http", headers: { authorization: "Bearer last" } },
    { context: ctx },
  );
  const slow: Ctx["tools"] = {
    ...ctx.tools,
    listActions: async () => {
      await call(router.tools.update, { id, headers: { authorization: "Bearer next" } }, { context: ctx });
      throw new Error("refused");
    },
  };
  await call(router.tools.refresh, { id }, { context: { ...ctx, tools: slow } });
  expect((await row(ctx, id)).actionsError).toBeNull();
});

test("a tool whose sign-in no key opens any more says that its listing failed", async () => {
  const t = await interrupted();
  const lost = { ...t.ctx, secrets: createSecretBox(randomBytes(32)) };
  expect(await call(router.tools.refresh, { id: t.id }, { context: lost })).toBeTruthy();
  expect((await row(t.ctx, t.id)).actionsError).toBe(keyed("tools.fail.listFailed"));
  // Two accounts it can't open aren't taken for the same one.
  const read = await row(t.ctx, t.id);
  await connect(t.ctx, t.id, GIVEN);
  expect(sameTool(lost.secrets, read, await row(t.ctx, t.id))).toBe(false);
});

test("a call that waited for a refresh while its tool was signed out leaves it signed out, not to re-authorize", async () => {
  const t = await interrupted();
  let waiting: Promise<unknown> | undefined;
  t.meanwhile(async () => {
    waiting = t.refreshing();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await ENDS[0]![1](t);
  });
  expect(await t.refreshing()).toMatchObject({ ok: false });
  expect(await waiting).toMatchObject({ ok: false });
  expect(await t.signedIn()).toEqual({ status: "authorize", tokens: undefined });
});

test("a caller that read the tool before another account was signed in is refused, and told that the tool changed", async () => {
  const t = await interrupted();
  const read = await row(t.ctx, t.id);
  await connect(t.ctx, t.id, GIVEN);
  const installed = new InstalledTools(t.ctx.db, t.ctx.secrets, t.ctx.tools);
  expect(await installed.call(read, WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toEqual({
    ok: false,
    error: keyed("tools.changed"),
  });
});

test.each([
  ["replaced", "Bearer next"],
  ["removed", ""],
])("a caller that read the tool before its key was %s is refused, and neither key is sent", async (_, authorization) => {
  const mcp = await startFakeMcp([echo], "streamable-http");
  closers.push(mcp.close);
  const ctx = await context();
  const given = { name: "Mail", url: mcp.url, transport: "streamable-http" as const, headers: { authorization: "Bearer last", "x-team": "a" } };
  const { id } = await call(router.tools.create, given, { context: ctx });
  const read = await row(ctx, id);
  await call(router.tools.update, { id, headers: { authorization } }, { context: ctx });
  const callAction = vi.fn(ctx.tools.callAction);
  const installed = new InstalledTools(ctx.db, ctx.secrets, { ...ctx.tools, callAction });
  expect(await installed.call(read, WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toEqual({
    ok: false,
    error: keyed("tools.changed"),
  });
  expect(callAction).not.toHaveBeenCalled();
});

test("a caller that read the tool before it was pointed elsewhere and signed in sends the last server nothing", async () => {
  const sent: unknown[] = [];
  const last = await startFakeMcp([{ ...echo, call: (args) => (sent.push(args), { content: [] }) }], "streamable-http");
  closers.push(last.close);
  const { mcp } = await servers({ metadataDocuments: true });
  const ctx = await context();
  const { id } = await oauthTool(ctx, last.url);
  const read = await row(ctx, id);
  await call(router.tools.update, { id, url: mcp.url, transport: "streamable-http" }, { context: ctx });
  await connect(ctx, id);
  const installed = new InstalledTools(ctx.db, ctx.secrets, ctx.tools);
  expect(await installed.call(read, WORK, "echo", { text: "hi" }, { signal: new AbortController().signal })).toMatchObject({ ok: false });
  expect(sent).toEqual([]);
});

test("a sign-in that starts while someone else's is made is refused, and theirs stays", async () => {
  const t = await interrupted();
  let since: Awaited<ReturnType<typeof t.signedIn>> | undefined;
  const slow = {
    ...t.ctx.tools,
    authorize: async (target: Parameters<typeof t.ctx.tools.authorize>[0]) => {
      const started = await t.ctx.tools.authorize(target);
      await connect(t.ctx, t.id);
      since = await t.signedIn();
      return started;
    },
  };
  await expect(call(router.tools.authorize, { id: t.id }, { context: { ...t.ctx, tools: slow } })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "tools.changed" },
  });
  expect(await t.signedIn()).toEqual(since);
});

test("a sign-in started with the last client can't be finished with the new one: no code and no secret is sent", async () => {
  const t = await interrupted();
  const { url } = await call(router.tools.authorize, { id: t.id }, { context: t.ctx });
  const params = await signIn(url);
  const down = { ...t.ctx, tools: { ...t.ctx.tools, authorize: () => Promise.reject(new Error("down")) } };
  await expect(call(router.tools.authorize, { id: t.id, client: GIVEN }, { context: down })).rejects.toThrow();
  const sent = t.as.tokenRequests.length;
  expect(await finishToolAuthorization(t.ctx, t.ctx.ownerId, params)).toEqual({ ok: false });
  expect(t.as.tokenRequests).toHaveLength(sent);
});

test("a refresh under way while the tool is deleted saves nothing", async () => {
  const t = await interrupted();
  t.meanwhile(() => call(router.tools.delete, { id: t.id }, { context: t.ctx }));
  expect(await t.refreshing()).toMatchObject({ ok: false });
  expect(await row(t.ctx, t.id)).toBeUndefined();
});

test.each(ENDS)("a sign-in that finishes while the tool is %s doesn't connect it", async (_, end) => {
  const t = await interrupted();
  const { url } = await call(router.tools.authorize, { id: t.id }, { context: t.ctx });
  const params = await signIn(url);
  t.meanwhile(() => end(t));
  expect(await finishToolAuthorization(t.ctx, t.ctx.ownerId, params)).toEqual({ toolId: t.id, ok: false });
  expect(await t.signedIn()).toEqual({ status: "authorize", tokens: undefined });
  expect(await t.told()).toHaveLength(2);
});

test("a first sign-in that finishes once the tool left OAuth and came back doesn't connect it", async () => {
  let toolId = "";
  const { mcp } = await servers({
    metadataDocuments: true,
    beforeToken: async () => {
      await call(router.tools.update, { id: toolId, auth: "none" }, { context: ctx });
      await call(router.tools.update, { id: toolId, auth: "oauth" }, { context: ctx });
    },
  });
  const ctx = await context();
  toolId = (await oauthTool(ctx, mcp.url)).id;
  const { url } = await call(router.tools.authorize, { id: toolId }, { context: ctx });
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await signIn(url))).toEqual({ toolId, ok: false });
  const now = await row(ctx, toolId);
  expect([now.oauthStatus, openState(ctx.secrets, toolId, now.oauthSealed).issuers]).toEqual(["authorize", {}]);
});

test("a sign-in that fails once someone else's connected the tool leaves no error on it", async () => {
  const t = await interrupted();
  const { url } = await call(router.tools.authorize, { id: t.id }, { context: t.ctx });
  const params = await signIn(url);
  params.set("code", "not-the-code");
  t.meanwhile(() => connect(t.ctx, t.id));
  expect(await finishToolAuthorization(t.ctx, t.ctx.ownerId, params)).toEqual({ toolId: t.id, ok: false });
  expect(await row(t.ctx, t.id)).toMatchObject({ oauthStatus: "connected", actionsError: null });
});

test("a tool given another client is no longer connected, though its new sign-in can't start, and is told once", async () => {
  const t = await interrupted();
  const down = { ...t.ctx, tools: { ...t.ctx.tools, authorize: () => Promise.reject(new Error("down")) } };
  for (let i = 0; i < 2; i++) await expect(call(router.tools.authorize, { id: t.id, client: GIVEN }, { context: down })).rejects.toThrow();
  expect(await call(router.tools.get, { id: t.id }, { context: t.ctx })).toMatchObject({ oauthStatus: "authorize", enteredClientId: "given-id" });
  expect(await t.told()).toEqual([
    [t.ctx.ownerId, "in"],
    [t.ctx.ownerId, "out"],
  ]);
});

test("a sign-in whose code is refused leaves the tool's account connected", async () => {
  const t = await interrupted();
  const before = await t.signedIn();
  const pat = await personContext(t.ctx, "pat", "manager");
  const { url } = await call(router.tools.authorize, { id: t.id }, { context: { ...pat, tools: t.ctx.tools } });
  const params = await signIn(url);
  params.set("code", "not-the-code");
  expect(await finishToolAuthorization(t.ctx, "pat", params)).toEqual({ toolId: t.id, ok: false });
  expect(await t.signedIn()).toEqual(before);
});
