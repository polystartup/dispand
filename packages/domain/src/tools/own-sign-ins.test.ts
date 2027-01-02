import { call } from "@orpc/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import {
  type AccountShown,
  agentToolDecisions,
  agents,
  agentTools,
  audit,
  organizationMembers,
  pollItems,
  tools,
  toolSignInAgents,
  toolSignIns,
  triggers,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { SecretError } from "../secrets.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { connectedOn, openedTo } from "../triggers/private-use.ts";
import { type Access, ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { createMcpConnector, ToolError } from "./mcp.ts";
import { finishToolAuthorization } from "./oauth.ts";
import { openState, personStore } from "./oauth-store.ts";
import { views } from "./store.ts";
import { startFakeAuthServer } from "./test-auth-server.ts";
import { startFakeMcp, type FakeAction } from "./test-server.ts";

// A tool of private accounts: everyone's own, kept apart (its calls: `own-sign-in-calls.test.ts`).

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

const make = (ctx: Ctx, url: string, signInMode: "shared" | "private" = "private") =>
  call(router.tools.create, { name: "Mail", url, transport: "streamable-http", headers: {}, auth: "oauth", signInMode }, { context: ctx });

async function browser(url: string): Promise<URLSearchParams> {
  // the test follows only the sign-in URL its own server built, to a stub provider (a Semgrep false positive)
  // nosemgrep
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
/** The sign-ins there are: one that ended leaves an emptied row (`endOwn`). */
const signIns = (ctx: Ctx, id: string) =>
  ctx.db
    .select()
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, id), isNotNull(toolSignIns.oauthSealed)))
    .orderBy(asc(toolSignIns.userId));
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
  // Its server registers a client itself: the tool is set up, and what waits is Pat's own sign-in.
  expect(await get(pat, id)).toMatchObject({ signInMode: "private", signIn: "needed", oauthStatus: "authorize", mine: null });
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

test("connecting again is another sign-in: no agent has used it, and it goes by an id of its own", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  const [first] = await signIns(owner, id);
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const { agentId } = await stemOf(owner, harnessId);
  await owner.db.insert(toolSignInAgents).values({ signInId: first!.id, agentId });
  await connect(pat, id);
  const [second] = await signIns(owner, id);
  expect(second!.id).not.toBe(first!.id);
  expect(await owner.db.select().from(toolSignInAgents)).toEqual([]);
  // The new one works.
  await call(router.tools.refresh, { id }, { context: pat });
  expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${await tokenOf(pat, id)}`);
});

/** Pat's private account with an agent allowed, one removed and a trigger opened to it, on a server that says whose account it is (`says`). */
async function allowed() {
  const says: { account: string | undefined } = { account: "ada" };
  const { as, mcp } = await server({ metadataDocuments: true, account: () => says.account });
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const agentOf = (name: string) => call(router.agents.create, { name, harnessId, systemPrompt: "", toolIds: [id] }, { context: owner });
  const [clerk, scout] = [await agentOf("Clerk"), await agentOf("Scout")];
  await connect(pat, id);
  const config = { kind: "schedule" as const, cron: "0 9 * * 1", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "Work.", config, accounts: await connectedOn(owner.db, "pat", [id]) },
    { context: pat },
  );
  const { id: signInId } = await mine(pat, id);
  await owner.db.insert(toolSignInAgents).values([
    { signInId, agentId: clerk.id },
    { signInId, agentId: scout.id, removed: true },
  ]);
  /** The agents allowed, and whether the trigger is opened to the account there is now. */
  const opened = async () => {
    const [row] = await owner.db.select().from(triggers).where(eq(triggers.id, trigger.id));
    return [
      (await owner.db.select().from(toolSignInAgents)).filter((p) => !p.removed).map((p) => p.agentId === clerk.id && p.signInId === signInId),
      await openedTo(owner.db, row!, id),
    ];
  };
  const removed = async () => (await owner.db.select().from(toolSignInAgents)).filter((p) => p.removed).map((p) => p.agentId === scout.id);
  /** Signs in again, as `account`, once the sign-in stopped working. */
  const again = async (account: string | undefined) => {
    says.account = account;
    await owner.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
    await connect(pat, id);
  };
  expect(await opened()).toEqual(KEPT);
  return { as, mcp, owner, pat, sam, id, says, opened, removed, again };
}
type Allowed = Awaited<ReturnType<typeof allowed>>;
const KEPT = [[true], true];
const ENDED = [[], false];

test.each<[string, typeof KEPT | typeof ENDED, "kept" | "ended" | undefined, (s: Allowed) => Promise<unknown>]>([
  [
    "a token refresh keeps",
    KEPT,
    undefined,
    async ({ as, pat, id }) => {
      const before = await tokenOf(pat, id);
      as.expireAccessTokens();
      expect(await call(router.tools.refresh, { id }, { context: pat })).toMatchObject({ mine: { error: null } });
      expect(await tokenOf(pat, id)).not.toBe(before);
    },
  ],
  ["signing in again to the same account keeps", KEPT, "kept", (s) => s.again("ada")],
  [
    "signing in again to the same account after its tokens were refreshed keeps",
    KEPT,
    "kept",
    async (s) => {
      s.as.expireAccessTokens();
      await call(router.tools.refresh, { id: s.id }, { context: s.pat });
      await s.again("ada");
    },
  ],
  ["signing in again to the same account while it works keeps", KEPT, "kept", ({ pat, id }) => connect(pat, id)],
  ["signing in again to another account ends", ENDED, "ended", (s) => s.again("eve")],
  ["signing in again where the server doesn't say which account ends", ENDED, "ended", (s) => s.again(undefined)],
  [
    "a sign-in that fails, then one to the same account, keeps",
    KEPT,
    "kept",
    async (s) => {
      const refused = new URLSearchParams({ state: (await start(s.pat, s.id)).get("state")!, error: "access_denied" });
      expect(await finishToolAuthorization(s.pat, "pat", refused)).toMatchObject({ ok: false });
      await s.again("ada");
    },
  ],
  [
    "disconnecting ends, the same account connected next included,",
    ENDED,
    undefined,
    async ({ pat, id }) => {
      await call(router.tools.disconnectMine, { id }, { context: pat });
      await connect(pat, id);
    },
  ],
  [
    "leaving the workspace ends",
    ENDED,
    undefined,
    ({ owner }) =>
      call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "pat" }, { context: owner }),
  ],
  ["a new address ends", ENDED, undefined, ({ owner, id }) => call(router.tools.update, { id, url: "https://elsewhere.example.com/mcp" }, { context: owner })],
])("%s what a person allowed on their private account", async (name, after, says, change) => {
  const s = await allowed();
  await change(s);
  expect(await s.opened()).toEqual(after);
  if (name.startsWith("leaving")) return;
  // An agent they removed stays so, and what happened is said to them alone.
  expect(await s.removed()).toEqual([true]);
  expect((await get(s.pat, s.id)).mine?.renewed).toBe(says);
  expect(JSON.stringify([await get(s.owner, s.id), await get(s.sam, s.id)])).not.toContain("renewed");
});

/** Pat's trigger on an agent that has the tool, on which `accounts` were shown as it was made; whether it is opened to the account there is now, and how the page allows it. */
async function triggerOf(owner: Ctx, pat: Ctx, id: string, accounts: AccountShown[]) {
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const agent = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "", toolIds: [id] }, { context: owner });
  const config = { kind: "schedule" as const, cron: "0 9 * * 1", timezone: "UTC" };
  const trigger = await call(router.triggers.create, { agentId: agent.id, name: "Morning", instructions: "Work.", config, accounts }, { context: pat });
  return {
    opened: async () => openedTo(owner.db, (await owner.db.select().from(triggers).where(eq(triggers.id, trigger.id)))[0]!, id),
    without: async () => (await call(router.triggers.get, { id: trigger.id }, { context: pat })).withoutAccount,
    allow: (accounts: AccountShown[]) => call(router.triggers.allowAccount, { id: trigger.id, accounts, access: "private" }, { context: pat }),
    shown: () => connectedOn(owner.db, "pat", [id]),
  };
}

test("a trigger allowed before its owner connects uses no account they connect next, the first one or one after another ended, until they allow it there", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  // Its row as the flow begins, which the first account keeps: named before that is connected, it allows nothing.
  await start(pat, id);
  const begun = [{ tool: id, signIn: (await mine(pat, id)).id }];
  const { opened, without, allow, shown } = await triggerOf(owner, pat, id, begun);
  await connect(pat, id);
  expect(await shown()).toEqual(begun);
  expect([await opened(), await without()]).toEqual([false, [id]]);
  await allow(await shown());
  expect([await opened(), await without()]).toEqual([true, undefined]);
  await call(router.tools.disconnectMine, { id }, { context: pat });
  expect(await opened()).toBe(false);
  // Nor by a page still open on the one that ended.
  await connect(pat, id);
  await allow(begun);
  expect(await opened()).toBe(false);
  await allow(await shown());
  expect(await opened()).toBe(true);
  await connect(pat, id);
  expect(await opened()).toBe(false);
});

test("signing in again to the same account keeps when it was made: an item that waits, and mail that came meanwhile, still start their Jobs", async () => {
  const s = await allowed();
  const { db } = s.owner;
  const holders = await db.select().from(agents);
  const clerk = holders.find((a) => a.name === "Clerk");
  await db
    .update(tools)
    .set({ actions: [{ name: "echo", description: "", inputSchema: { type: "object" }, readOnly: true }] })
    .where(eq(tools.id, s.id));
  for (const agent of holders) await givePermissions(db, agent.id, s.id, { unasked: ["echo"], denied: [], chosen: true });
  const config = { kind: "poll" as const, toolId: s.id, action: "echo", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
  const poll = await call(
    router.triggers.create,
    { agentId: clerk!.id, name: "Mail", instructions: "Work.", config, rateCap: 1, accounts: await connectedOn(db, "pat", [s.id]) },
    { context: s.pat },
  );
  const mailbox: { id: string }[] = [];
  let ahead = 0;
  const polls = { call: () => Promise.resolve({ ok: true as const, data: { items: [...mailbox] }, hasMore: false }) };
  const scheduler = new Scheduler(db, s.owner.engine, { now: () => new Date(Date.now() + ahead), polls });
  const tick = async () => {
    ahead += 6 * 60_000;
    await scheduler.tick();
  };
  const items = async () => Object.fromEntries((await db.select().from(pollItems).where(eq(pollItems.triggerId, poll.id))).map((i) => [i.itemId, i.status]));
  await tick();
  mailbox.push({ id: "m1" }, { id: "m2" });
  await tick();
  expect(await items()).toEqual({ m1: "started", m2: "deferred" });
  // Later than all it found so far.
  const later = { ...s.pat, now: () => new Date(Date.now() + ahead + 60_000) };
  const { createdAt } = await mine(s.pat, s.id);
  mailbox.push({ id: "m3" });
  await connect(later, s.id);
  expect((await mine(s.pat, s.id)).createdAt).toEqual(createdAt);
  await call(router.triggers.update, { id: poll.id, rateCap: 60 }, { context: s.pat });
  await tick();
  expect(await items()).toEqual({ m1: "started", m2: "started", m3: "started" });
  // Another account is another sign-in, made then.
  s.says.account = "eve";
  await connect(later, s.id);
  expect((await mine(s.pat, s.id)).createdAt.getTime()).toBeGreaterThan(createdAt.getTime());
});

test("a sign-in begun and never finished, then disconnected, is no account: a trigger that names it uses none, nor the first one made", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  const left = await start(pat, id);
  const { opened } = await triggerOf(owner, pat, id, [{ tool: id, signIn: (await mine(pat, id)).id }]);
  await call(router.tools.disconnectMine, { id }, { context: pat });
  // The flow left is over: it connects nothing.
  expect(await finishToolAuthorization(pat, "pat", left)).toMatchObject({ ok: false });
  expect(await opened()).toBe(false);
  await connect(pat, id);
  expect(await opened()).toBe(false);
});

test("an account the server didn't name at the last sign-in can't be told to be the same: what was allowed ends, once", async () => {
  const s = await allowed();
  await s.again(undefined);
  const { id: unnamed } = await mine(s.pat, s.id);
  await s.again("ada");
  const { id: named } = await mine(s.pat, s.id);
  expect(named).not.toBe(unnamed);
  await s.again("ada");
  expect((await mine(s.pat, s.id)).id).toBe(named);
});

test.each(["shared", "private"] as const)("the callback of a %s tool finishes a flow only for the person who started it", async (mode) => {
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
  expect(await who(owner, id)).toEqual(mode === "private" ? [["pat", "connected"]] : []);
  expect((await toolRow(owner, id)).oauthStatus).toBe(mode === "private" ? "authorize" : "connected");
});

test("a person's failed sign-in says why to them on the tool's page, until they start another, and nothing to anyone else", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  const params = await start(pat, id);
  const refused = new URLSearchParams({ state: params.get("state")!, error: "access_denied" });
  expect(await finishToolAuthorization(pat, "pat", refused)).toEqual({ toolId: id, ok: false });
  const reason = stored("tools.fail.signInRefused");
  expect(await get(pat, id)).toMatchObject({ actionsError: null, mine: { status: "authorize", error: reason } });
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

test("only a tool that signs in with OAuth, or a mailbox, takes private accounts: refused as it is made", async () => {
  const { owner } = await people();
  const refused = { code: "BAD_REQUEST", data: { key: "tools.notOauth" } };
  const http = { name: "Open", url: "https://open.example.com/mcp", transport: "streamable-http" as const };
  const context = owner;
  await expect(call(router.tools.create, { ...http, headers: {}, signInMode: "private" }, { context })).rejects.toMatchObject(refused);
  await expect(call(router.tools.create, { ...http, headers: { a: "b" }, auth: "headers", signInMode: "private" }, { context })).rejects.toMatchObject(refused);
  await expect(
    call(router.tools.create, { kind: "runner", name: "Files", runnerId: "r", runnerTool: "files", signInMode: "private" }, { context }),
  ).rejects.toMatchObject(refused);
  // What an agent may propose names no mode: only a person makes such a tool.
  const unknown = { code: "BAD_REQUEST", message: expect.stringContaining("signInMode") as string };
  await expect(call(router.tools.add, { ...http, signInMode: "private" } as typeof http, { context })).rejects.toMatchObject(unknown);
  const gmail = { catalogId: "gmail" };
  await expect(call(router.tools.addFromCatalog, { ...gmail, signInMode: "private" } as typeof gmail, { context })).rejects.toMatchObject(unknown);
  // A mailbox signs each person in with their own password (`own-mailbox.test.ts`).
  for (const catalogId of ["github", "fetch"])
    await expect(call(router.tools.installFromCatalog, { catalogId, settings: {}, signInMode: "private" }, { context })).rejects.toMatchObject(refused);
  expect(await owner.db.select().from(tools)).toEqual([]);

  const installed = await call(router.tools.installFromCatalog, { catalogId: "gmail", name: "Mine", settings: {}, signInMode: "private" }, { context });
  expect(installed).toMatchObject({ tool: { signInMode: "private" } });
  // Without the choice, as ever.
  expect(await call(router.tools.addFromCatalog, { catalogId: "gmail", name: "Ours" }, { context })).toMatchObject({ signInMode: "shared" });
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

test("a tool keeps the mode it was made with: one of private accounts never leaves OAuth, and nothing switches either", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  for (const auth of ["none", "headers"] as const)
    await expect(call(router.tools.update, { id, auth }, { context: owner })).rejects.toMatchObject({ data: { key: "tools.privateOauth" } });
  expect(await who(owner, id)).toEqual([["pat", "connected"]]);
  expect(await toolRow(owner, id)).toMatchObject({ signInMode: "private", auth: "oauth" });
  expect(Object.keys(router.tools).filter((name) => /mode|trigger/i.test(name))).toEqual([]);
});

test("a workspace has one tool of private accounts per catalog entry, or per address and transport", async () => {
  const { owner } = await people();
  const { a, b } = await secondWorkspace(owner);
  const taken = { code: "CONFLICT", data: { key: "tools.privateExists" } };
  const own = (context: typeof b, name: string, url: string, transport: "streamable-http" | "sse" = "streamable-http") =>
    call(router.tools.create, { name, url, transport, headers: {}, auth: "oauth", signInMode: "private" }, { context });
  await own(a, "One", "https://one.example.com/mcp");
  await expect(own(a, "Again", "https://one.example.com/mcp")).rejects.toMatchObject(taken);
  await own(a, "Sse", "https://one.example.com/mcp", "sse");
  const two = await own(a, "Two", "https://two.example.com/mcp");
  await own(b, "One", "https://one.example.com/mcp");
  await expect(call(router.tools.update, { id: two.id, url: "https://one.example.com/mcp" }, { context: a })).rejects.toMatchObject(taken);
  const gmail = (name: string) => call(router.tools.installFromCatalog, { catalogId: "gmail", name, settings: {}, signInMode: "private" }, { context: a });
  await gmail("Mine");
  await expect(gmail("Ours")).rejects.toMatchObject(taken);
  // Shared ones, as many as wanted.
  for (const name of ["Support", "Sales"]) await call(router.tools.installFromCatalog, { catalogId: "gmail", name, settings: {} }, { context: a });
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

test("a shared tool keeps why its listing failed for everyone", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  expect(await call(router.tools.refresh, { id }, { context: failing(pat, saying()) })).toMatchObject({ actionsError: saying().stored });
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

test("on a tool of private accounts, a member's sign-in and Refresh leave the tool's row and agents' Runs as they were", async () => {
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

test("a manager's Refresh of a tool of private accounts replaces the tool's list with their account's, and says so; their sign-in alone doesn't", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(listing(owner, ["read"]), id);
  expect(await toolRow(owner, id)).toMatchObject({ actions: [], refreshedAt: null });
  expect(await refresh(listing(owner, ["read", "send"], { leftOut: ["huge"] }), id)).toMatchObject({ storedFromMine: true });
  const runs = await clerk(owner, id, ["read", "send"]);
  const before = await toolRow(owner, id);

  // What a page knows before it asks: the tool's mode, and `people`, which only a manager is given.
  expect(await get(owner, id)).toMatchObject({ signInMode: "private", people: expect.any(Array) as unknown[] });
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

test("a catalog tool of private accounts keeps the catalog's actions through a person's sign-in and Refresh", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  for (const catalogId of ["gmail", "microsoft-mail"]) {
    const made = await call(router.tools.installFromCatalog, { catalogId, name: catalogId, settings: {}, signInMode: "private" }, { context: owner });
    const { id, actions } = (made as Extract<typeof made, { tool: unknown }>).tool;
    expect(actions.length).toBeGreaterThan(0);
    // The entry's own server is never reached.
    await owner.db.update(tools).set({ url: mcp.url }).where(eq(tools.id, id));
    await connect(listing(pat, ["mine"]), id);
    expect(await refresh(listing(pat, ["mine"]), id)).toMatchObject({ actions, mine: { status: "connected", error: null } });
    expect(await toolRow(owner, id)).toMatchObject({ actions, refreshedAt: null });
  }
});

test("a tool of private accounts whose address must be replaced says so", async () => {
  const { owner } = await people();
  const { id } = await make(owner, "https://mail.example.com/mcp");
  await owner.db.update(tools).set({ urlSealed: "sealed", oauthStatus: "reauthorize" }).where(eq(tools.id, id));
  expect(await get(owner, id)).toMatchObject({ signInMode: "private", oauthStatus: "reauthorize", signIn: "needed", needsAddress: true });
});

test("a shared account is disconnected only by who connected it: its client stays, on its agent too, and the Audit has ids and kinds alone", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await call(router.tools.authorize, { id, client: GIVEN }, { context: owner });
  await connect(pat, id);
  expect((await toolRow(owner, id)).connectedBy).toBe("pat");
  const runs = await clerk(owner, id, ["echo"]);
  const before = await toolRow(owner, id);
  const refused = { code: "FORBIDDEN", data: { key: "tools.notYourAccount" } };
  for (const context of [sam, owner]) await expect(call(router.tools.disconnectMine, { id }, { context })).rejects.toMatchObject(refused);
  expect(await toolRow(owner, id)).toEqual(before);

  expect(await call(router.tools.disconnectMine, { id }, { context: pat })).toMatchObject({ oauthStatus: "authorize", enteredClientId: GIVEN.clientId });
  const after = await toolRow(owner, id);
  expect(after).toMatchObject({ connectedBy: "pat", oauthStatus: "authorize", actions: before.actions });
  expect(await get(pat, id)).toMatchObject({ connectedByMe: false });
  expect(openState(owner.secrets, id, after.oauthSealed)).toEqual({
    issuers: {},
    entered: { client_id: GIVEN.clientId, client_secret: GIVEN.clientSecret, issuer: as.url },
    signIn: expect.any(String) as string,
  });
  expect(await runs()).toEqual(["echo"]);
  expect((await audits(owner, id)).at(-1)).toEqual(["pat", "tool.updated", { operation: "signed-out" }]);
  // Nothing left to end.
  await expect(call(router.tools.disconnectMine, { id }, { context: pat })).rejects.toMatchObject(refused);

  const keys = await call(router.tools.create, { name: "Keys", url: mcp.url, transport: "streamable-http", headers: { a: "b" } }, { context: owner });
  await expect(call(router.tools.disconnectMine, { id: keys.id }, { context: pat })).rejects.toMatchObject({ data: { key: "tools.notOauth" } });
});

const notTheirs = { code: "FORBIDDEN", data: { key: "tools.notYourSignIn" } };
const askPat = { code: "FORBIDDEN", data: { key: "tools.askToReconnect", values: { name: "pat" } } };
const askManager = { code: "FORBIDDEN", data: { key: "tools.askManagerToReconnect" } };
const authorize = (context: Ctx, id: string) => call(router.tools.authorize, { id }, { context });

test("a disconnected shared account is connected again by who had connected it or a manager; another member is told whom to ask", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  await call(router.tools.disconnectMine, { id }, { context: pat });
  await expect(authorize(sam, id)).rejects.toMatchObject(askPat);
  await connect(pat, id);
  await call(router.tools.disconnectMine, { id }, { context: pat });
  await connect(owner, id);
  expect((await toolRow(owner, id)).connectedBy).toBe(owner.ownerId);

  // Pat left, then was deleted: a manager's.
  await connect(owner, id);
  await owner.db.update(tools).set({ connectedBy: "pat", oauthStatus: "authorize" }).where(eq(tools.id, id));
  await call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "pat" }, { context: owner });
  await expect(authorize(sam, id)).rejects.toMatchObject(askManager);
  await owner.db.delete(user).where(eq(user.id, "pat"));
  expect((await toolRow(owner, id)).connectedBy).toBeNull();
  await expect(authorize(sam, id)).rejects.toMatchObject(askManager);
  await connect(owner, id);
});

test("a shared account is signed in again by who connected it or a manager, and by no other member", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  const before = await toolRow(owner, id);
  await expect(authorize(sam, id)).rejects.toMatchObject(askPat);
  expect(await toolRow(owner, id)).toEqual(before);
  await connect(pat, id);
  expect((await toolRow(owner, id)).connectedBy).toBe("pat");
  await owner.db.update(tools).set({ oauthStatus: "reauthorize" }).where(eq(tools.id, id));
  await expect(authorize(sam, id)).rejects.toMatchObject(askPat);
  await connect(owner, id);
  expect((await toolRow(owner, id)).connectedBy).toBe(owner.ownerId);
  // A manager's now, no more Pat's.
  await expect(authorize(pat, id)).rejects.toMatchObject({ ...askPat, data: { key: "tools.askToReconnect", values: { name: "Ada" } } });
  // Connected before anyone's name was kept: a manager's.
  await owner.db.update(tools).set({ connectedBy: null }).where(eq(tools.id, id));
  await expect(authorize(pat, id)).rejects.toMatchObject(askManager);
  await connect(owner, id);
});

test("a shared sign-in another person started, or a shared account they began, is theirs or a manager's to go on with", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const params = await start(pat, id);
  await expect(authorize(sam, id)).rejects.toMatchObject(notTheirs);
  // Cancelled, the tool a manager added is anyone's to connect again.
  const cancelled = new URLSearchParams({ state: params.get("state")!, error: "access_denied" });
  expect(await finishToolAuthorization(pat, "pat", cancelled)).toEqual({ toolId: id, ok: false });
  await connect(sam, id);

  const { toolId, url } = await call(router.tools.connect, { id, account: "shared", name: "Support" }, { context: pat });
  const state = (await browser(url)).get("state")!;
  await finishToolAuthorization(pat, "pat", new URLSearchParams({ state, error: "access_denied" }));
  await expect(authorize(sam, toolId)).rejects.toMatchObject(notTheirs);
  await start(pat, toolId);
  await connect(owner, toolId);
});

test("a new sign-in on someone else's shared account isn't finished by a person who manages the workspace no more", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  const manager = and(eq(workspaceMembers.userId, "sam"), eq(workspaceMembers.workspaceId, owner.workspaceId));
  await owner.db.update(workspaceMembers).set({ role: "manager" }).where(manager);
  const params = await start(sam, id);
  await owner.db.update(workspaceMembers).set({ role: "member" }).where(manager);
  const tokens = async () => openState(owner.secrets, id, (await toolRow(owner, id)).oauthSealed).issuers;
  const before = await tokens();
  expect(await finishToolAuthorization(sam, "sam", params)).toEqual({ toolId: id, ok: false });
  expect(await tokens()).toEqual(before);
  expect(await toolRow(owner, id)).toMatchObject({ connectedBy: "pat", oauthStatus: "connected", actionsError: null });
});

test("a person removed while their shared sign-in finishes connects nothing", async () => {
  const { owner, pat } = await people();
  const beforeToken = async () => void (await owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat")));
  const { mcp } = await server({ metadataDocuments: true, beforeToken });
  const { id } = await make(owner, mcp.url, "shared");
  const { toolId, url } = await call(router.tools.connect, { id, account: "shared", name: "Support" }, { context: pat });
  expect(await finishToolAuthorization(pat, "pat", await browser(url))).toEqual({ toolId, ok: false });
  const row = await toolRow(owner, toolId);
  expect(row).toMatchObject({ oauthStatus: "authorize", connectedBy: null, signedInAt: null, actionsError: null });
  const { issuers } = openState(owner.secrets, toolId, row.oauthSealed);
  expect(Object.values(issuers).filter((i) => i.tokens)).toEqual([]);
  expect(await audits(owner, toolId)).toEqual([]);
});

test("a shared account never finished is its person's to connect again under its name, or to delete", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const support = (context: Ctx, from = id) => call(router.tools.connect, { id: from, account: "shared", name: "support" }, { context });
  const { toolId } = await call(router.tools.connect, { id, account: "shared", name: "Support" }, { context: pat });
  const taken = { code: "CONFLICT", data: { key: "tools.exists" } };
  await expect(support(sam)).rejects.toMatchObject(taken);
  // The same name on another server is another account.
  const other = await call(
    router.tools.create,
    { name: "Other", url: "https://other.example.com/mcp", transport: "streamable-http", headers: {}, auth: "oauth" },
    { context: owner },
  );
  await expect(support(pat, other.id)).rejects.toMatchObject(taken);
  // One that can't start this time stays as it was.
  const down = { ...pat, tools: { ...pat.tools, authorize: () => Promise.reject(new Error("down")) } };
  await expect(support(down)).rejects.toThrow();
  const again = await support(pat);
  expect(again.toolId).toBe(toolId);
  expect(await toolCount(owner)).toBe(3);

  const forbidden = { code: "FORBIDDEN", data: { key: "workspace.managerOnly" } };
  const remove = (context: Ctx, tool: string) => call(router.tools.deleteMine, { id: tool }, { context });
  for (const tool of [toolId, id]) await expect(remove(sam, tool)).rejects.toMatchObject(forbidden);
  await expect(remove(pat, id)).rejects.toMatchObject(forbidden);
  await expect(call(router.tools.delete, { id: toolId }, { context: pat })).rejects.toMatchObject(forbidden);
  await remove(pat, toolId);
  expect(await toolRow(owner, toolId)).toBeUndefined();
  expect((await audits(owner, toolId)).at(-1)).toEqual(["pat", "tool.deleted", { toolName: "Support" }]);

  // Once connected, disconnected too, it is a manager's to delete.
  const made = await add(pat, id, { account: "shared", name: "Support" });
  await call(router.tools.disconnectMine, { id: made }, { context: pat });
  await expect(remove(pat, made)).rejects.toMatchObject(forbidden);
  await expect(support(pat)).rejects.toMatchObject(taken);
});

test("a shared account says whether it was ever connected, through its disconnection, a failed listing and another address", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  expect(await get(pat, id)).toMatchObject({ oauthStatus: "authorize", everConnected: false });
  // Begun, not finished.
  await start(pat, id);
  expect(await get(pat, id)).toMatchObject({ everConnected: false });
  await connect(failing(pat, saying()), id);
  expect(await get(pat, id)).toMatchObject({ oauthStatus: "connected", everConnected: true, refreshedAt: null });
  expect(await call(router.tools.disconnectMine, { id }, { context: pat })).toMatchObject({ oauthStatus: "authorize", everConnected: true });
  await connect(pat, id);
  const moved = await call(router.tools.update, { id, url: "https://elsewhere.example.com/mcp" }, { context: owner });
  expect(moved).toMatchObject({ oauthStatus: "authorize", everConnected: true, refreshedAt: null });
});

test("a shared account tells a member who may not sign in to it whom to ask, as the refusal does, and nobody else", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const asked = async (context: Ctx, tool = id) => (await get(context, tool)).askToSignIn;
  for (const context of [owner, pat, sam]) expect(await asked(context)).toBeNull();
  await connect(pat, id);
  await call(router.tools.disconnectMine, { id }, { context: pat });
  expect(await asked(sam)).toEqual(askPat.data);
  for (const context of [owner, pat]) expect(await asked(context)).toBeNull();
  await owner.db.update(tools).set({ connectedBy: null }).where(eq(tools.id, id));
  expect(await asked(sam)).toEqual(askManager.data);
  // One Pat began and never finished.
  const { toolId } = await call(router.tools.connect, { id, account: "shared", name: "Support" }, { context: pat });
  expect(await asked(sam, toolId)).toEqual(notTheirs.data);
  expect(await asked(pat, toolId)).toBeNull();
  // A Job is told no name.
  const { organizationId, workspaceId } = owner;
  const access: Access = { organizationId, workspaceId, userId: "sam", role: "member" };
  const reader = { db: owner.db, tools: owner.tools, secrets: owner.secrets, actorId: "sam", access, jobPlace: undefined };
  const job = { runId: "run_x", ownerId: "sam", agentId: "agent_x", workspaceId };
  expect((await views({ ...reader, job }, [await toolRow(owner, id)]))[0]).toMatchObject({ askToSignIn: null });
});

test("a manager connects an account with the client they enter: it is the tool's, and the private tool's with it", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const reviewed = (await get(owner, id)).reviewed;
  const input = { id, account: "private" as const, client: GIVEN, reviewed };
  await expect(call(router.tools.connect, input, { context: pat })).rejects.toMatchObject({ data: { key: "workspace.managerOnly" } });
  await expect(call(router.tools.connect, { ...input, reviewed: "older" }, { context: owner })).rejects.toMatchObject({ data: { key: "tools.changed" } });
  expect((await toolRow(owner, id)).oauthClientId).toBeNull();

  const { toolId, url } = await call(router.tools.connect, input, { context: owner });
  expect(await finishToolAuthorization(owner, owner.ownerId, await browser(url))).toEqual({ toolId, ok: true });
  expect(as.tokenRequests).toHaveLength(1);
  // Private: nobody's shared account came of it.
  expect(await toolRow(owner, id)).toMatchObject({ oauthClientId: GIVEN.clientId, oauthStatus: "authorize", signedInAt: null });
  expect(await toolRow(owner, toolId)).toMatchObject({ oauthClientId: GIVEN.clientId, signInMode: "private" });

  // A sign-in that can't start keeps the client, and tells the page the tool as it left it.
  const down = { ...owner, tools: { ...owner.tools, authorize: () => Promise.reject(new ToolError("tools.fail.connectYours")) } };
  const failed = call(router.tools.connect, { id, account: "shared", name: "Support", client: { clientId: "other" } }, { context: down });
  await expect(failed).rejects.toMatchObject({ data: { reviewed: expect.stringContaining(":other") as string } });
  expect((await get(owner, id)).reviewed).toContain(":other");
});

test.each([
  ["address", (ctx: Ctx, id: string) => call(router.tools.update, { id, url: "https://elsewhere.example.com/mcp" }, { context: ctx })],
  ["client", (ctx: Ctx, id: string) => call(router.tools.authorize, { id, client: GIVEN }, { context: ctx })],
])("another %s of the shared tool is the private tool's too, and ends every private sign-in; a new name changes neither", async (what, change) => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const own = await add(pat, id);
  await add(sam, id);
  await call(router.tools.update, { id, name: "Post" }, { context: owner });
  expect(await who(owner, own)).toHaveLength(2);
  const before = await toolRow(owner, own);
  // The fake server knows no such client: only the change counts here.
  await change(owner, id).catch(() => undefined);
  const [shared, now] = [await toolRow(owner, id), await toolRow(owner, own)];
  expect(await who(owner, own)).toEqual([]);
  expect([now.url, now.oauthClientId]).toEqual([shared.url, shared.oauthClientId]);
  expect(what === "address" ? now.url : now.oauthClientId).not.toBe(what === "address" ? before.url : before.oauthClientId);
  expect((await audits(owner, own)).at(-1)).toEqual([owner.ownerId, "tool.updated", what === "address" ? { address: "changed" } : { operation: "signed-out" }]);
  // Still the server's one private tool.
  expect((await call(router.tools.list, undefined, { context: pat })).filter((t) => t.signInMode === "private")).toMatchObject([
    { id: own, serverName: "Mail", mine: null },
  ]);
});

test("a shared account says to each reader whether they connected it", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  expect(await get(pat, id)).toMatchObject({ connectedByMe: false });
  await connect(pat, id);
  expect(await get(pat, id)).toMatchObject({ connectedByMe: true });
  expect((await call(router.tools.list, undefined, { context: pat }))[0]).toMatchObject({ connectedByMe: true });
  for (const other of [owner, sam]) expect(await get(other, id)).toMatchObject({ connectedByMe: false });
});

test("a tool's view made for a Job names nobody connected, whatever its person's role", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  const { organizationId, workspaceId, ownerId: actorId } = owner;
  const access: Access = { organizationId, workspaceId, userId: actorId, role: "owner" };
  const job = { runId: "run_x", ownerId: actorId, agentId: "agent_x", workspaceId };
  const reader = { db: owner.db, tools: owner.tools, secrets: owner.secrets, actorId, access, jobPlace: undefined };
  const rows = [await toolRow(owner, id)];
  expect((await views(reader, rows))[0]).toHaveProperty("people");
  expect((await views({ ...reader, job }, rows))[0]).not.toHaveProperty("people");
});

test("a member renames a shared account they connected, never another's, and removes none; a manager can, and the Audit says so", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  for (const context of [sam, pat]) await expect(call(router.tools.delete, { id }, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.tools.update, { id, name: "Mine" }, { context: sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await call(router.tools.update, { id, name: "Mine", headers: {} }, { context: pat });
  expect(await toolRow(owner, id)).toMatchObject({ name: "Mine", oauthStatus: "connected", connectedBy: "pat" });
  // Their rename is in the Audit, as theirs.
  expect((await audits(owner, id)).at(-1)).toEqual(["pat", "tool.updated", {}]);
  await call(router.tools.update, { id, name: "Support" }, { context: owner });
  expect(await toolRow(owner, id)).toMatchObject({ name: "Support", oauthStatus: "connected", connectedBy: "pat" });
  await call(router.tools.delete, { id }, { context: owner });
  expect((await audits(owner, id)).at(-1)).toEqual([owner.ownerId, "tool.deleted", { toolName: "Support" }]);
});

test.each([
  ["another address", (ctx: Ctx, id: string) => call(router.tools.update, { id, url: "https://elsewhere.example.com/mcp" }, { context: ctx })],
  ["another client", (ctx: Ctx, id: string) => call(router.tools.authorize, { id, client: GIVEN }, { context: ctx })],
  ["leaving OAuth", (ctx: Ctx, id: string) => call(router.tools.update, { id, auth: "none" }, { context: ctx })],
  ["their deletion", (ctx: Ctx) => ctx.db.delete(user).where(eq(user.id, "pat"))],
])("%s leaves a shared tool nobody's account to disconnect", async (_, change) => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(pat, id);
  await change(owner, id);
  expect((await toolRow(owner, id)).connectedBy).toBeNull();
});

type Account = { account: "private" } | { account: "shared"; name: string };
/** `ctx`'s person connects an account on the server of tool `id`, to the end; gives the tool that holds it. */
async function add(ctx: Ctx, id: string, account: Account = { account: "private" }): Promise<string> {
  const { toolId, url } = await call(router.tools.connect, { id, ...account }, { context: ctx });
  expect(await finishToolAuthorization(ctx, ctx.ownerId, await browser(url))).toEqual({ toolId, ok: true });
  return toolId;
}
const toolCount = async (ctx: Ctx) => (await ctx.db.select({ id: tools.id }).from(tools)).length;

test("members connect private accounts on a tool a manager added: the first makes the server's one private tool, with its client, the next join it", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(owner, id, GIVEN);
  await refresh(owner, id);
  const before = await toolRow(owner, id);

  const own = await add(pat, id);
  expect(own).not.toBe(id);
  expect(await toolRow(owner, own)).toMatchObject({
    ...{ name: "Mail (private)", signInMode: "private", url: mcp.url, transport: "streamable-http", oauthStatus: "authorize", connectedBy: null },
    // Listed by no one's account but a manager's own Refresh.
    ...{ oauthClientId: GIVEN.clientId, actions: [], refreshedAt: null },
  });
  expect(openState(owner.secrets, own, (await toolRow(owner, own)).oauthSealed).entered).toEqual({
    ...{ client_id: GIVEN.clientId, client_secret: GIVEN.clientSecret, issuer: as.url },
  });
  // From the shared tool or the private one, the same.
  expect(await add(sam, id)).toBe(own);
  expect(await add(sam, own)).toBe(own);
  expect(await who(owner, own)).toEqual([
    ["pat", "connected"],
    ["sam", "connected"],
  ]);
  expect(await tokenOf(pat, own)).not.toBe(await tokenOf(sam, own));
  // The workspace's own account is left as it was.
  expect(await toolRow(owner, id)).toEqual(before);
  expect(await toolCount(owner)).toBe(2);
  expect((await owner.db.select().from(audit).where(eq(audit.resourceId, own)).orderBy(asc(audit.id))).map((r) => [r.ownerId, r.action, r.details])).toEqual([
    ["pat", "tool.created", { toolName: "Mail (private)" }],
    ["pat", "tool.signedIn", { userId: "pat" }],
    ["sam", "tool.signedIn", { userId: "sam" }],
    ["sam", "tool.signedIn", { userId: "sam" }],
  ]);
});

test("a member connects a shared account as a tool with the name they give, which no agent has, with the first tool's client", async () => {
  const { mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  await connect(owner, id, GIVEN);
  await refresh(owner, id);
  await clerk(owner, id, ["echo"]);
  const before = await toolRow(owner, id);
  const taken = { code: "CONFLICT", data: { key: "tools.exists" } };
  await expect(call(router.tools.connect, { id, account: "shared", name: "mail" }, { context: pat })).rejects.toMatchObject(taken);

  const support = await add(pat, id, { account: "shared", name: "Support" });
  const row = await toolRow(owner, support);
  expect(row).toMatchObject({
    name: "Support",
    signInMode: "shared",
    url: mcp.url,
    oauthStatus: "connected",
    connectedBy: "pat",
    oauthClientId: GIVEN.clientId,
  });
  expect(row.actions.map((a) => a.name)).toEqual(["echo"]);
  const agentsOf = () => owner.db.select({ toolId: agentTools.toolId }).from(agentTools);
  expect(await agentsOf()).toEqual([{ toolId: id }]);
  expect(await signIns(owner, support)).toEqual([]);
  expect(await toolRow(owner, id)).toEqual(before);
  // From a private tool too, and theirs to disconnect.
  const sales = await add(pat, await add(pat, id), { account: "shared", name: "Sales" });
  expect(await toolRow(owner, sales)).toMatchObject({ signInMode: "shared", oauthStatus: "connected" });
  expect(await call(router.tools.disconnectMine, { id: support }, { context: pat })).toMatchObject({ oauthStatus: "authorize" });
});

test("a catalog tool's new accounts start with the entry's actions, and one private tool holds everyone's", async () => {
  const { owner, pat } = await people();
  // The entry's own server is never reached.
  const starting = {
    ...pat,
    tools: createMcpConnector({ appUrl: APP, providedClients: { microsoft: { client_id: "install-id", client_secret: "install-s3cret" } } }),
  };
  const mail = await call(router.tools.addFromCatalog, { catalogId: "microsoft-mail" }, { context: owner });
  const other = await call(router.tools.addFromCatalog, { catalogId: "microsoft-mail", name: "Other" }, { context: owner });
  const begin = async (id: string, account: Account) => (await call(router.tools.connect, { id, ...account }, { context: starting })).toolId;
  // Two at once, each from another tool: one private tool.
  const [own, again] = await Promise.all([begin(mail.id, { account: "private" }), begin(other.id, { account: "private" })]);
  expect(again).toBe(own);
  const shared = await begin(mail.id, { account: "shared", name: "Support" });
  for (const [id, signInMode] of [
    [own, "private"],
    [shared, "shared"],
  ] as const) {
    const { catalogId, pollable, disabled, actions } = await toolRow(owner, mail.id);
    expect(actions.length).toBeGreaterThan(0);
    expect(await toolRow(owner, id)).toMatchObject({ signInMode, catalogId, pollable, disabled, actions });
  }
});

test("a new account keeps its first tool's catalog entry, gone from the catalog too, and its actions turned off and polled", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const kept = { catalogId: "gone-entry", disabled: ["send"], pollable: ["echo"] };
  await owner.db.update(tools).set(kept).where(eq(tools.id, id));
  const own = await add(pat, id);
  const support = await add(pat, id, { account: "shared", name: "Support" });
  for (const made of [own, support]) expect(await toolRow(owner, made)).toMatchObject(kept);
  // Found again by its entry.
  expect(await add(sam, id)).toBe(own);
});

test("a member connects no account on a tool no manager added, nor where one can't sign in", async () => {
  const { mcp } = await server();
  const { owner, pat } = await people();
  const http = { url: "https://open.example.com/mcp", transport: "streamable-http" as const };
  const keys = await call(router.tools.create, { name: "Keys", url: mcp.url, transport: "streamable-http", headers: { a: "b" } }, { context: owner });
  await owner.db.insert(workspaces).values({ id: "ws_b", organizationId: owner.organizationId });
  await owner.db.insert(tools).values({ id: "tool_b", workspaceId: "ws_b", name: "B", kind: "http", ...http, auth: "oauth", oauthStatus: "authorize" });
  const count = await toolCount(owner);
  const none = { code: "NOT_FOUND", data: { key: "tools.notFound" } };
  for (const account of [{ account: "private" }, { account: "shared", name: "Mine" }] as const) {
    for (const id of ["tool_b", "gmail", mcp.url]) await expect(call(router.tools.connect, { id, ...account }, { context: pat })).rejects.toMatchObject(none);
    await expect(call(router.tools.connect, { id: keys.id, ...account }, { context: pat })).rejects.toMatchObject({ data: { key: "tools.notOauth" } });
  }
  // A new kind of tool stays a manager's.
  const forbidden = { code: "FORBIDDEN" };
  await expect(make(pat, mcp.url)).rejects.toMatchObject(forbidden);
  await expect(call(router.tools.installFromCatalog, { catalogId: "gmail", settings: {}, signInMode: "private" }, { context: pat })).rejects.toMatchObject(
    forbidden,
  );
  expect(await toolCount(owner)).toBe(count);
});

test("an account whose sign-in can't start leaves no tool made for it, but keeps one another person signs in on", async () => {
  // A server that registers no client, and none entered.
  const { mcp } = await server({});
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url, "shared");
  const needs = { data: { key: "tools.fail.needsClient" } };
  for (const account of [{ account: "private" }, { account: "shared", name: "Support" }] as const)
    await expect(call(router.tools.connect, { id, ...account }, { context: pat })).rejects.toMatchObject(needs);
  expect(await toolCount(owner)).toBe(1);

  const authorize = async (...given: Parameters<Ctx["tools"]["authorize"]>) => {
    const [own] = await owner.db.select().from(tools).where(eq(tools.signInMode, "private"));
    const seal = { id: "signin_sam", workspaceId: owner.workspaceId, toolId: own!.id, userId: "sam", oauthSealed: "x", oauthStatus: "authorize" as const };
    await owner.db.insert(toolSignIns).values(seal);
    return owner.tools.authorize(...given);
  };
  await expect(call(router.tools.connect, { id, account: "private" }, { context: { ...pat, tools: { ...pat.tools, authorize } } })).rejects.toMatchObject(
    needs,
  );
  const [kept] = await owner.db.select().from(tools).where(eq(tools.signInMode, "private"));
  expect((await who(sam, kept!.id)).map(([person]) => person)).toEqual(["pat", "sam"]);
});

test("a person shares their private account: its tokens move to a shared tool no agent has, and their private sign-in is gone", async () => {
  const { as, mcp } = await server({ client: { id: GIVEN.clientId, secret: GIVEN.clientSecret } });
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await call(router.tools.authorize, { id, client: GIVEN }, { context: owner });
  await connect(pat, id);
  await connect(sam, id);
  await clerk(owner, id, []);
  const [token, before] = [await tokenOf(pat, id), await toolRow(owner, id)];
  // A flow of theirs under way ends with the private sign-in.
  const under = await start(pat, id);

  const shared = await call(router.tools.shareMine, { id, name: "Support" }, { context: pat });
  expect(shared).toMatchObject({ name: "Support", signInMode: "shared", oauthStatus: "connected", actions: [{ name: "echo" }] });
  expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${token}`);
  const row = await toolRow(owner, shared.id);
  expect(row).toMatchObject({ url: mcp.url, transport: "streamable-http", connectedBy: "pat", oauthStateHash: null, signedInAt: expect.any(Date) as Date });
  const state = openState(owner.secrets, shared.id, row.oauthSealed);
  expect(state.issuers[state.current!]!.tokens!.access_token).toBe(token);
  expect(state.entered).toEqual({ client_id: GIVEN.clientId, client_secret: GIVEN.clientSecret, issuer: as.url });
  expect(state).not.toHaveProperty("pending");
  expect((await who(owner, id)).filter(([person]) => person !== owner.ownerId)).toEqual([["sam", "connected"]]);
  expect(await toolRow(owner, id)).toEqual(before);
  expect(await finishToolAuthorization(pat, "pat", under)).toEqual({ ok: false });
  // The agent that has the private tool didn't get the shared one.
  expect(await owner.db.select({ toolId: agentTools.toolId }).from(agentTools)).toEqual([{ toolId: id }]);

  // Ids and kinds, but for the name every tool made is recorded with.
  expect((await audits(owner, id)).at(-1)).toEqual(["pat", "tool.updated", { operation: "shared", userId: "pat", toolId: shared.id }]);
  const made = await owner.db.select().from(audit).where(eq(audit.resourceId, shared.id)).orderBy(asc(audit.id));
  expect(made.map((r) => [r.ownerId, r.action, r.details])).toEqual([
    ["pat", "tool.created", { toolName: "Support" }],
    ["pat", "tool.signedIn", {}],
  ]);

  // It renews as any shared account, and is Pat's to disconnect.
  as.expireAccessTokens();
  expect(await refresh(owner, shared.id)).toMatchObject({ actionsError: null, oauthStatus: "connected" });
  await expect(call(router.tools.disconnectMine, { id: shared.id }, { context: sam })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await call(router.tools.disconnectMine, { id: shared.id }, { context: pat });
});

test("nobody shares another person's account, nor one not connected; a name taken changes nothing", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await start(sam, id);
  const before = await signIns(owner, id);
  const share = (context: Ctx, name = "Support", tool = id) => call(router.tools.shareMine, { id: tool, name }, { context });
  for (const other of [owner, sam]) await expect(share(other)).rejects.toMatchObject({ data: { key: "tools.fail.notConnected" } });
  await expect(share(pat, "mail")).rejects.toMatchObject({ code: "CONFLICT", data: { key: "tools.exists" } });
  expect(await signIns(owner, id)).toEqual(before);
  expect(await toolCount(owner)).toBe(1);
  await owner.db.update(toolSignIns).set({ oauthStatus: "reauthorize" }).where(eq(toolSignIns.userId, "pat"));
  await expect(share(pat)).rejects.toMatchObject({ data: { key: "tools.fail.reauthorize" } });
  const shared = await add(pat, id, { account: "shared", name: "Ours" });
  await expect(share(pat, "Again", shared)).rejects.toMatchObject({ data: { key: "tools.notPrivate" } });
});

test("sharing while a refresh is under way keeps the tokens it renews", async () => {
  let during: (() => void) | undefined;
  const beforeToken = async () => {
    during?.();
    during = undefined;
    // Long enough for a sharing that didn't wait to be done first.
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
  const { as, mcp } = await server({ metadataDocuments: true, beforeToken });
  const { owner, pat } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  as.expireAccessTokens();
  const sharing = new Promise<{ id: string }>((resolve, reject) => {
    during = () => void call(router.tools.shareMine, { id, name: "Support" }, { context: pat }).then(resolve, reject);
  });
  await refresh(pat, id).catch(() => undefined);
  const shared = await sharing;
  as.expireAccessTokens();
  expect(await refresh(owner, shared.id)).toMatchObject({ actionsError: null, oauthStatus: "connected" });
  expect(await signIns(owner, id)).toEqual([]);
});

test("a manager reads who is connected by name only; a member reads their own alone; a shared tool shows neither", async () => {
  const { mcp } = await server();
  const { owner, pat, sam } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(pat, id);
  await start(sam, id);
  // Read-only: may connect none.
  await personContext(owner, "rae", "reader");
  const token = await tokenOf(pat, id);
  const managed = await get(owner, id);
  const { people: listed } = managed as { people: { name: string; connected: boolean }[] };
  expect(listed.map((p) => Object.keys(p))).toEqual(listed.map(() => ["name", "connected"]));
  expect(listed.map((p) => p.name)).not.toContain("rae");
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
  expect(seen).toMatchObject({ mine: { status: "connected" } });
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

test("removing a person from a workspace ends their sign-ins there only; from the organization, everywhere", async () => {
  const { owner } = await people();
  const { b } = await secondWorkspace(owner);
  const oauth = { kind: "http", url: "https://mail.example.com/mcp", transport: "streamable-http", auth: "oauth", signInMode: "private" } as const;
  await owner.db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "pat", role: "member" });
  await owner.db.insert(tools).values([
    { id: "tool_a", workspaceId: owner.workspaceId, name: "A", ...oauth },
    { id: "tool_b", workspaceId: "ws_b", name: "B", ...oauth },
  ]);
  const at = (workspaceId: string, toolId: string, userId: string) => ({ id: `${toolId}_${userId}`, workspaceId, toolId, userId, oauthSealed: "x" });
  const left = async () => (await signIns(owner, "tool_a")).concat(await signIns(owner, "tool_b")).map((s) => s.id);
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
  // Nothing of the account stays, only that they had one there.
  const [ended] = await owner.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, "tool_b"));
  expect(ended).toMatchObject({ userId: "pat", oauthSealed: null, oauthStateHash: null, oauthStatus: "authorize" });
});

test("an owner who hands the organization over keeps their sign-ins only where they are assigned", async () => {
  const { owner } = await people();
  const oauth = { kind: "http", url: "https://mail.example.com/mcp", transport: "streamable-http", auth: "oauth", signInMode: "private" } as const;
  await owner.db.insert(tools).values({ id: "tool_a", workspaceId: owner.workspaceId, name: "A", ...oauth });
  await owner.db
    .insert(toolSignIns)
    .values({ id: "s", workspaceId: owner.workspaceId, toolId: "tool_a", userId: owner.ownerId, oauthSealed: "x", oauthStatus: "connected" });
  await owner.db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, owner.ownerId)));
  await call(router.organization.transferOwnership, { userId: "pat" }, { context: inOrganization(owner) });
  expect(await owner.db.select({ role: organizationMembers.role }).from(organizationMembers).where(eq(organizationMembers.userId, "pat"))).toEqual([
    { role: "owner" },
  ]);
  expect(await signIns(owner, "tool_a")).toEqual([]);
});

test("a disconnection and a sharing leave their span, its count and a log with ids and kinds only", async () => {
  const { mcp } = await server();
  const { owner } = await people();
  const { id } = await make(owner, mcp.url);
  await connect(owner, id);
  const token = await tokenOf(owner, id);
  const t = await captureTelemetry();
  await call(router.tools.disconnectMine, { id }, { context: owner });
  await expect(call(router.tools.shareMine, { id, name: "Support" }, { context: owner })).rejects.toThrow();
  const steps = ["disconnect", "share"];
  const spans = t.spans().filter((s) => s.name.startsWith("tool.oauth."));
  expect(spans.map((s) => [s.name, s.attributes["dispand.result"]])).toEqual(steps.map((s, i) => [`tool.oauth.${s}`, i === 1 ? "refused" : "ok"]));
  const logged = t.logs().filter((l) => l.body === "tool sign-in changed");
  expect(logged.map((l) => l.attributes)).toMatchObject(
    steps.map((s, i) => ({ "dispand.tool.id": id, "dispand.oauth.step": s, "dispand.result": i === 1 ? "refused" : "ok" })),
  );
  expect(JSON.stringify([spans.map((s) => s.attributes), logged.map((l) => l.attributes)])).not.toContain(token);
});
