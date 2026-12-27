import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import type { Db } from "../db/client.ts";
import { currentScope, inScope, setTenancy, shared, SYSTEM } from "../db/scope.ts";
import {
  audit,
  connectorGrants,
  harnesses,
  oauthAccessToken,
  oauthClient,
  oauthRefreshToken,
  organizationMembers,
  organizations,
  runners,
  session,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { setHeld, testDb } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { endGrant, storedToken } from "./grants.ts";
import { memoryRateLimits } from "./limits.ts";
import { type ConnectorApp, handleConnectorMcp } from "./mcp.ts";
import { toolsOf } from "../platform/call.ts";
import { z } from "zod";
import { REQUEST_APPROVAL_DESCRIPTION, REQUEST_APPROVAL_INPUT_SCHEMA } from "@dispand/runner-protocol";

const APP_URL = "https://dispand.test";
const MCP = `${APP_URL}/mcp`;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const HOUR = 3600_000;

/** A person (`pat`, a member) of one workspace, the Claude client, and the app `/mcp` answers for. */
async function install() {
  const db = await testDb();
  await db.insert(user).values({ id: "pat", name: "Pat", email: "pat@example.test" });
  await db.insert(organizations).values({ id: "org" });
  await db.insert(workspaces).values({ id: "ws", organizationId: "org", name: "Acme" });
  await db.insert(organizationMembers).values({ organizationId: "org", userId: "pat", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId: "ws", userId: "pat", role: "member" });
  await db.insert(oauthClient).values({ id: "c1", clientId: CLIENT, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
  // The workspace's Stem, whose conversations a connection holds; they start no session, so the engine runs none.
  await db.insert(runners).values({ id: "runner", workspaceId: "ws", ownerId: "pat", name: "laptop" });
  await db
    .insert(harnesses)
    .values({ id: "harness", ownerId: "pat", workspaceId: "ws", name: "Claude Code", runnerId: "runner", kind: "claude-code", permissionMode: "default" });
  await ensureAssistant(db, "pat", "harness", "ws");
  const engine = new Engine(db, {} as never);
  onTestFinished(() => engine.stop());
  // What a call of stem_start reads: no tool of the platform runs here.
  return { db, app: { db, authDb: db, engine, rateLimits: memoryRateLimits(), appUrl: APP_URL } as unknown as ConnectorApp };
}

let tokens = 0;
/**
 * A grant of `pat` with the tokens the plugin would hold for it after the exchange: one refresh
 * token and one access token, as the plugin stores them. `refresh: false` leaves it pending (no tokens).
 */
async function grant(db: Db, id: string, opts: { refresh?: boolean; sessionId?: string; resources?: string[] } = {}) {
  await db.insert(connectorGrants).values({ id, userId: "pat", organizationId: "org", workspaceId: "ws", clientId: CLIENT, label: "Claude" });
  const token = `dc_${id}-access-${++tokens}-0123456789`;
  if (opts.refresh === false) return token;
  const now = Date.now();
  const issued = { clientId: CLIENT, userId: "pat", referenceId: id, scopes: ["offline_access"], createdAt: new Date(now), sessionId: opts.sessionId ?? null };
  await db.insert(oauthRefreshToken).values({ id: `r-${id}`, token: `refresh-${id}-${tokens}`, expiresAt: new Date(now + 30 * 24 * HOUR), ...issued });
  const hashed = storedToken(token);
  await db.insert(oauthAccessToken).values({
    id: `a-${id}-${tokens}`,
    token: hashed,
    refreshId: `r-${id}`,
    expiresAt: new Date(now + HOUR),
    resources: opts.resources ?? [MCP],
    ...issued,
  });
  return token;
}

const call = (app: Awaited<ReturnType<typeof install>>["app"], token: string, method = "tools/list", params: unknown = {}) =>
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    app,
  );

/** The JSON-RPC result of a 200 answer (SSE or JSON). */
async function resultOf(response: Response) {
  expect(response.status).toBe(200);
  const text = await response.text();
  const json = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return (JSON.parse(json) as { result: Record<string, unknown> }).result;
}

const revokedRows = (db: Db) =>
  db.select({ resourceId: audit.resourceId, details: audit.details, actor: audit.actor }).from(audit).where(eq(audit.action, "connector.revoked"));
const ended = async (db: Db, id: string) =>
  (await db.select({ reason: connectorGrants.endReason }).from(connectorGrants).where(eq(connectorGrants.id, id)))[0]?.reason;

test("a valid token passes the gate for its grant: Stem's tools and stem_start are listed, and stem_start names the person and the workspace", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP), {
      requestInit: { headers: { authorization: `Bearer ${token}`, "x-real-ip": "192.0.2.1" } },
      fetch: (input, init) => handleConnectorMcp(new Request(input, init), app),
    }),
  );
  onTestFinished(() => client.close());
  const started = await client.callTool({ name: "stem_start", arguments: {} });
  expect(started.structuredContent).toEqual({ conversation: expect.stringMatching(/^run_/), person: "Pat", workspace: "Acme" });
  // Exactly the tools of the conversation's own Job, each as Stem's harness gives it, with the handle added; and stem_start.
  const conversation = (started.structuredContent as { conversation: string }).conversation;
  // Ensured again: the workspace's one Stem.
  const stem = await ensureAssistant(db, "pat", "harness", "ws");
  const own = await toolsOf(db, { runId: conversation, ownerId: "pat", workspaceId: "ws", agentId: stem.agentId });
  expect(own.length).toBeGreaterThan(20);
  const listed = (await client.listTools()).tools;
  expect(listed.map((t) => t.name)).toEqual(["stem_start", ...own.map((t) => t.name), "request_approval", "answer_status"]);
  // Stem's own request_approval, its inputs unchanged.
  const approval = listed.find((t) => t.name === "request_approval")!;
  expect(approval.description).toBe(REQUEST_APPROVAL_DESCRIPTION);
  expect(approval.inputSchema.properties).toEqual({
    ...REQUEST_APPROVAL_INPUT_SCHEMA.properties,
    conversation: expect.objectContaining({ type: "string", maxLength: 64 }),
  });
  expect(approval.inputSchema.required).toEqual(REQUEST_APPROVAL_INPUT_SCHEMA.required);
  for (const tool of own) {
    const schema = z.toJSONSchema(tool.input, { io: "input" }) as { properties?: Record<string, unknown> };
    const shown = listed.find((t) => t.name === tool.name)!.inputSchema;
    expect({ ...shown.properties }, tool.name).toEqual({ ...schema.properties, conversation: expect.objectContaining({ type: "string", maxLength: 64 }) });
  }
  // The legacy revision too.
  const legacy = await resultOf(await call(app, token));
  expect((legacy.tools as { name: string }[]).map((t) => t.name)).toEqual(listed.map((t) => t.name));
});

test("a removed person's token stops at once, and their grant ends as access lost, with its row", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  expect((await call(app, token)).status).toBe(200);
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  expect((await call(app, token)).status).toBe(401);
  expect(await ended(db, "g1")).toBe("access-lost");
  expect(await revokedRows(db)).toEqual([{ resourceId: "g1", details: { clientLabel: "Claude", reason: "access-lost" }, actor: { type: "scheduler" } }]);
  // Its tokens are gone, so the host's next refresh fails too; given back access, the grant stays ended.
  expect(await db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.referenceId, "g1"))).toEqual([]);
  await db.insert(workspaceMembers).values({ workspaceId: "ws", userId: "pat", role: "member" });
  expect((await call(app, token)).status).toBe(401);
});

test("a revoked grant's token stops at once; the end path runs once, and leaves the person's other grant of the client alive", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  const other = await grant(db, "g2");
  expect(await endGrant(app, "g1", "person", { type: "user", userId: "pat" })).toBe(true);
  expect(await endGrant(app, "g1", "manager", { type: "user", userId: "pat" })).toBe(false);
  expect((await call(app, token)).status).toBe(401);
  expect((await call(app, other)).status).toBe(200);
  expect(await ended(db, "g1")).toBe("person");
  expect(await revokedRows(db)).toEqual([{ resourceId: "g1", details: { clientLabel: "Claude", reason: "person" }, actor: { type: "user", userId: "pat" } }]);
  // Deleted, not revoked: presented again, a revoked refresh token would be a reuse, ending g2 too.
  expect(await db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken)).toEqual([{ id: "r-g2" }]);
});

test("revoked while its workspace is held, a grant's tokens go at once; the person is told the rest waits, and it ends after the release", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  await setHeld({ db, workspaceId: "ws", ownerId: "pat" }, true);
  await expect(endGrant(app, "g1", "person", { type: "user", userId: "pat" })).rejects.toMatchObject({ cause: { code: "P0D03" } });
  expect(await db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken)).toEqual([]);
  expect(await ended(db, "g1")).toBe(null);
  await setHeld({ db, workspaceId: "ws", ownerId: "pat" }, false);
  expect((await call(app, token)).status).toBe(401);
  expect(await endGrant(app, "g1", "person", { type: "user", userId: "pat" })).toBe(true);
});

test("a grant whose refresh tokens died behind Dispand's back is refused and ended; one mid-rotation is not", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  // Rotated a moment ago, its successor not written yet: the grant still lives.
  await db.update(oauthRefreshToken).set({ revoked: new Date(), rotatedAt: new Date() }).where(eq(oauthRefreshToken.id, "r-g1"));
  expect((await call(app, token)).status).toBe(200);
  // Rotated two minutes ago with no successor, as when the plugin dropped the family: no live refresh token left.
  const past = new Date(Date.now() - 2 * 60_000);
  await db.update(oauthRefreshToken).set({ revoked: past, rotatedAt: past }).where(eq(oauthRefreshToken.id, "r-g1"));
  expect((await call(app, token)).status).toBe(401);
  expect(await ended(db, "g1")).toBe("expired");
  // Expired, or deleted outright: the same.
  const second = await grant(db, "g2");
  await db.update(oauthRefreshToken).set({ expiresAt: past }).where(eq(oauthRefreshToken.id, "r-g2"));
  expect((await call(app, second)).status).toBe(401);
  expect(await ended(db, "g2")).toBe("expired");
});

test("a pending grant, never exchanged, has no token that reaches it; a token of another grant or client never does", async () => {
  const { db, app } = await install();
  const pending = await grant(db, "g1", { refresh: false });
  expect((await call(app, pending)).status).toBe(401);
  expect(await ended(db, "g1")).toBeNull();
  // A token naming a grant of another client, or with no grant, is refused and ends nothing.
  const token = await grant(db, "g2");
  await db.insert(oauthClient).values({ id: "c2", clientId: "https://other.example/client", redirectUris: ["https://other.example/cb"] });
  await db.update(connectorGrants).set({ clientId: "https://other.example/client" }).where(eq(connectorGrants.id, "g2"));
  expect((await call(app, token)).status).toBe(401);
  await db.delete(connectorGrants).where(eq(connectorGrants.id, "g2"));
  expect((await call(app, token)).status).toBe(401);
  expect(await revokedRows(db)).toEqual([]);
});

test("a token is refused once expired, revoked, bound to another resource or past the browser session it was issued in", async () => {
  const { db, app } = await install();
  const refused = async (id: string, change: Partial<typeof oauthAccessToken.$inferInsert>, opts: Parameters<typeof grant>[2] = {}) => {
    const token = await grant(db, id, opts);
    if (Object.keys(change).length > 0) await db.update(oauthAccessToken).set(change).where(eq(oauthAccessToken.referenceId, id));
    expect((await call(app, token)).status).toBe(401);
  };
  await refused("expired", { expiresAt: new Date(Date.now() - 1000) });
  await refused("revoked", { revoked: new Date() });
  await refused("elsewhere", {}, { resources: ["https://elsewhere.test/mcp"] });
  await refused("two", {}, { resources: [MCP, "https://elsewhere.test/mcp"] });
  await db.insert(session).values({ id: "s1", token: "s1", userId: "pat", expiresAt: new Date(Date.now() - 1000) });
  await refused("session", {}, { sessionId: "s1" });
  // None of these ends its grant: the next token of the family may be fine.
  expect(await revokedRows(db)).toEqual([]);
  await db
    .update(session)
    .set({ expiresAt: new Date(Date.now() + HOUR) })
    .where(eq(session.id, "s1"));
  const live = await grant(db, "live", { sessionId: "s1" });
  expect((await call(app, live)).status).toBe(200);
  // Signed out (the session row deleted), its access token goes with it; its refresh token stays, for the host to refresh.
  await db.delete(session).where(eq(session.id, "s1"));
  expect((await call(app, live)).status).toBe(401);
  expect(
    await db
      .select({ id: oauthRefreshToken.id, sessionId: oauthRefreshToken.sessionId })
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.referenceId, "live")),
  ).toEqual([{ id: "r-live", sessionId: null }]);
});

test("a tool call that fails is a tool error with a fixed sentence, never the error's own words", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  const failing = { ...app, engine: { createJob: () => Promise.reject(new Error("relation runs_internal does not exist")) } as never };
  const result = await resultOf(await call(failing, token, "tools/call", { name: "stem_start", arguments: {} }));
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).not.toContain("runs_internal");
  expect(JSON.stringify(result.content)).toContain("Try again");
});

test("while the install refuses the grant's organization, a tool call is a tool error with its sentence", async () => {
  const { db, app } = await install();
  const token = await grant(db, "g1");
  setTenancy(db, { ...shared, refusal: (id) => (id === "org" ? { key: "organization.refused", link: "/billing" } : undefined) });
  onTestFinished(() => setTenancy(db, shared));
  const result = await resultOf(await call(app, token, "tools/call", { name: "stem_start", arguments: {} }));
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.stringify(result.content)).not.toContain("Acme");
});

test("tokens never reach spans, logs or metrics; the counters carry the known label and the reason only", async () => {
  const { db, app } = await install();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const token = await grant(db, "g1");
  // Its answer read: the call is done, its counter added, before the metrics are.
  expect((await resultOf(await call(app, token, "tools/call", { name: "stem_start", arguments: {} }))).isError).toBeUndefined();
  await call(app, "dc_unknown-token-0123456789");
  await db.update(connectorGrants).set({ label: "evil.example" }).where(eq(connectorGrants.id, "g1"));
  await endGrant(app, "g1", "manager", { type: "user", userId: "pat" });
  await call(app, token);
  const all = await t.all();
  expect(all).not.toContain(token.slice(3));
  expect(all).not.toContain("unknown-token");
  expect(all).not.toContain("evil.example");
  expect(await t.metrics()).toContainEqual({
    name: "dispand.connector.grants_ended",
    attributes: { "dispand.connector.client": "other", "dispand.connector.end": "manager" },
  });
  expect(await t.metrics()).toContainEqual({ name: "dispand.connector.tool_calls", attributes: { "mcp.tool.name": "stem_start", "dispand.result": "ok" } });
});

test("a grant ends in its own place whatever its caller's: the hourly pass's, another workspace's, none", async () => {
  const { db } = await install();
  // A transaction keeps the scope it began in: where each one of the end begins is what a separate login would use.
  const begun: unknown[] = [];
  const transaction = db.transaction.bind(db);
  const watched: Db = Object.assign(Object.create(db) as Db, {
    transaction: (work: never, config?: never) => {
      begun.push(currentScope());
      return transaction(work, config);
    },
  });
  const stores = { db: watched, authDb: watched };
  const place = { userId: "pat", organizationId: "org", workspaceId: "ws" };
  const by = { type: "user" as const, userId: "pat" };
  for (const [id, caller] of [
    ["g1", SYSTEM],
    ["g2", { userId: "pat", organizationId: "org", workspaceId: "ws_other" }],
    ["g3", undefined],
  ] as const) {
    await grant(db, id);
    const end = () => endGrant(stores, id, "manager", by);
    expect(await (caller ? inScope(caller, end) : end())).toBe(true);
    expect(await ended(db, id)).toBe("manager");
  }
  expect(begun).toHaveLength(3);
  // A grant that isn't there ends nothing, and begins no transaction.
  expect(await endGrant(stores, "g_none", "manager", by)).toBe(false);
  expect(begun).toHaveLength(3);
  expect(begun.every((scope) => JSON.stringify(scope) === JSON.stringify(place))).toBe(true);
});

test("every end of a grant goes through the one end path: its callers are listed here", () => {
  // A new caller is a new way for a grant to end: list it, with its reason, once it writes its own row.
  // grants.ts: expired and access lost at use, the hourly pass. oauth.ts: a reused refresh token, one revoked by its client.
  // apps.ts: Disconnect, by the person or a manager.
  const CALLERS = ["connector/apps.ts", "connector/grants.ts", "connector/oauth.ts"];
  const root = join(import.meta.dirname, "..");
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const calling = sources.filter((f) => /\bendGrant\(/.test(readFileSync(join(root, f), "utf8")));
  expect(calling.sort()).toEqual(CALLERS);
  // Nothing else ends a grant or deletes its tokens.
  const writing = sources.filter((f) => /\.(update|delete)\((connectorGrants|oauthAccessToken|oauthRefreshToken)\)/.test(readFileSync(join(root, f), "utf8")));
  expect(writing).toEqual(["connector/grants.ts"]);
});
