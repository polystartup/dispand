import { call } from "@orpc/server";
import { and, asc, desc, eq } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import { agentToolDecisions, audit, organizationMembers, polls, tools, toolSignIns, workspaceMembers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { SecretError } from "../secrets.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { InstalledTools } from "./executor.ts";
import { createMcpConnector, ToolError } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { emptyState, openState, personStore } from "./oauth-store.ts";
import { pollCaller } from "./poll.ts";
import { startFakeAuthServer } from "./test-auth-server.ts";
import { startFakeMcp, type FakeAction } from "./test-server.ts";

// A tool where each person signs in: everyone's own account, kept apart, that no call uses yet.

const APP = "https://dispand.test";
const GIVEN = { clientId: "given-id", clientSecret: "given-s3cret" };
const ACTIONS: FakeAction[] = [{ name: "echo", annotations: { readOnlyHint: true }, inputSchema: { type: "object" }, call: () => ({ content: [] }) }];

afterEach(() => stopTelemetry());

type Options = Parameters<typeof startFakeAuthServer>[0];
async function server(options: Options = { metadataDocuments: true }) {
  const as = await startFakeAuthServer(options);
  onTestFinished(as.close);
  const mcp = await startFakeMcp(ACTIONS, "streamable-http", { oauth: { authorizationServer: as.url, accepts: (t: string) => as.accepts(t) } });
  onTestFinished(mcp.close);
  return { as, mcp };
}

async function people() {
  const owner = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: APP }) };
  const pat = { ...(await personContext(owner, "pat", "member")), tools: owner.tools };
  const sam = { ...(await personContext(owner, "sam", "member")), tools: owner.tools };
  return { owner, pat, sam };
}
type Ctx = Awaited<ReturnType<typeof people>>["owner"];

const make = (ctx: Ctx, url: string, signInMode: "shared" | "each" = "each") =>
  call(router.tools.create, { name: "Mail", url, transport: "streamable-http", headers: {}, auth: "oauth", signInMode }, { context: ctx });

async function browser(url: string): Promise<URLSearchParams> {
  const res = await fetch(url, { redirect: "manual" });
  return new URL(res.headers.get("location")!).searchParams;
}
const start = async (ctx: Ctx, id: string, client?: typeof GIVEN) =>
  browser((await call(router.tools.authorize, { id, ...(client ? { client } : {}) }, { context: ctx })).url);
async function connect(ctx: Ctx, id: string, client?: typeof GIVEN) {
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await start(ctx, id, client))).toEqual({ toolId: id, ok: true });
}

/** The owner on the organization's own pages. */
const inOrganization = (ctx: Ctx) => ({ ...ctx, headers: new Headers([...ctx.headers, [ORGANIZATION_HEADER, ctx.organizationId]]) });

const toolRow = async (ctx: Ctx, id: string) => (await ctx.db.select().from(tools).where(eq(tools.id, id)))[0]!;
const signIns = (ctx: Ctx, id: string) => ctx.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, id)).orderBy(asc(toolSignIns.userId));
const who = async (ctx: Ctx, id: string) => (await signIns(ctx, id)).map((s) => [s.userId, s.oauthStatus]);
const mine = async (ctx: Ctx, id: string) => (await signIns(ctx, id)).find((s) => s.userId === ctx.ownerId)!;
const tokenOf = async (ctx: Ctx, id: string) => {
  const state = openState(ctx.secrets, id, (await mine(ctx, id)).oauthSealed, ctx.ownerId);
  return state.issuers[state.current!]!.tokens!.access_token;
};
const get = (ctx: Ctx, id: string) => call(router.tools.get, { id }, { context: ctx });
const audits = async (ctx: Ctx, id: string) =>
  (await ctx.db.select().from(audit).where(eq(audit.resourceId, id)).orderBy(asc(audit.at), asc(audit.id)))
    .filter((r) => r.action !== "tool.created")
    .map((r) => [r.ownerId, r.action, r.details]);

test("a person's sealed sign-in doesn't open from another person's row, nor from the tool's", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await connect(sam, id);
  const [, sams] = await signIns(owner, id);
  await owner.db.update(toolSignIns).set({ oauthSealed: sams!.oauthSealed }).where(eq(toolSignIns.userId, "pat"));
  const copied = await mine(pat, id);
  expect(() => openState(owner.secrets, id, copied.oauthSealed, "pat")).toThrow(SecretError);
  expect(() => openState(owner.secrets, id, copied.oauthSealed)).toThrow(SecretError);
  const row = await toolRow(owner, id);
  expect(() => personStore(owner.db, owner.secrets, row, copied)).toThrow(SecretError);
});

test("each person connects, renews and disconnects their own account only, and the Audit says whose", async () => {
  const { as, mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  // Its server registers a client itself: the tool is set up, and Pat's own sign-in is Pat's to make.
  expect(await get(pat, id)).toMatchObject({ signInMode: "each", signIn: "connected", oauthStatus: "connected", mine: null });
  await connect(pat, id);
  await connect(sam, id);
  expect(await who(owner, id)).toEqual([
    ["pat", "connected"],
    ["sam", "connected"],
  ]);
  expect(await toolRow(owner, id)).toMatchObject({ oauthStatus: "authorize", oauthStateHash: null, signedInAt: null, actions: [], refreshedAt: null });
  const [pats, sams] = [await tokenOf(pat, id), await tokenOf(sam, id)];
  expect(pats).not.toBe(sams);

  // Renewed by a listing that found the token expired, then by a new sign-in: Sam's stays as it was.
  as.expireAccessTokens();
  expect(await call(router.tools.refresh, { id }, { context: pat })).toMatchObject({ actionsError: null });
  const renewed = await tokenOf(pat, id);
  expect(renewed).not.toBe(pats);
  await connect(pat, id);
  expect(await tokenOf(pat, id)).not.toBe(renewed);
  expect(await tokenOf(sam, id)).toBe(sams);

  expect(await call(router.tools.disconnectMine, { id }, { context: pat })).toMatchObject({ mine: null });
  // Nothing left to end: no one else's is touched, and nothing more is said.
  await call(router.tools.disconnectMine, { id }, { context: pat });
  expect(await who(owner, id)).toEqual([["sam", "connected"]]);
  expect(await audits(owner, id)).toEqual([
    ["pat", "tool.signedIn", { userId: "pat" }],
    ["sam", "tool.signedIn", { userId: "sam" }],
    ["pat", "tool.signedIn", { userId: "pat" }],
    ["pat", "tool.updated", { operation: "signed-out", userId: "pat" }],
  ]);
});

test.each(["shared", "each"] as const)("the callback of a %s tool finishes a flow only for the person who started it", async (mode) => {
  const { as, mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, mode);
  const params = await start(pat, id);
  expect(await finishToolAuthorization(sam, "sam", params)).toEqual({ ok: false });
  expect(await finishToolAuthorization(owner, owner.ownerId, params)).toEqual({ ok: false });
  expect(as.tokenRequests).toHaveLength(0);
  expect(await finishToolAuthorization(pat, "pat", params)).toEqual({ toolId: id, ok: true });
  // Used once.
  expect(await finishToolAuthorization(pat, "pat", params)).toEqual({ ok: false });
  expect(await who(owner, id)).toEqual(mode === "each" ? [["pat", "connected"]] : []);
  expect((await toolRow(owner, id)).oauthStatus).toBe(mode === "each" ? "authorize" : "connected");
});

test("a person's failed sign-in says why to them on the tool's page, until they start another, and nothing to anyone else", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  const params = await start(pat, id);
  const refused = new URLSearchParams({ state: params.get("state")!, error: "access_denied" });
  expect(await finishToolAuthorization(pat, "pat", refused)).toEqual({ toolId: id, ok: false });
  const reason = stored("tools.fail.signInRefused");
  expect(await get(pat, id)).toMatchObject({ actionsError: null, mine: { status: "authorize", forTriggers: false, error: reason } });
  expect((await call(router.tools.list, undefined, { context: pat }))[0]).toMatchObject({ mine: { error: reason } });
  // Nobody else's to read: another person, a manager, the tool's row, the Audit.
  await start(sam, id);
  for (const other of [owner, sam]) expect(JSON.stringify(await get(other, id))).not.toContain("signInRefused");
  expect(JSON.stringify([await toolRow(owner, id), await signIns(owner, id), await audits(owner, id)])).not.toContain("signInRefused");

  // Another try starts clean; the server turning its code down is said the same way.
  const again = await start(pat, id);
  expect(await get(pat, id)).toMatchObject({ mine: { error: null } });
  again.set("code", "not-the-code");
  expect(await finishToolAuthorization(pat, "pat", again)).toEqual({ toolId: id, ok: false });
  expect(await get(pat, id)).toMatchObject({ mine: { error: stored("tools.fail.signInFailed", { host: new URL(mcp.url).host }) } });
  await connect(pat, id);
  expect(await get(pat, id)).toMatchObject({ mine: { status: "connected", error: null } });
});

test("switching the mode ends the sign-ins of the one left, both ways, and gives none to anyone", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  const before = (await toolRow(owner, id)).oauthSealed;
  const under = await start(pat, id);
  await expect(call(router.tools.setSignInMode, { id, mode: "each" }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });

  expect(await call(router.tools.setSignInMode, { id, mode: "each" }, { context: owner })).toMatchObject({ signInMode: "each", mine: null });
  const ended = await toolRow(owner, id);
  expect(ended).toMatchObject({ oauthStatus: "authorize", oauthStateHash: null });
  expect(ended.oauthSealed).not.toBe(before);
  expect(openState(owner.secrets, id, ended.oauthSealed)).toEqual({ ...emptyState(), signIn: expect.any(String) as string });
  expect(await signIns(owner, id)).toEqual([]);
  // A shared flow that was under way connects nobody.
  expect(await finishToolAuthorization(pat, "pat", under)).toEqual({ ok: false });

  await connect(pat, id);
  await connect(sam, id);
  // Again to the mode it has: nothing changes.
  await call(router.tools.setSignInMode, { id, mode: "each" }, { context: owner });
  expect(await signIns(owner, id)).toHaveLength(2);
  const own = await start(sam, id);
  expect(await call(router.tools.setSignInMode, { id, mode: "shared" }, { context: owner })).toMatchObject({ signInMode: "shared", oauthStatus: "authorize" });
  expect(await signIns(owner, id)).toEqual([]);
  expect(openState(owner.secrets, id, (await toolRow(owner, id)).oauthSealed).issuers).toEqual({});
  expect(await finishToolAuthorization(sam, "sam", own)).toEqual({ ok: false });
  expect((await audits(owner, id)).filter(([, action]) => action === "tool.updated")).toEqual([
    [owner.ownerId, "tool.updated", { operation: "sign-in-mode", status: "each" }],
    [owner.ownerId, "tool.updated", { operation: "sign-in-mode", status: "shared" }],
  ]);
});

test("switching the mode keeps the client a manager entered, bound to its server, and ends every sign-in, both ways", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(owner, id, GIVEN);
  const kept = { client_id: GIVEN.clientId, client_secret: GIVEN.clientSecret, issuer: as.url };
  const state = async () => openState(owner.secrets, id, (await toolRow(owner, id)).oauthSealed);
  expect((await state()).entered).toEqual(kept);
  for (const mode of ["each", "shared"] as const) {
    const switched = await call(router.tools.setSignInMode, { id, mode }, { context: owner });
    expect(switched).toMatchObject({ signInMode: mode, enteredClientId: GIVEN.clientId });
    expect(await state()).toEqual({ issuers: {}, entered: kept, signIn: expect.any(String) as string });
    expect(await toolRow(owner, id)).toMatchObject({ oauthStatus: "authorize", oauthStateHash: null });
    expect(await signIns(owner, id)).toEqual([]);
    // Anyone signs in with it at once, no client asked for again.
    await connect(pat, id);
  }
});

test("only a tool that signs in with OAuth takes each person's sign-in: refused as it is made and at the switch", async () => {
  const { owner } = await people();
  const refused = { code: "BAD_REQUEST", data: { key: "tools.notOauth" } };
  const http = { name: "Open", url: "https://open.example.com/mcp", transport: "streamable-http" as const };
  const context = owner;
  await expect(call(router.tools.create, { ...http, headers: {}, signInMode: "each" }, { context })).rejects.toMatchObject(refused);
  await expect(call(router.tools.create, { ...http, headers: { a: "b" }, auth: "headers", signInMode: "each" }, { context })).rejects.toMatchObject(refused);
  await expect(
    call(router.tools.create, { kind: "runner", name: "Files", runnerId: "r", runnerTool: "files", signInMode: "each" }, { context }),
  ).rejects.toMatchObject(refused);
  // What an agent may propose names no mode: only a person makes such a tool.
  const unknown = { code: "BAD_REQUEST", message: expect.stringContaining("signInMode") as string };
  await expect(call(router.tools.add, { ...http, signInMode: "each" } as typeof http, { context })).rejects.toMatchObject(unknown);
  const gmail = { catalogId: "gmail" };
  await expect(call(router.tools.addFromCatalog, { ...gmail, signInMode: "each" } as typeof gmail, { context })).rejects.toMatchObject(unknown);
  for (const catalogId of ["github", "imap", "fetch"])
    await expect(call(router.tools.installFromCatalog, { catalogId, settings: {}, signInMode: "each" }, { context })).rejects.toMatchObject(refused);
  expect(await owner.db.select().from(tools)).toEqual([]);

  const installed = await call(router.tools.installFromCatalog, { catalogId: "gmail", name: "Mine", settings: {}, signInMode: "each" }, { context });
  expect(installed).toMatchObject({ tool: { signInMode: "each" } });
  // Without the choice, as ever.
  expect(await call(router.tools.addFromCatalog, { catalogId: "gmail", name: "Ours" }, { context })).toMatchObject({ signInMode: "shared" });
  await owner.db.insert(tools).values({ id: "tool_keys", workspaceId: owner.workspaceId, kind: "http", ...http, auth: "headers" });
  await expect(call(router.tools.setSignInMode, { id: "tool_keys", mode: "each" }, { context })).rejects.toMatchObject(refused);
  expect((await toolRow(owner, "tool_keys")).signInMode).toBe("shared");
});

test.each([
  ["another address", (ctx: Ctx, id: string, url: string) => call(router.tools.update, { id, url }, { context: ctx })],
  ["another transport", (ctx: Ctx, id: string) => call(router.tools.update, { id, transport: "sse" }, { context: ctx })],
  ["another client", (ctx: Ctx, id: string) => call(router.tools.authorize, { id, client: GIVEN }, { context: ctx })],
])("%s ends every person's sign-in, and a refresh under way saves nothing", async (_, change) => {
  let during: (() => Promise<unknown>) | undefined;
  const beforeToken = async () => {
    const run = during;
    during = undefined;
    await run?.();
  };
  const { as, mcp } = await server({ metadataDocuments: true, client: { id: GIVEN.clientId, secret: GIVEN.clientSecret }, beforeToken });
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await connect(sam, id);
  as.expireAccessTokens();
  during = () => change(owner, id, "https://elsewhere.example.com/mcp");
  await call(router.tools.refresh, { id }, { context: pat }).catch(() => undefined);
  expect((await who(owner, id)).filter(([user]) => user !== owner.ownerId)).toEqual([]);
});

test("a tool that leaves OAuth ends every person's sign-in and is shared again", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await call(router.tools.update, { id, auth: "none" }, { context: owner });
  expect(await signIns(owner, id)).toEqual([]);
  expect((await toolRow(owner, id)).signInMode).toBe("shared");
  expect((await audits(owner, id)).at(-1)).toEqual([owner.ownerId, "tool.updated", { operation: "signed-out" }]);
});

test("the client a manager entered stays the tool's: each person signs in with it, bound to its server, and no person's row holds it", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await expect(call(router.tools.authorize, { id, client: GIVEN }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await connect(owner, id, GIVEN);
  await connect(pat, id);
  expect(as.tokenRequests).toHaveLength(2);
  expect((await toolRow(owner, id)).oauthClientId).toBe(GIVEN.clientId);
  expect(openState(owner.secrets, id, (await toolRow(owner, id)).oauthSealed).entered).toEqual({
    client_id: GIVEN.clientId,
    client_secret: GIVEN.clientSecret,
    issuer: as.url,
  });
  for (const ctx of [owner, pat]) {
    const state = openState(ctx.secrets, id, (await mine(ctx, id)).oauthSealed, ctx.ownerId);
    expect(state.entered).toBeUndefined();
    expect(JSON.stringify(state)).not.toContain(GIVEN.clientSecret);
  }
  // A refresh uses the tool's client too.
  as.expireAccessTokens();
  expect(await call(router.tools.refresh, { id }, { context: pat })).toMatchObject({ actionsError: null });
});

test("every call of a tool where each person signs in fails closed, even for someone connected", async () => {
  const { mcp } = await server();
  const { owner } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  await call(router.tools.refresh, { id }, { context: owner });
  const sent = mcp.requests.length;
  const called = await new InstalledTools(owner.db, owner.secrets, owner.tools).call(await toolRow(owner, id), "echo", {}, AbortSignal.timeout(5000));
  expect(called).toEqual({ ok: false, error: stored("tools.fail.ownAccounts", { name: "Mail" }) });
  expect(mcp.requests).toHaveLength(sent);
});

test("a poll of a tool where each person signs in is skipped with the same reason", async () => {
  const { mcp } = await server();
  const { owner } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  await call(router.tools.refresh, { id }, { context: owner });
  const cloud = { type: "cloud" as const, name: "API", kind: "anthropic" as const, apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [id] }, { context: owner });
  await givePermissions(owner.db, agent.id, id, { unasked: ["echo"], denied: [], chosen: true });
  const config = { kind: "poll" as const, toolId: id, action: "echo", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
  const trigger = await call(router.triggers.create, { agentId: agent.id, name: "New", instructions: "Read.", config }, { context: owner });
  const engine = new Engine(owner.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const caller = pollCaller(new InstalledTools(owner.db, owner.secrets, owner.tools), { call: () => Promise.reject(new Error("no runner")) });
  const scheduler = new Scheduler(owner.db, engine, { now: () => new Date(Date.now() + 600_000), polls: caller });
  const sent = mcp.requests.length;
  await scheduler.poll();
  const [last] = await owner.db.select().from(polls).where(eq(polls.triggerId, trigger.id)).orderBy(desc(polls.at));
  expect(last).toMatchObject({ status: "skipped", message: stored("tools.fail.ownAccounts", { name: "Mail" }) });
  expect(mcp.requests).toHaveLength(sent);
});

test("a listing uses the account of who asks, and is refused without one, leaving nothing on the tool", async () => {
  const { as, mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  const sent = mcp.requests.length;
  const refused = { code: "BAD_REQUEST", data: { key: "tools.fail.connectYours" } };
  await expect(call(router.tools.refresh, { id }, { context: sam })).rejects.toMatchObject(refused);
  await expect(call(router.tools.refresh, { id }, { context: owner })).rejects.toMatchObject(refused);
  expect(mcp.requests).toHaveLength(sent);
  expect((await toolRow(owner, id)).actionsError).toBeNull();
  await call(router.tools.refresh, { id }, { context: pat });
  expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${await tokenOf(pat, id)}`);

  // Pat's grant stops working: theirs to sign in again, and Sam's listing goes on.
  await connect(sam, id);
  const state = openState(owner.secrets, id, (await mine(pat, id)).oauthSealed, "pat");
  const pats = personStore(owner.db, owner.secrets, await toolRow(owner, id), await mine(pat, id));
  await pats.change((s) => void delete s.issuers[state.current!]!.tokens!.refresh_token);
  as.expireAccessTokens();
  await expect(call(router.tools.refresh, { id }, { context: pat })).rejects.toMatchObject({ data: { key: "tools.fail.reauthorize" } });
  expect(await who(owner, id)).toEqual([
    ["pat", "reauthorize"],
    ["sam", "connected"],
  ]);
  expect((await toolRow(owner, id)).actionsError).toBeNull();
  expect(await call(router.tools.refresh, { id }, { context: sam })).toMatchObject({ actionsError: null });
});

const SAID = "No mailbox for pat's account";
/** `ctx` with a connector whose listings fail as `error`. */
const failing = (ctx: Ctx, error: Error): Ctx => ({ ...ctx, tools: { ...ctx.tools, listActions: () => Promise.reject(error) } });
const saying = () => new ToolError("tools.fail.answeredSaying", { host: "mail.example.com", status: 500, said: SAID });

test("why a person's listing failed is said to them alone: not on the tool, in the log nor in the Audit", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  const t = await captureTelemetry();
  // The listing the callback makes, then one asked for.
  await connect(failing(pat, saying()), id);
  await expect(call(router.tools.refresh, { id }, { context: failing(pat, saying()) })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "tools.fail.answeredSaying", values: { said: SAID } },
  });
  await expect(call(router.tools.refresh, { id }, { context: failing(pat, new Error(SAID)) })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "tools.fail.listFailed" },
  });
  expect(await toolRow(owner, id)).toMatchObject({ actionsError: null, actions: [], refreshedAt: null });
  expect(await get(pat, id)).toMatchObject({ mine: { status: "connected", error: stored("tools.fail.listFailed") } });
  for (const other of [owner, sam]) expect(JSON.stringify(await get(other, id))).not.toContain(SAID);
  expect(JSON.stringify(await audits(owner, id))).not.toContain(SAID);
  const failed = t.logs().filter((l) => l.body === "tools.refresh failed");
  expect(failed.map((l) => [l.attributes.ref, l.attributes["error.type"]])).toEqual([
    [id, "ToolError"],
    [id, "Error"],
  ]);
  expect(JSON.stringify([t.logs().map((l) => [l.body, l.attributes]), t.spans().map((s) => [s.attributes, s.events])])).not.toContain(SAID);
  // The next that works leaves nothing of it.
  expect(await call(router.tools.refresh, { id }, { context: pat })).toMatchObject({ mine: { error: null }, actions: [] });
});

test("a shared tool keeps why its listing failed for everyone, until it is switched to each person's account", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  expect(await call(router.tools.refresh, { id }, { context: failing(pat, saying()) })).toMatchObject({ actionsError: saying().stored });
  expect(await call(router.tools.setSignInMode, { id, mode: "each" }, { context: owner })).toMatchObject({ actionsError: null });
});

/** `ctx` with a connector that lists `names`, those in `leftOut` too large to be called; `during` runs before it answers. */
const listing = (ctx: Ctx, names: string[], { leftOut = [], during }: { leftOut?: string[]; during?: () => Promise<unknown> } = {}): Ctx => ({
  ...ctx,
  tools: {
    ...ctx.tools,
    listActions: async () => {
      await during?.();
      const schema = { inputSchema: { type: "object" }, description: `As ${ctx.ownerId} sees it` };
      return [...names.map((name) => ({ name, ...schema })), ...leftOut.map((name) => ({ name, ...schema, leftOut: true as const }))];
    },
  },
});

/** An agent that has the tool and runs `names` without asking; gives the names it still does. */
async function clerk(owner: Ctx, id: string, names: string[]) {
  const cloud = { type: "cloud" as const, name: "API", kind: "anthropic" as const, apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [id] }, { context: owner });
  await givePermissions(owner.db, agent.id, id, { unasked: names });
  return async () =>
    (
      await owner.db
        .select({ action: agentToolDecisions.action })
        .from(agentToolDecisions)
        .where(and(eq(agentToolDecisions.agentId, agent.id), eq(agentToolDecisions.decision, "run")))
    )
      .map((r) => r.action)
      .sort();
}
const refresh = (ctx: Ctx, id: string) => call(router.tools.refresh, { id }, { context: ctx });

test("where each person signs in, a member's sign-in and Refresh leave the tool's row and agents' Runs as they were", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  await refresh(listing(owner, ["read", "send"], { leftOut: ["huge"] }), id);
  const runs = await clerk(owner, id, ["read", "send"]);
  const before = await toolRow(owner, id);
  expect(before.actions.map((a) => a.name)).toEqual(["read", "send"]);

  await connect(listing(pat, ["read"]), id);
  await connect(listing(sam, ["read", "send", "archive"], { leftOut: ["vast"] }), id);
  for (const ctx of [listing(pat, ["read"]), listing(sam, ["read", "send", "archive"])]) {
    const shown = await refresh(ctx, id);
    expect(shown.actions).toEqual(before.actions);
    expect(shown).not.toHaveProperty("storedFromMine");
  }
  expect(await toolRow(owner, id)).toEqual(before);
  expect(await runs()).toEqual(["read", "send"]);
});

test("a manager's Refresh where each person signs in replaces the tool's list with their account's, and says so; their sign-in alone doesn't", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(listing(owner, ["read"]), id);
  expect(await toolRow(owner, id)).toMatchObject({ actions: [], refreshedAt: null });
  expect(await refresh(listing(owner, ["read", "send"], { leftOut: ["huge"] }), id)).toMatchObject({ storedFromMine: true });
  const runs = await clerk(owner, id, ["read", "send"]);
  const before = await toolRow(owner, id);

  // What a page knows before it asks: the tool's mode, and `people`, which only a manager is given.
  expect(await get(owner, id)).toMatchObject({ signInMode: "each", people: expect.any(Array) as unknown[] });
  expect(await get(pat, id)).not.toHaveProperty("people");
  const shown = await refresh(listing(owner, ["read", "archive"]), id);
  expect(shown).toMatchObject({ storedFromMine: true, actionsLeftOut: [], actions: [{ name: "read" }, { name: "archive" }] });
  const row = await toolRow(owner, id);
  expect(row.actions.map((a) => a.name)).toEqual(["read", "archive"]);
  expect(row.permissionRevision).toBe(before.permissionRevision + 1);
  expect(await runs()).toEqual(["read"]);
});

test.each<[string, (owner: Ctx, max: Ctx, id: string) => Promise<unknown>]>([
  ["its person disconnects", (_, max, id) => call(router.tools.disconnectMine, { id }, { context: max })],
  [
    "its person is removed",
    (owner) => call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "max" }, { context: owner }),
  ],
  [
    "its person no longer manages the workspace",
    (owner) => owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "max")),
  ],
  ["the tool becomes shared", (owner, _, id) => call(router.tools.setSignInMode, { id, mode: "shared" }, { context: owner })],
])("a manager's Refresh under way as %s stores nothing", async (_, change) => {
  const { mcp } = await server();
  const { owner } = await people();
  const max = { ...(await personContext(owner, "max", "manager")), tools: owner.tools };
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  await refresh(listing(owner, ["read", "send"]), id);
  await connect(max, id);
  const before = await toolRow(owner, id);
  const during = () => change(owner, max, id);
  // Someone removed meanwhile may be refused the answer too: only what is stored counts.
  const shown = await refresh(listing(max, ["mine"], { during }), id).catch(() => null);
  expect(shown ?? {}).not.toHaveProperty("storedFromMine");
  const { actions, actionsError, refreshedAt, permissionRevision } = before;
  expect(await toolRow(owner, id)).toMatchObject({ actions, actionsError, refreshedAt, permissionRevision });
});

test.each(["works", "fails"])(
  "a member's listing that %s once they disconnected and started again leaves nothing on the tool nor in their new sign-in",
  async (how) => {
    const { mcp } = await server();
    const { owner, pat } = await people();
    const { id } = await make(owner, mcp.url);
    await connect(pat, id);
    const before = await toolRow(owner, id);
    let started: unknown;
    const during = async () => {
      await call(router.tools.disconnectMine, { id }, { context: pat });
      await start(pat, id);
      started = await signIns(owner, id);
      if (how === "fails") throw saying();
    };
    await refresh(listing(pat, ["mine"], { during }), id).catch(() => undefined);
    expect(await toolRow(owner, id)).toEqual(before);
    expect(await signIns(owner, id)).toEqual(started);
  },
);

test("a catalog tool where each person signs in keeps the catalog's actions through a person's sign-in and Refresh", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  for (const catalogId of ["gmail", "microsoft-mail"]) {
    const made = await call(router.tools.installFromCatalog, { catalogId, name: catalogId, settings: {}, signInMode: "each" }, { context: owner });
    const { id, actions } = (made as Extract<typeof made, { tool: unknown }>).tool;
    expect(actions.length).toBeGreaterThan(0);
    // The entry's own server is never reached.
    await owner.db.update(tools).set({ url: mcp.url }).where(eq(tools.id, id));
    await connect(listing(pat, ["mine"]), id);
    expect(await refresh(listing(pat, ["mine"]), id)).toMatchObject({ actions, mine: { status: "connected", error: null } });
    expect(await toolRow(owner, id)).toMatchObject({ actions, refreshedAt: null });
  }
});

test("a tool whose address must be replaced still says so once each person signs in", async () => {
  const { owner } = await people();
  const { id } = await make(owner, "https://mail.example.com/mcp", "shared");
  await owner.db.update(tools).set({ urlSealed: "sealed", oauthStatus: "reauthorize" }).where(eq(tools.id, id));
  const switched = await call(router.tools.setSignInMode, { id, mode: "each" }, { context: owner });
  expect(switched).toMatchObject({ signInMode: "each", oauthStatus: "reauthorize", signIn: "needed" });
});

test("a person lets their triggers use their own sign-in, and only once they have one", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await expect(call(router.tools.setForTriggers, { id, on: true }, { context: sam })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await call(router.tools.setForTriggers, { id, on: true }, { context: pat })).toMatchObject({ mine: { status: "connected", forTriggers: true } });
  await call(router.tools.setForTriggers, { id, on: true }, { context: pat });
  await connect(sam, id);
  expect((await signIns(owner, id)).map((s) => s.forTriggers)).toEqual([true, false]);
  await call(router.tools.setForTriggers, { id, on: false }, { context: pat });
  expect((await audits(owner, id)).filter(([, action]) => action === "tool.updated")).toEqual([
    ["pat", "tool.updated", { operation: "for-triggers", status: "on", userId: "pat" }],
    ["pat", "tool.updated", { operation: "for-triggers", status: "off", userId: "pat" }],
  ]);
  const shared = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: owner });
  const refused = { code: "BAD_REQUEST", data: { key: "tools.notOwnAccounts" } };
  await expect(call(router.tools.setForTriggers, { id: shared.id, on: true }, { context: pat })).rejects.toMatchObject(refused);
  await expect(call(router.tools.disconnectMine, { id: shared.id }, { context: pat })).rejects.toMatchObject(refused);
});

test("a manager reads who is connected by name only; a member reads their own alone; a shared tool shows neither", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await start(sam, id);
  const token = await tokenOf(pat, id);
  const managed = await get(owner, id);
  const { people: listed } = managed as { people: { name: string; connected: boolean }[] };
  expect(listed.map((p) => Object.keys(p))).toEqual(listed.map(() => ["name", "connected"]));
  expect(listed).toEqual(
    expect.arrayContaining([
      { name: "pat", connected: true },
      { name: "sam", connected: false },
    ]),
  );
  expect(listed).toHaveLength(3);
  const [inList] = await call(router.tools.list, undefined, { context: owner });
  expect(inList).toEqual(managed);
  const seen = await get(pat, id);
  expect(seen).toMatchObject({ mine: { status: "connected", forTriggers: false } });
  expect(seen).not.toHaveProperty("people");
  expect((await call(router.tools.list, undefined, { context: pat }))[0]).not.toHaveProperty("people");
  for (const shown of [managed, seen]) {
    expect(JSON.stringify(shown)).not.toContain(token);
    expect(JSON.stringify(shown)).not.toContain("@example.com");
  }
  const shared = await call(router.tools.addFromCatalog, { catalogId: "gmail" }, { context: owner });
  expect(shared.signInMode).toBe("shared");
  expect(shared).not.toHaveProperty("mine");
  expect(shared).not.toHaveProperty("people");
});

test("removing a person from a workspace deletes their sign-ins there only; from the organization, everywhere", async () => {
  const { owner } = await people();
  const { b } = await secondWorkspace(owner);
  const oauth = { kind: "http", url: "https://mail.example.com/mcp", transport: "streamable-http", auth: "oauth", signInMode: "each" } as const;
  await owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  await owner.db.insert(tools).values([
    { id: "tool_a", workspaceId: owner.workspaceId, name: "A", ...oauth },
    { id: "tool_b", workspaceId: "ws_b", name: "B", ...oauth },
  ]);
  const at = (workspaceId: string, toolId: string, userId: string) => ({ id: `${toolId}_${userId}`, workspaceId, toolId, userId, oauthSealed: "x" });
  const left = async () => (await owner.db.select({ id: toolSignIns.id }).from(toolSignIns).orderBy(asc(toolSignIns.id))).map((s) => s.id);
  await owner.db.insert(toolSignIns).values(
    [at(owner.workspaceId, "tool_a", "pat"), at("ws_b", "tool_b", "pat"), at(owner.workspaceId, "tool_a", "sam")].map((s) => ({
      ...s,
      oauthStatus: "connected" as const,
    })),
  );
  await call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: "ws_b", userId: "pat" }, { context: b });
  expect(await left()).toEqual(["tool_a_pat", "tool_a_sam"]);
  await call(router.organization.removeMember, { userId: "pat" }, { context: inOrganization(owner) });
  expect(await left()).toEqual(["tool_a_sam"]);
});

test("an owner who hands the organization over keeps their sign-ins only where they are assigned", async () => {
  const { owner } = await people();
  const oauth = { kind: "http", url: "https://mail.example.com/mcp", transport: "streamable-http", auth: "oauth", signInMode: "each" } as const;
  await owner.db.insert(tools).values({ id: "tool_a", workspaceId: owner.workspaceId, name: "A", ...oauth });
  await owner.db
    .insert(toolSignIns)
    .values({ id: "s", workspaceId: owner.workspaceId, toolId: "tool_a", userId: owner.ownerId, oauthSealed: "x", oauthStatus: "connected" });
  await owner.db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, owner.ownerId)));
  await call(router.organization.transferOwnership, { userId: "pat" }, { context: inOrganization(owner) });
  expect(await owner.db.select({ role: organizationMembers.role }).from(organizationMembers).where(eq(organizationMembers.userId, "pat"))).toEqual([
    { role: "owner" },
  ]);
  expect(await owner.db.select().from(toolSignIns)).toEqual([]);
});

test("each new procedure leaves its span, its count and a log with ids and kinds only", async () => {
  const { mcp } = await server();
  const { owner } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  const token = await tokenOf(owner, id);
  const t = await captureTelemetry();
  await call(router.tools.setForTriggers, { id, on: true }, { context: owner });
  await call(router.tools.disconnectMine, { id }, { context: owner });
  await call(router.tools.setSignInMode, { id, mode: "shared" }, { context: owner });
  await expect(call(router.tools.disconnectMine, { id }, { context: owner })).rejects.toThrow();
  const steps = ["for-triggers", "disconnect", "mode", "disconnect"];
  const spans = t.spans().filter((s) => s.name.startsWith("tool.oauth."));
  expect(spans.map((s) => [s.name, s.attributes["dispand.result"]])).toEqual(steps.map((s, i) => [`tool.oauth.${s}`, i === 3 ? "refused" : "ok"]));
  const logged = t.logs().filter((l) => l.body === "tool sign-in changed");
  expect(logged.map((l) => l.attributes)).toMatchObject(
    steps.map((s, i) => ({ "dispand.tool.id": id, "dispand.oauth.step": s, "dispand.result": i === 3 ? "refused" : "ok" })),
  );
  expect(JSON.stringify([spans.map((s) => s.attributes), logged.map((l) => l.attributes)])).not.toContain(token);
});
