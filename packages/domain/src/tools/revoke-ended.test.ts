import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { tools, toolSignIns, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { endedSignIns, markOAuthGrants, revokeEnded } from "./grants.ts";
import { createMcpConnector } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { MICROSOFT_DISCOVERY, type OAuthState } from "./oauth-provider.ts";
import { NO_GRANT, openState } from "./oauth-store.ts";
import { startFakeAuthServer } from "./test-auth-server.ts";
import { startFakeMcp } from "./test-server.ts";

// A person's sign-ins that end with their access are revoked at their provider, unless another live sign-in may be the same grant.

const APP = "https://dispand.test";

afterEach(() => stopTelemetry());

async function setup(options: Parameters<typeof startFakeAuthServer>[0] = {}, connector?: Parameters<typeof createMcpConnector>[0]) {
  const as = await startFakeAuthServer({ metadataDocuments: true, revocation: {}, account: () => "pat@example.com", ...options });
  onTestFinished(as.close);
  const mcp = await startFakeMcp([], "streamable-http", { oauth: { authorizationServer: as.url, accepts: (t: string) => as.accepts(t) } });
  onTestFinished(mcp.close);
  const base = await ownerContext();
  const owner = { ...base, tools: createMcpConnector({ appUrl: APP, ...connector }) };
  const pat = { ...(await personContext(owner, "pat", "member")), tools: owner.tools };
  return { as, mcp, owner, pat };
}
type Ctx = Awaited<ReturnType<typeof setup>>["owner"];

/** A tool of private accounts at `url` that `maker` adds in its workspace, and the person's sign-in on it. */
async function connected(maker: Ctx, ctx: Ctx, url: string) {
  const { id } = await call(
    router.tools.create,
    { name: "Mail", url, transport: "streamable-http", headers: {}, auth: "oauth", signInMode: "private" },
    { context: maker },
  );
  const { url: to } = await call(router.tools.authorize, { id }, { context: ctx });
  // the test follows only the sign-in URL its own server built, to a stub provider (a Semgrep false positive)
  // nosemgrep
  const back = new URL((await fetch(to, { redirect: "manual" })).headers.get("location")!).searchParams;
  expect(await finishToolAuthorization(ctx, ctx.ownerId, back)).toEqual({ toolId: id, ok: true });
  const [row] = await ctx.db
    .select()
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, id), eq(toolSignIns.userId, ctx.ownerId)));
  const state = openState(ctx.secrets, id, row!.oauthSealed, ctx.ownerId);
  return { id, row: row!, tokens: state.issuers[state.current!]!.tokens! };
}

/** The person's own cookie, in another workspace of the organization. */
const patIn = (pat: Ctx, workspaceId: string) => {
  const headers = new Headers(pat.headers);
  headers.set(ORGANIZATION_HEADER, pat.organizationId);
  headers.set(WORKSPACE_HEADER, workspaceId);
  return headers;
};

const remove = (owner: Ctx, workspaceId = owner.workspaceId, userId = "pat") =>
  call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId, userId }, { context: { ...owner, workspaceId } });
const results = async (t: Awaited<ReturnType<typeof captureTelemetry>>) =>
  (await t.metrics()).filter((m) => m.name === "dispand.tool.revocations").map((m) => m.attributes["dispand.result"]);

test("removing a person revokes their sign-in at its provider, as its client, once committed: the grant ends there too, and no token is said", async () => {
  const { as, owner, pat, mcp } = await setup();
  const { tokens } = await connected(owner, pat, mcp.url);
  const t = await captureTelemetry();
  expect(await remove(owner)).toEqual({ removed: true });
  expect(as.revocations).toHaveLength(1);
  expect(as.revocations[0]!.form).toMatchObject({ token: tokens.refresh_token, token_type_hint: "refresh_token", client_id: expect.stringContaining(APP) });
  expect(as.accepts(tokens.access_token)).toBe(false);
  expect(await results(t)).toEqual(["revoked"]);
  const told = await t.all();
  expect(told).not.toContain(tokens.refresh_token);
  expect(told).not.toContain(tokens.access_token);
});

test("a sign-in to the same account at the same provider elsewhere keeps the grant: only the last one to end is revoked", async () => {
  const s = await setup();
  const { as, mcp } = s;
  const { a, b } = await secondWorkspace(s.owner);
  const owner = { ...s.owner, ...a };
  const pat = { ...s.pat, headers: patIn(s.pat, owner.workspaceId) };
  await owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  const here = await connected(owner, pat, mcp.url);
  const there = await connected({ ...owner, ...b }, { ...pat, workspaceId: "ws_b", headers: patIn(pat, "ws_b") }, mcp.url);
  expect(there.row.oauthGrant).toBe(here.row.oauthGrant);
  const t = await captureTelemetry();
  await remove(owner);
  expect(as.revocations).toEqual([]);
  expect(as.accepts(there.tokens.access_token)).toBe(true);
  await call(
    router.organization.removeMember,
    { userId: "pat" },
    { context: { ...s.owner, headers: new Headers([...s.owner.headers, [ORGANIZATION_HEADER, owner.organizationId]]) } },
  );
  expect(as.revocations.map((r) => r.form.token)).toEqual([there.tokens.refresh_token]);
  expect(await results(t)).toEqual(["shared", "revoked"]);
});

test("two people removed at once who share a grant with a third live sign-in revoke nothing: the third stays connected", async () => {
  const s = await setup();
  const sam = { ...(await personContext(s.owner, "sam", "member")), tools: s.owner.tools };
  const mine = await connected(s.owner, s.owner, s.mcp.url);
  const signIn = async (ctx: Ctx) => {
    const { url: to } = await call(router.tools.authorize, { id: mine.id }, { context: ctx });
    // the test follows only the sign-in URL its own server built, to a stub provider (a Semgrep false positive)
    // nosemgrep
    const back = new URL((await fetch(to, { redirect: "manual" })).headers.get("location")!).searchParams;
    expect(await finishToolAuthorization(ctx, ctx.ownerId, back)).toEqual({ toolId: mine.id, ok: true });
  };
  await signIn(s.pat);
  await signIn(sam);
  const t = await captureTelemetry();
  expect(await Promise.all([remove(s.owner), remove(s.owner, s.owner.workspaceId, "sam")])).toEqual([{ removed: true }, { removed: true }]);
  expect(s.as.revocations).toEqual([]);
  expect(s.as.accepts(mine.tokens.access_token)).toBe(true);
  // Both counted as shared, in one point.
  expect(await results(t)).toEqual(["shared"]);
});

/** Pat signed in at `mcp` in two workspaces, the second to `second`'s account (the first's when absent). */
async function twice(second?: string) {
  let account = "pat@example.com";
  const s = await setup({ account: () => account });
  const { a, b } = await secondWorkspace(s.owner);
  const owner = { ...s.owner, ...a };
  await s.owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  const here = await connected(owner, { ...s.pat, headers: patIn(s.pat, owner.workspaceId) }, s.mcp.url);
  if (second) account = second;
  const there = await connected({ ...s.owner, ...b }, { ...s.pat, workspaceId: "ws_b", headers: patIn(s.pat, "ws_b") }, s.mcp.url);
  return { ...s, base: s.owner, owner, here, there };
}

test("another account is another grant; a sign-in whose digest isn't read yet, or was made under another key, may be the same", async () => {
  const t = await captureTelemetry();
  const other = await twice("pat.other@example.com");
  expect(other.there.row.oauthGrant).not.toBe(other.here.row.oauthGrant);
  await remove(other.owner);
  expect(other.as.revocations.map((r) => r.form.token)).toEqual([other.here.tokens.refresh_token]);
  expect(other.as.accepts(other.there.tokens.access_token)).toBe(true);

  // An ID token's subject and an address can't be compared: the same person may be both.
  const kinds = await twice();
  const [mark, issuer] = kinds.there.row.oauthGrant!.split(":");
  await kinds.owner.db
    .update(toolSignIns)
    .set({ oauthGrant: `${mark}:${issuer}:e:x` })
    .where(eq(toolSignIns.id, kinds.there.row.id));
  await remove(kinds.owner);
  expect(kinds.as.revocations).toEqual([]);

  const unread = await twice();
  await unread.owner.db.update(toolSignIns).set({ oauthGrant: null }).where(eq(toolSignIns.id, unread.there.row.id));
  await remove(unread.owner);
  expect(unread.as.revocations).toEqual([]);
  // The start-up pass reads it again, as it was made.
  expect(await markOAuthGrants(unread.owner.db, unread.owner.secrets)).toEqual({ marked: 1 });
  expect((await unread.owner.db.select().from(toolSignIns).where(eq(toolSignIns.id, unread.there.row.id)))[0]!.oauthGrant).toBe(unread.here.row.oauthGrant);

  const rotated = await twice();
  await rotated.owner.db
    .update(toolSignIns)
    .set({ oauthGrant: `ffffffff${rotated.there.row.oauthGrant!.slice(8)}` })
    .where(eq(toolSignIns.id, rotated.there.row.id));
  await remove(rotated.owner);
  expect(rotated.as.revocations).toEqual([]);
  expect(await results(t)).toEqual(["revoked", "shared"]);
});

test("two sign-ins of one account that end together are each revoked: they may be two grants", async () => {
  const both = await twice();
  const t = await captureTelemetry();
  await call(
    router.organization.removeMember,
    { userId: "pat" },
    { context: { ...both.base, headers: new Headers([...both.base.headers, [ORGANIZATION_HEADER, both.owner.organizationId]]) } },
  );
  expect(both.as.revocations.map((r) => r.form.token).sort()).toEqual([both.here.tokens.refresh_token, both.there.tokens.refresh_token].sort());
  expect(await results(t)).toEqual(["revoked"]);
});

test("a sign-in whose account the provider didn't say isn't revoked: it can't be told from another; nor one whose provider names no endpoint", async () => {
  const unknown = await setup({ account: () => undefined });
  await connected(unknown.owner, unknown.pat, unknown.mcp.url);
  const t = await captureTelemetry();
  await remove(unknown.owner);
  expect(unknown.as.revocations).toEqual([]);
  const none = await setup({ revocation: undefined });
  const { row } = await connected(none.owner, none.pat, none.mcp.url);
  await remove(none.owner);
  expect(none.as.paths).not.toContain("/revoke");
  expect(await results(t)).toEqual(["unknown", "no-endpoint"]);
  // Its row keeps nothing of the account.
  expect((await none.owner.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, row.toolId)))[0]).toMatchObject({
    oauthSealed: null,
    oauthGrant: NO_GRANT,
  });
});

test("a provider that refuses, or an address the network policy refuses, fails the revocation and nothing else: the removal stands", async () => {
  const refusing = await setup({ revocation: { status: 503 } });
  await connected(refusing.owner, refusing.pat, refusing.mcp.url);
  const t = await captureTelemetry();
  expect(await remove(refusing.owner)).toEqual({ removed: true });
  expect(refusing.as.revocations).toHaveLength(1);
  const asked: string[] = [];
  const blocked = await setup(
    {},
    {
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        asked.push(url.pathname);
        // the test passes on only its own stub servers' addresses, on loopback (a Semgrep false positive)
        // nosemgrep
        return url.pathname === "/revoke" ? Promise.reject(new Error("blocked address")) : fetch(input, init);
      },
    },
  );
  await connected(blocked.owner, blocked.pat, blocked.mcp.url);
  expect(await remove(blocked.owner)).toEqual({ removed: true });
  expect(asked).toContain("/revoke");
  expect(blocked.as.revocations).toEqual([]);
  expect(await results(t)).toEqual(["failed"]);
  expect(await blocked.owner.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "pat"))).toEqual([]);
});

test("Microsoft's sign-in names no revocation endpoint: nothing is sent", async () => {
  const sent: string[] = [];
  const connector = createMcpConnector({ appUrl: APP, fetch: (input) => (sent.push(String(input)), Promise.reject(new Error("unexpected"))) });
  const state: OAuthState = {
    current: MICROSOFT_DISCOVERY.authorizationServerUrl,
    discovery: MICROSOFT_DISCOVERY,
    issuers: { [MICROSOFT_DISCOVERY.authorizationServerUrl]: { tokens: { access_token: "a", refresh_token: "r", token_type: "Bearer" } } },
  };
  expect(await connector.revoke!({ catalogId: "microsoft-mail", url: "https://graph.microsoft.com/v1.0/me" }, state)).toBe("no-endpoint");
  expect(sent).toEqual([]);
});

test("the start-up pass marks a shared account on its tool as a sign-in, and leaves a state no key opens as it is", async () => {
  const s = await setup();
  const { id } = await call(
    router.tools.create,
    { name: "Team mail", url: s.mcp.url, transport: "streamable-http", headers: {}, auth: "oauth" },
    { context: s.owner },
  );
  const { url: to } = await call(router.tools.authorize, { id }, { context: s.owner });
  // the test follows only the sign-in URL its own server built, to a stub provider (a Semgrep false positive)
  // nosemgrep
  const back = new URL((await fetch(to, { redirect: "manual" })).headers.get("location")!).searchParams;
  expect(await finishToolAuthorization(s.owner, s.owner.ownerId, back)).toEqual({ toolId: id, ok: true });
  const [made] = await s.owner.db.select({ grant: tools.oauthGrant }).from(tools).where(eq(tools.id, id));
  expect(made!.grant).not.toBe(NO_GRANT);
  const mine = await connected(s.owner, s.pat, s.mcp.url);
  await s.owner.db.update(tools).set({ oauthGrant: null }).where(eq(tools.id, id));
  await s.owner.db.update(toolSignIns).set({ oauthGrant: null, oauthSealed: "not a sealed state" }).where(eq(toolSignIns.id, mine.row.id));
  expect(await markOAuthGrants(s.owner.db, s.owner.secrets)).toEqual({ marked: 1 });
  expect((await s.owner.db.select({ grant: tools.oauthGrant }).from(tools).where(eq(tools.id, id)))[0]!.grant).toBe(made!.grant);
  expect((await s.owner.db.select().from(toolSignIns).where(eq(toolSignIns.id, mine.row.id)))[0]!.oauthGrant).toBeNull();
});

test("a revocation that throws is counted failed, one credential ended twice is revoked once, and one without a revoker sends nothing", async () => {
  const t = await captureTelemetry();
  const s = await setup();
  const mine = await connected(s.owner, s.pat, s.mcp.url);
  const ended = await endedSignIns(s.owner.db as never, [
    { toolId: mine.id, userId: "pat", oauthSealed: mine.row.oauthSealed },
    // No sealed state, or no tool any more: nothing to revoke.
    { toolId: mine.id, userId: "sam", oauthSealed: null },
    { toolId: "tool_gone", userId: "pat", oauthSealed: mine.row.oauthSealed },
  ]);
  expect(ended.map((e) => e.toolId)).toEqual([mine.id]);
  // Ended: no live sign-in shares its grant.
  await s.owner.db.delete(toolSignIns).where(eq(toolSignIns.id, mine.row.id));
  const throwing = { ...s.owner.tools, revoke: () => Promise.reject(new Error("down")) };
  await revokeEnded({ db: s.owner.db, secrets: s.owner.secrets, tools: throwing }, ended);
  const sent: unknown[] = [];
  const recording = { ...s.owner.tools, revoke: (...args: unknown[]) => (sent.push(args), Promise.resolve("revoked" as const)) };
  await revokeEnded({ db: s.owner.db, secrets: s.owner.secrets, tools: recording }, [...ended, ...ended]);
  expect(sent).toHaveLength(1);
  await revokeEnded({ db: s.owner.db, secrets: s.owner.secrets, tools: { ...s.owner.tools, revoke: undefined } }, ended);
  expect(s.as.revocations).toEqual([]);
  expect(await results(t)).toEqual(["failed", "shared", "revoked", "no-endpoint"]);
});
