import type { PGlite } from "@electric-sql/pglite";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { call } from "@orpc/server";
import {
  type HarnessEvent,
  MAX_FILE_BYTES,
  OLDEST_PROTOCOL_VERSION,
  parseServerMessage,
  PROTOCOL_VERSION,
  SANDBOX_IMAGE_PROTOCOL,
  type RunnerToServer,
  type ServerToRunner,
} from "@dispand/runner-protocol";
import { eq, isNull, sql } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

import { WebSocket } from "ws";
import type { Db } from "../db/client.ts";
import { audit, runners, subscriptionChallenges, subscriptionEnrollments, subscriptionLimits, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { match, named, optional, owner, parse, shape, statement, statementOf, type Step, where } from "../test-support-source.ts";
import { type NumberedInput, RunnerHub } from "./hub.ts";
import { handleRunnerFile } from "./attachments.ts";
import { personalSwitch } from "./grants.ts";
import { upgradeRunner } from "./upgrade.ts";
import { jobIdentity, ownerContext, pairRunner, personContext, pgliteClient, recordScopes, refusing, setHeld } from "./test-support.ts";
import { currentScope, inScope, SYSTEM } from "../db/scope.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";

/**
 * Holds the hub's token lookups once they have read the runner, until `release`, to race an upgrade
 * against a revoke or a close. It holds the query on the database client, not `findRunnerByToken`:
 * a module mock wouldn't reach a hub another test file of the worker already loaded.
 */
function holdTokenLookups(db: Db) {
  const client = pgliteClient(db);
  const query = client.query.bind(client);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const lookup = new Promise<void>((resolve) => (started = resolve));
  vi.spyOn(client, "query").mockImplementation((async (text: string, ...rest: [never, never]) => {
    const result = await query(text, ...rest);
    if (/ from "runners" .*"token_hash" = /.test(text)) {
      started();
      await hold;
    }
    return result;
  }) as PGlite["query"]);
  return { started: lookup, release };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.restoreAllMocks();
});

/** An HTTP server that hands every upgrade to the hub the way the app's entries do. */
async function listen(hub: RunnerHub | (() => Promise<RunnerHub>)): Promise<string> {
  const server: Server = createServer((_req, res) => res.end("ok"));
  const load = typeof hub === "function" ? hub : async () => hub;
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, load));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`;
}

/**
 * Once the hub has taken in `count` more frames on the runner's connection, as its own listener
 * (which runs first) queued them: frames crossing a socket have no reply to wait for while the
 * handler is held.
 */
function received(hub: RunnerHub, runnerId: string, count: number): Promise<void> {
  const { ws } = (hub as unknown as { connections: Map<string, { ws: WebSocket }> }).connections.get(runnerId)!;
  let seen = 0;
  return new Promise((resolve) => {
    const taken = () => {
      if (++seen < count) return;
      ws.off("message", taken);
      resolve();
    };
    ws.on("message", taken);
  });
}

async function pairedRunner() {
  const context = await ownerContext();
  const { runnerId, token } = await pairRunner(context, "Workstation");
  return { context, runnerId, token, url: await listen(context.hub) };
}

/** A fake runner: a WebSocket client that collects what the hub sends it. */
function fakeRunner(url: string, token: string, protocol = PROTOCOL_VERSION) {
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(protocol) },
  });
  cleanup.push(() => ws.terminate());
  const inbox: ServerToRunner[] = [];
  const waiting: ((m: ServerToRunner) => void)[] = [];
  ws.on("message", (data) => {
    const msg = parseServerMessage(String(data));
    const resolve = waiting.shift();
    if (resolve) resolve(msg);
    else inbox.push(msg);
  });
  return {
    ws,
    opened: new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    }),
    closed: new Promise<number>((resolve) => ws.once("close", (code) => resolve(code))),
    send: (msg: RunnerToServer) => ws.send(JSON.stringify(msg)),
    next: () => new Promise<ServerToRunner>((resolve) => (inbox.length ? resolve(inbox.shift()!) : waiting.push(resolve))),
  };
}

const hello: RunnerToServer = { type: "hello", runnerVersion: "0.1.0", clis: { claude: "2.1.0" }, tools: [], sessions: [], lastSeq: 0 };
const event = (seq: number, e: HarnessEvent = { type: "text", delta: `d${seq}` }): RunnerToServer => ({
  type: "event",
  seq,
  sessionId: "ses_1",
  event: e,
});

function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => reject(new Error("upgrade was accepted")));
    ws.on("error", () => {});
  });
}

test("revoked runner token is refused at upgrade", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));

  await call(router.runners.revoke, { runnerId }, { context });
  await runner.closed;
  expect(context.hub.isOnline(runnerId)).toBe(false);
  const protocol = String(PROTOCOL_VERSION);
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": protocol })).toBe(401);
  expect(await upgradeStatus(url, { authorization: "Bearer not-a-token", "dispand-protocol": protocol })).toBe(401);
  expect(await upgradeStatus(url, { "dispand-protocol": protocol })).toBe(401);
});

const contained = (...ids: string[]): RunnerToServer => ({
  ...{ type: "hello", runnerVersion: "0.1.0", clis: { claude: "2.1.0", sandboxed: true }, tools: [], lastSeq: 0 },
  sessions: ids.map((id) => ({ id, received: 1 })),
});
/** The owner's requests pinned to their workspace, as the organization's procedures ask. */
const pinned = <C extends Awaited<ReturnType<typeof ownerContext>>>(context: C): C => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId, [WORKSPACE_HEADER]: context.workspaceId }),
});
const openOn = async (db: Db, runnerId: string) => (await db.select({ open: runners.openSessions }).from(runners).where(eq(runners.id, runnerId)))[0]!.open;

test("a held workspace's runner is told to end what it says it has, listed nowhere, stays connected and heard only on itself until the release, then says it again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  cleanup.push(() => vi.useRealTimers());
  const { context, runnerId, token, url } = await pairedRunner();
  const seen: number[] = [];
  context.hub.onEvent(async (_runner, _session, _event, seq) => void seen.push(seq));
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(contained());
  first.send(event(1));
  expect(await first.next()).toEqual({ type: "ack", seq: 1 });
  await setHeld(context, true);
  // A session the hold didn't know of.
  first.send(event(2));
  expect(await first.next()).toEqual({ type: "session.stop", sessionId: "ses_1" });
  expect(await first.closed).toBe(1011);

  const held = fakeRunner(url, token);
  await held.opened;
  held.send(contained("ses_1", "ses_2"));
  expect(await held.next()).toEqual({ type: "session.stop", sessionId: "ses_1" });
  expect(await held.next()).toEqual({ type: "session.stop", sessionId: "ses_2" });
  const before = seen.length;
  const taken = received(context.hub, runnerId, 1);
  held.send(event(2));
  await taken;
  vi.advanceTimersByTime(30_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(held.ws.readyState).toBe(WebSocket.OPEN);
  expect(seen).toHaveLength(before);
  expect(context.hub.isOnline(runnerId)).toBe(false);
  expect(await openOn(context.db, runnerId)).toEqual({});
  // What it says of itself is still taken: its hello's report, and its drain, which the card shows.
  const status = async () =>
    (await context.db.select({ clis: runners.clis, drain: runners.drain, lastSeenAt: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId)))[0]!;
  expect(await status()).toMatchObject({ clis: { claude: "2.1.0" }, lastSeenAt: expect.any(Date) });
  held.send({ type: "runner.draining", leftMs: 60_000, sessions: [{ id: "ses_1", state: "turn" }] });
  await vi.waitFor(async () => expect((await status()).drain).toMatchObject({ sessions: [{ id: "ses_1", state: "turn" }] }));
  expect(seen).toHaveLength(before);

  await setHeld(context, false);
  vi.advanceTimersByTime(30_000);
  // The runner dials again at once at this code.
  expect(await held.closed).toBe(1013);
  const again = fakeRunner(url, token);
  await again.opened;
  again.send(contained());
  again.send(event(2));
  expect(await again.next()).toEqual({ type: "ack", seq: 2 });
  expect((await context.db.select({ lastSeq: runners.lastSeq }).from(runners).where(eq(runners.id, runnerId)))[0]!.lastSeq).toBe(2);
  expect(seen.at(-1)).toBe(2);
});

test("a held workspace's runner back with nothing to say is held all the same, though its hello writes nothing a hold refuses", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const seen: number[] = [];
  context.hub.onEvent(async (_runner, _session, _event, seq) => void seen.push(seq));
  // Its last sessions closed before the hold: its list is empty, and a hello that says so again changes nothing.
  await context.db.update(runners).set({ openSessions: {} }).where(eq(runners.id, runnerId));
  await setHeld(context, true);
  const held = fakeRunner(url, token);
  await held.opened;
  held.send(contained());
  const taken = received(context.hub, runnerId, 1);
  held.send(event(1));
  await taken;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(held.ws.readyState).toBe(WebSocket.OPEN);
  expect(seen).toEqual([]);
  expect(context.hub.isOnline(runnerId)).toBe(false);
});

test("a hello settles what its runner has: a session it lists that nothing did, as one from before an upgrade, keeps a hold away until a hello without it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const at = { workspaceId: context.workspaceId };
  const hold = () => call(router.organization.holdWorkspace, at, { context: pinned(context) });
  const runner = { kind: "runner", runnerId, name: "Workstation" };
  await expect(hold()).rejects.toMatchObject({ data: { atWork: [{ ...runner, why: "unknown" }] } });
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(contained("ses_old"));
  // No step goes on with it: it is told to end, and stays listed until it has.
  expect(await first.next()).toEqual({ type: "session.stop", sessionId: "ses_old" });
  expect(await openOn(context.db, runnerId)).toEqual({ ses_old: {} });
  await expect(hold()).rejects.toMatchObject({ data: { atWork: [{ kind: "session", name: "", runner: "Workstation" }] } });
  first.ws.close();
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
  await expect(hold()).rejects.toMatchObject({ data: { atWork: [{ kind: "session" }, { ...runner, why: "away" }] } });
  const second = fakeRunner(url, token);
  await second.opened;
  second.send(contained());
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  expect(await hold()).toEqual({ held: true });
});

test("a runner marked gone is heard no more: its connection ends, nothing it had sent counts, and its token admits it nowhere", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let handled!: () => void;
  const going = new Promise<void>((resolve) => (handled = resolve));
  const seen: number[] = [];
  context.hub.onEvent(async (_runner, _session, _event, seq) => {
    seen.push(seq);
    await going;
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(contained());
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const taken = received(context.hub, runnerId, 2);
  runner.send(event(1));
  runner.send(event(2));
  await taken;
  await call(router.organization.markRunnerGone, { workspaceId: context.workspaceId, runnerId }, { context: pinned(context) });
  handled();
  expect(await runner.closed).toBe(4001);
  expect(seen).toEqual([1]);
  const protocol = String(PROTOCOL_VERSION);
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": protocol })).toBe(401);
  // Nor by a process that never knew of it.
  const other = new RunnerHub(context.db);
  onTestFinished(() => other.close());
  expect(await upgradeStatus(await listen(other), { authorization: `Bearer ${token}`, "dispand-protocol": protocol })).toBe(401);
});

test("a connection that ended while it still handles an event settles no list: its old hello takes nothing off", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let handled!: () => void;
  const going = new Promise<void>((resolve) => (handled = resolve));
  const began = new Promise<void>((resolve) => context.hub.onEvent(() => (resolve(), going)));
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...contained(), lastSeq: 1 } as RunnerToServer);
  runner.send(event(1));
  await began;
  const ended = context.hub.handOff(runnerId);
  // What the runner started since, through a newer connection.
  const open = { ses_new: { runId: "run_new" } };
  await context.db.update(runners).set({ openSessions: open }).where(eq(runners.id, runnerId));
  handled();
  await ended;
  expect((await context.db.select({ lastSeq: runners.lastSeq }).from(runners).where(eq(runners.id, runnerId)))[0]!.lastSeq).toBe(1);
  expect(await openOn(context.db, runnerId)).toEqual(open);
});

test("hello records the CLI versions and marks the runner online", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed).toMatchObject({ id: runnerId, status: "online", clis: { claude: "2.1.0" } });
  expect(listed?.lastSeenAt).toBeInstanceOf(Date);
});

test(
  "receive, hello, last-seen and lastSeq run in the runner's scope on the guarded db, not in the scope the server listens in",
  { tags: ["pglite-only"] },
  async () => {
    const context = await ownerContext();
    const { runnerId, token } = await pairRunner(context, "Workstation");
    const recorder = await recordScopes(context.db);
    const hub = new RunnerHub(recorder.db);
    onTestFinished(() => hub.close());
    const handled: unknown[] = [];
    hub.onEvent(async () => void handled.push(currentScope()));
    // Sockets accepted by a server inherit the scope it was started in: the hub must not run in it.
    const url = await inScope({ workspaceId: "ws_other" }, () => listen(hub));
    const runner = fakeRunner(url, token);
    await runner.opened;
    runner.send(hello);
    await vi.waitFor(() => expect(hub.isOnline(runnerId)).toBe(true));
    runner.send(event(1));
    expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
    runner.ws.close();
    await runner.closed;
    await hub.close();
    const runnerScope = { organizationId: context.organizationId, workspaceId: context.workspaceId };
    expect(handled).toEqual([runnerScope]);
    const sql = recorder.statements.map((s) => [s.scope, s.sql.slice(0, 15)]);
    expect(recorder.statements[0]!.scope).toBe(SYSTEM);
    // hello, with the sessions it lists, its subscriptions' enrollments, its list settled; lastSeq; last seen.
    expect(sql.slice(1)).toEqual([
      [runnerScope, 'update "runners'],
      [runnerScope, 'select "id" fro'],
      [runnerScope, 'select "open_se'],
      [runnerScope, 'select "id", "h'],
      [runnerScope, 'select "open_se'],
      [runnerScope, 'select "session'],
      [runnerScope, 'update "runners'],
      [runnerScope, 'update "runners'],
      [runnerScope, 'update "runners'],
    ]);
  },
);

test("a CLI's plan limits replace the last ones, each CLI's apart, and a key login clears them", async () => {
  const { context, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  const weekly = { minutes: 10080, usedPercent: 24, resetsAt: Date.parse("2026-12-25T22:00:00Z") };
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [{ minutes: 300, usedPercent: 80 }], reached: false } });
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [weekly], reached: true } });
  runner.send({ type: "plan.limits", harness: "codex", limits: { windows: [], reached: false } });
  const limits = async () => (await call(router.runners.list, undefined, { context }))[0]?.planLimits;
  await vi.waitFor(async () =>
    expect(await limits()).toEqual({
      "claude-code": { windows: [weekly], reached: true, reportedAt: expect.any(String) },
      codex: { windows: [], reached: false, reportedAt: expect.any(String) },
    }),
  );
  runner.send({ type: "plan.limits", harness: "codex", limits: null });
  await vi.waitFor(async () => expect(Object.keys((await limits()) ?? {})).toEqual(["claude-code"]));
});

test("a personal subscription's plan limits are kept for its active enrollment alone, apart from the runner's, and go with it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const identity = `sha256:${"a".repeat(64)}`;
  const enroll = (id: string, harness: "claude-code" | "codex") =>
    context.db.insert(subscriptionEnrollments).values({ id, workspaceId: context.workspaceId, runnerId, userId: context.ownerId, harness, identity });
  await enroll("enr_claude", "claude-code");
  const runner = fakeRunner(url, token);
  await runner.opened;
  // It reports the subscription it holds, so its hello keeps the enrollment.
  runner.send({ ...hello, clis: { claude: "2.1.0", subscriptions: [{ harness: "claude-code", identity, signInNeeded: false }] } });
  const five = { minutes: 300, usedPercent: 42 };
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [five], reached: false }, enrollmentId: "enr_claude" });
  // Not this CLI's enrollment, and an enrollment this runner doesn't hold: dropped.
  runner.send({ type: "plan.limits", harness: "codex", limits: { windows: [five], reached: true }, enrollmentId: "enr_claude" });
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [five], reached: true }, enrollmentId: "enr_other" });
  const kept = () => context.db.select().from(subscriptionLimits);
  await vi.waitFor(async () =>
    expect(await kept()).toEqual([
      {
        enrollmentId: "enr_claude",
        workspaceId: context.workspaceId,
        userId: context.ownerId,
        limits: { windows: [five], reached: false },
        reportedAt: expect.any(Date),
      },
    ]),
  );
  // The runner's own limits are untouched, and members never read the personal ones there.
  expect((await call(router.runners.list, undefined, { context }))[0]?.planLimits).toEqual({});
  // Replaced: the old enrollment's limits go with it, and its late report is dropped.
  await context.db.delete(subscriptionEnrollments).where(eq(subscriptionEnrollments.id, "enr_claude"));
  await enroll("enr_new", "claude-code");
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [five], reached: true }, enrollmentId: "enr_claude" });
  runner.send({ type: "plan.limits", harness: "claude-code", limits: { windows: [], reached: false }, enrollmentId: "enr_new" });
  await vi.waitFor(async () => expect((await kept()).map((r) => r.enrollmentId)).toEqual(["enr_new"]));
});

test("a sparse report of the machine's Codex keeps the windows it leaves out while their reset is ahead; Claude Code's is whole and replaces them", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const ahead = Date.now() + 3_600_000;
  const five = { minutes: 300, usedPercent: 40, resetsAt: ahead };
  const weekly = { minutes: 10080, usedPercent: 24, resetsAt: ahead };
  const opus = { ...weekly, model: "Opus" };
  const past = { minutes: 60, usedPercent: 90, resetsAt: Date.now() - 1000 };
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  for (const harness of ["claude-code", "codex"] as const) {
    runner.send({ type: "plan.limits", harness, limits: { windows: [five, weekly, opus, past], reached: true } });
    runner.send({ type: "plan.limits", harness, limits: { windows: [{ ...five, usedPercent: 50 }], reached: false } });
  }
  const limits = async () => (await context.db.select().from(runners).where(eq(runners.id, runnerId)))[0]!.planLimits;
  await vi.waitFor(async () =>
    expect(await limits()).toEqual({
      "claude-code": { windows: [{ ...five, usedPercent: 50 }], reached: false, reportedAt: expect.any(String) },
      codex: { windows: [{ ...five, usedPercent: 50 }, weekly, opus], reached: false, reportedAt: expect.any(String) },
    }),
  );
  // Never more windows than one report holds, the new ones first.
  const many = Array.from({ length: 9 }, (_, i) => ({ minutes: i + 1, usedPercent: 1, resetsAt: ahead }));
  runner.send({ type: "plan.limits", harness: "codex", limits: { windows: many, reached: false } });
  await vi.waitFor(async () => expect((await limits()).codex?.windows).toEqual([...many, { ...five, usedPercent: 50 }]));
});

test("a sparse report keeps a personal subscription's windows it leaves out while their reset is ahead, with when they came", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const identity = `sha256:${"a".repeat(64)}`;
  await context.db
    .insert(subscriptionEnrollments)
    .values({ id: "enr_claude", workspaceId: context.workspaceId, runnerId, userId: context.ownerId, harness: "claude-code", identity });
  const ahead = Date.now() + 3_600_000;
  const five = { minutes: 300, usedPercent: 40, resetsAt: ahead };
  const weekly = { minutes: 10080, usedPercent: 24, resetsAt: ahead };
  const past = { minutes: 10080, model: "Opus", usedPercent: 90, resetsAt: Date.now() - 1000 };
  const before = new Date(Date.now() - 60_000);
  // What the server had before the runner restarted.
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_claude",
    workspaceId: context.workspaceId,
    userId: context.ownerId,
    limits: { windows: [five, weekly, past], reached: true },
    reportedAt: before,
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, clis: { claude: "2.1.0", subscriptions: [{ harness: "claude-code", identity, signInNeeded: false }] } });
  const report = (usedPercent: number) =>
    runner.send({
      type: "plan.limits",
      harness: "claude-code",
      limits: { windows: [{ ...five, usedPercent }], reached: false },
      enrollmentId: "enr_claude",
    });
  const kept = async () => (await context.db.select().from(subscriptionLimits))[0]!;
  // The second report leaves the kept window its own time, not the first one's.
  for (const usedPercent of [50, 55]) {
    report(usedPercent);
    await vi.waitFor(async () =>
      expect((await kept()).limits).toEqual({
        windows: [
          { ...five, usedPercent },
          { ...weekly, reportedAt: before.toISOString() },
        ],
        reached: false,
      }),
    );
  }
  expect((await kept()).reportedAt.getTime()).toBeGreaterThan(before.getTime());
});

test("hub acks and drops duplicate seq", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const handled: [string, string, HarnessEvent, number][] = [];
  context.hub.onEvent(async (...args) => {
    handled.push(args);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  runner.send(event(2));
  expect(await runner.next()).toEqual({ type: "ack", seq: 2 });
  expect(handled).toEqual([
    [runnerId, "ses_1", { type: "text", delta: "d1" }, 1],
    [runnerId, "ses_1", { type: "text", delta: "d2" }, 2],
  ]);

  // After an app restart, the last acked seq comes from the database.
  const restarted = new RunnerHub(context.db);
  onTestFinished(() => restarted.close());
  restarted.onEvent(async (...args) => {
    handled.push(args);
  });
  const again = fakeRunner(await listen(restarted), token);
  await again.opened;
  again.send(hello);
  again.send(event(2));
  expect(await again.next()).toEqual({ type: "ack", seq: 2 });
  expect(handled).toHaveLength(2);
  // Events aren't stored by the hub (the engine keeps what it needs); the last seq is.
  const [stored] = await context.db.select().from(runners).where(eq(runners.id, runnerId));
  expect(stored!.lastSeq).toBe(2);
});

test("seqs past the 32-bit range are handled, recorded and acked, also after a restart", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const big = 2_147_483_648;
  const handled: number[] = [];
  context.hub.onEvent(async () => {
    handled.push(1);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(big));
  expect(await runner.next()).toEqual({ type: "ack", seq: big });
  runner.send(event(big + 1));
  expect(await runner.next()).toEqual({ type: "ack", seq: big + 1 });
  const [row] = await context.db.select().from(runners).where(eq(runners.id, runnerId));
  expect(row!.lastSeq).toBe(big + 1);

  // The stored last seq, read back as a number, still drops a duplicate after a restart.
  const restarted = new RunnerHub(context.db);
  onTestFinished(() => restarted.close());
  restarted.onEvent(async () => {
    handled.push(1);
  });
  const again = fakeRunner(await listen(restarted), token);
  await again.opened;
  again.send(hello);
  again.send(event(big + 1));
  expect(await again.next()).toEqual({ type: "ack", seq: big + 1 });
  expect(handled).toHaveLength(2);
});

test("an event whose handler fails is not acked, and the runner is disconnected", async () => {
  const { context, token, url } = await pairedRunner();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  context.hub.onEvent(async () => {
    throw new Error("engine down");
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1));
  expect(await runner.closed).toBe(1011);
  expect(t.logs().map((r) => r.body)).toContain("runner message failed");

  const handled: number[] = [];
  context.hub.onEvent(async () => {
    handled.push(1);
  });
  const again = fakeRunner(url, token);
  await again.opened;
  again.send(hello);
  again.send(event(1));
  expect(await again.next()).toEqual({ type: "ack", seq: 1 });
  expect(handled).toEqual([1]);
});

test("send to an offline runner returns false and nothing is kept for later", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const answer: ServerToRunner = { type: "session.stop", sessionId: "ses_1" };
  expect(await context.hub.send(runnerId, answer)).toBe(false);

  // Connected but no hello yet: not ready either.
  const runner = fakeRunner(url, token);
  await runner.opened;
  expect(await context.hub.send(runnerId, answer)).toBe(false);
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const later: ServerToRunner = { type: "session.interrupt", sessionId: "ses_1" };
  expect(await context.hub.send(runnerId, later)).toMatch(/^conn_/);
  // The first thing the runner gets is the message sent while it was ready, not the earlier ones.
  expect(await runner.next()).toEqual(later);
});

test("send after hello returns true and the runner receives it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const msg: ServerToRunner = { type: "session.stop", sessionId: "ses_1" };
  expect(await context.hub.send(runnerId, msg)).toMatch(/^conn_/);
  expect(await runner.next()).toEqual(msg);
});

test("a numbered input is written once per connection, never past the next number its runner lacks there", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const send = (n: number, sessionId = "ses_1"): NumberedInput => ({ type: "session.send", sessionId, n, text: `m${n}` });
  // What the runner gets but the stops its catch-up sends to the sessions it lists that no step runs.
  const inputs = async (runner: ReturnType<typeof fakeRunner>, count: number) => {
    const got: ServerToRunner[] = [];
    while (got.length < count) {
      const msg = await runner.next();
      if (msg.type !== "session.stop") got.push(msg);
    }
    return got;
  };
  expect(await context.hub.sendInput(runnerId, send(3))).toBe("offline");
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_1", received: 2 }] });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  // Its catch-up has decided the session: its inputs go from then on, not 'undecided'.
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_1")).toBeNull());
  // Taken before its hello: on its way already.
  expect(await context.hub.sendInput(runnerId, send(2))).toBe("carried");
  expect(await context.hub.sendInput(runnerId, send(4))).toBe("gap");
  expect(await context.hub.sendInput(runnerId, send(3))).toBe("written");
  expect(await context.hub.sendInput(runnerId, send(3))).toBe("carried");
  expect([context.hub.inputOnItsWay(runnerId, "ses_1", 3), context.hub.inputOnItsWay(runnerId, "ses_1", 4)]).toEqual([true, false]);
  expect(await inputs(runner, 1)).toEqual([send(3)]);
  // A session it doesn't hold: its start goes whatever its number (it retires those before it), then what follows it.
  const start: NumberedInput = {
    type: "session.start",
    n: 7,
    start: {
      sessionId: "ses_2",
      harness: "claude-code",
      permissionMode: "default",
      cwd: { mode: "per-run", runKey: "run_2" },
      systemPrompt: "",
      prompt: "hi",
      expectedOutputs: [],
      interactive: true,
      skills: [],
      mcpServers: [],
    },
  };
  expect(await context.hub.sendInput(runnerId, start)).toBe("written");
  expect(await context.hub.sendInput(runnerId, send(8, "ses_2"))).toBe("written");
  expect(await inputs(runner, 2)).toEqual([start, send(8, "ses_2")]);
  // A new connection holds what its hello says, nothing the last one wrote.
  const again = fakeRunner(url, token);
  await again.opened;
  again.send({ ...hello, sessions: [{ id: "ses_1", received: 3 }] });
  await vi.waitFor(() => expect(context.hub.inputOnItsWay(runnerId, "ses_1", 3)).toBe(true));
  expect(context.hub.inputOnItsWay(runnerId, "ses_2", 8)).toBe(false);
  // Once its catch-up is over, what it doesn't hold is written as is (its "not running" reply resumes the session).
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_2")).toBeNull());
  expect(await context.hub.sendInput(runnerId, send(9, "ses_2"))).toBe("written");
});

test("while a connection's catch-up runs, a session it hasn't decided gets no input but a start, until it is decided or the catch-up is over", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const send = (n: number, sessionId: string): NumberedInput => ({ type: "session.send", sessionId, n, text: `m${n}` });
  let finish!: () => void;
  const finishing = new Promise<void>((resolve) => (finish = resolve));
  let connection = "";
  context.hub.onCaughtUp(async (_id, _live, conn) => {
    connection = conn;
    await finishing;
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_1", received: 2 }] });
  await vi.waitFor(() => expect(connection).not.toBe(""));
  // Held by the runner: its inputs wait too, until its catch-up has decided it (its permissions narrowed again first).
  const held = context.hub.decided(runnerId, "ses_1");
  expect(held).toBeInstanceOf(Promise);
  expect(await context.hub.sendInput(runnerId, send(3, "ses_1"))).toBe("undecided");
  context.hub.decide(runnerId, connection, "ses_1");
  await held;
  expect(context.hub.decided(runnerId, "ses_1")).toBeNull();
  expect(await context.hub.sendInput(runnerId, send(3, "ses_1"))).toBe("written");
  // Neither held nor decided: it may be lost (and resumed), so nothing is written to it yet.
  const waiting = context.hub.decided(runnerId, "ses_2");
  expect(waiting).toBeInstanceOf(Promise);
  expect(await context.hub.sendInput(runnerId, send(1, "ses_2"))).toBe("undecided");
  // Another connection's decision is no decision here.
  context.hub.decide(runnerId, "conn_elsewhere", "ses_2");
  expect(context.hub.decided(runnerId, "ses_2")).toBe(waiting);
  context.hub.decide(runnerId, connection, "ses_2");
  await waiting;
  expect(context.hub.decided(runnerId, "ses_2")).toBeNull();
  expect(await context.hub.sendInput(runnerId, send(1, "ses_2"))).toBe("written");
  // A start goes whatever was decided, and what follows it then.
  const start: NumberedInput = {
    type: "session.start",
    n: 4,
    start: {
      sessionId: "ses_5",
      harness: "claude-code",
      permissionMode: "default",
      cwd: { mode: "per-run", runKey: "run_5" },
      systemPrompt: "",
      prompt: "hi",
      expectedOutputs: [],
      interactive: true,
      skills: [],
      mcpServers: [],
    },
  };
  expect(await context.hub.sendInput(runnerId, start)).toBe("written");
  expect(context.hub.decided(runnerId, "ses_5")).toBeNull();
  expect(await context.hub.sendInput(runnerId, send(5, "ses_5"))).toBe("written");
  const other = context.hub.decided(runnerId, "ses_3")!;
  // The catch-up's end settles what still waits: an unheld input is written as is from then on.
  finish();
  await other;
  expect(await context.hub.sendInput(runnerId, send(1, "ses_3"))).toBe("written");
  // A connection that ends settles it too.
  const next = fakeRunner(url, token);
  let hang = true;
  context.hub.onCaughtUp(async () => {
    while (hang) await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await next.opened;
  next.send(hello);
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_4")).toBeInstanceOf(Promise));
  const cut = context.hub.decided(runnerId, "ses_4")!;
  next.ws.terminate();
  await cut;
  hang = false;
});

test("a numbered input built for one connection goes on no other: refused as moved, nothing held for it there, and counted", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { context, runnerId, token, url } = await pairedRunner();
  const send = (n: number): NumberedInput => ({ type: "session.send", sessionId: "ses_1", n, text: `m${n}` });
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_1")).toBeNull());
  const on = context.hub.readyConnection(runnerId)!;
  expect(on).toMatch(/^conn_/);
  expect(await context.hub.sendInput(runnerId, send(1), on)).toBe("written");
  expect(await first.next()).toEqual(send(1));
  const second = fakeRunner(url, token);
  await second.opened;
  await first.closed;
  expect(context.hub.readyConnection(runnerId)).toBeNull();
  second.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_1")).toBeNull());
  expect(context.hub.readyConnection(runnerId)).not.toBe(on);
  // Read for the first connection: the second never gets it, and holds nothing of it.
  expect(await context.hub.sendInput(runnerId, send(2), on)).toBe("moved");
  expect(context.hub.inputOnItsWay(runnerId, "ses_1", 2)).toBe(false);
  // Built again for the second, it goes there, first.
  const again = send(1);
  expect(await context.hub.sendInput(runnerId, again, context.hub.readyConnection(runnerId)!)).toBe("written");
  expect(await second.next()).toEqual(again);
  expect(await t.metrics()).toContainEqual({ name: "dispand.runner.inputs", attributes: { "dispand.result": "moved" } });
});

test("a connection holds the sessions its hello listed and those started on it, and a frame pinned to another goes nowhere", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_listed", received: 1 }] });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  expect(context.hub.holds(runnerId, "ses_listed")).toBe(true);
  expect(context.hub.holds(runnerId, "ses_other")).toBe(false);
  // A permissions update pinned to a connection that isn't the ready one is not written.
  const permissions = { type: "session.permissions" as const, sessionId: "ses_listed", servers: [] };
  expect(await context.hub.send(runnerId, permissions, "conn_gone")).toBe(false);
  expect(await context.hub.send(runnerId, permissions, context.hub.readyConnection(runnerId)!)).toMatch(/^conn_/);
  runner.ws.terminate();
  await vi.waitFor(() => expect(context.hub.holds(runnerId, "ses_listed")).toBe(false));
});

test("a numbered input whose write fails isn't held on the connection: the next send writes it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_1", received: 2 }] });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  // Its catch-up has decided the session: its inputs go from then on, not 'undecided'.
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_1")).toBeNull());
  const send: NumberedInput = { type: "session.send", sessionId: "ses_1", n: 3, text: "m3" };
  vi.spyOn(context.hub as unknown as { write: () => Promise<void> }, "write").mockRejectedValueOnce(new Error("closed"));
  expect(await context.hub.sendInput(runnerId, send)).toBe("offline");
  expect(context.hub.inputOnItsWay(runnerId, "ses_1", 3)).toBe(false);
  expect(await context.hub.sendInput(runnerId, send)).toBe("written");
});

test("a frame its runner never reads ends the connection at the write deadline, and the write fails", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  // Its socket never says the frame left: the runner stopped reading.
  const conn = (context.hub as unknown as { connections: Map<string, { ws: { send: (...args: unknown[]) => void } }> }).connections.get(runnerId)!;
  conn.ws.send = () => {};
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const sending = context.hub.send(runnerId, { type: "session.stop", sessionId: "ses_1" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(context.hub.isOnline(runnerId)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sending).toBe(false);
    expect(context.hub.isOnline(runnerId)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("a runner that stops reading is disconnected once a write waits past the deadline", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  // Its catch-up is over: an input of a session it doesn't hold goes as it is.
  await vi.waitFor(() => expect(context.hub.decided(runnerId, "ses_x")).toBeNull());
  // The runner stops reading: frames back up in the socket until a write can't leave.
  (runner.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const text = "x".repeat(150_000);
    const writes = Array.from({ length: 200 }, (_, i) => context.hub.sendInput(runnerId, { type: "session.send", sessionId: "ses_x", n: i + 1, text }));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(context.hub.isOnline(runnerId)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(context.hub.isOnline(runnerId)).toBe(false);
    // The writes that couldn't leave failed, as on a closed connection.
    expect(await Promise.all(writes)).toContain("offline");
  } finally {
    vi.useRealTimers();
  }
});

test("a write failing mid-reconnect returns false, and the next send on the new connection works", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));

  // The socket is going away under the hub's write.
  vi.spyOn(WebSocket.prototype, "send").mockImplementationOnce(function (this: WebSocket, _data: unknown, cb?: (err?: Error) => void) {
    cb?.(new Error("socket closed"));
  } as WebSocket["send"]);
  const lost: ServerToRunner = { type: "session.stop", sessionId: "ses_1" };
  expect(await context.hub.send(runnerId, lost)).toBe(false);

  const second = fakeRunner(url, token);
  await second.opened;
  await first.closed;
  second.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const next: ServerToRunner = { type: "session.interrupt", sessionId: "ses_1" };
  expect(await context.hub.send(runnerId, next)).toMatch(/^conn_/);
  expect(await second.next()).toEqual(next);
});

test("a client that resets during the upgrade doesn't crash the server", async () => {
  const { token, url } = await pairedRunner();
  const { port } = new URL(url);
  for (let i = 0; i < 5; i++) {
    const raw = connect(Number(port), "127.0.0.1");
    raw.on("error", () => {});
    await new Promise((resolve) => raw.once("connect", resolve));
    raw.write(
      "GET /runner/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        `Authorization: Bearer ${i % 2 ? token : "not-a-token"}\r\nDispand-Protocol: ${PROTOCOL_VERSION}\r\n\r\n`,
    );
    raw.resetAndDestroy();
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Still serving: a bad token gets its 401.
  expect(await upgradeStatus(url, { authorization: "Bearer not-a-token", "dispand-protocol": String(PROTOCOL_VERSION) })).toBe(401);
});

test("a reconnect while the handler runs doesn't handle the same seq twice", async () => {
  const { context, token, url } = await pairedRunner();
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  context.hub.onEvent(async () => {
    calls++;
    await held;
  });
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  first.send(event(1));
  await vi.waitFor(() => expect(calls).toBe(1));

  // The runner reconnects (the old socket is replaced) and resends seq 1, still unacked.
  const second = fakeRunner(url, token);
  await second.opened;
  second.send(hello);
  second.send(event(1));
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  expect(await second.next()).toEqual({ type: "ack", seq: 1 });
  expect(calls).toBe(1);
});

/** A raw TCP upgrade request; resolves with what the server answered (or "" if it closed silently). */
async function rawUpgrade(url: string, target: string, headers: Record<string, string> = {}) {
  const { port } = new URL(url);
  const raw = connect(Number(port), "127.0.0.1");
  cleanup.push(() => raw.destroy());
  raw.on("error", () => {});
  await new Promise((resolve) => raw.once("connect", resolve));
  const lines = [
    `GET ${target} HTTP/1.1`,
    "Host: x",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
  ];
  raw.write(lines.join("\r\n") + "\r\n\r\n");
  const response = await new Promise<string>((resolve) => {
    raw.once("data", (d) => resolve(String(d)));
    raw.once("close", () => resolve(""));
  });
  return { raw, response };
}

test("malformed and unknown upgrade targets are refused and the server keeps serving", async () => {
  const { token, url } = await pairedRunner();
  const auth = { Authorization: `Bearer ${token}`, "Dispand-Protocol": String(PROTOCOL_VERSION) };
  // Targets `new URL()` can't parse.
  for (const target of ["//[", "http://[::1", "//a:b@[", "http://%zz"]) {
    expect((await rawUpgrade(url, target, auth)).response).toMatch(/^HTTP\/1\.1 400 /);
  }
  for (const target of ["/elsewhere", "/%", "*", "/runner/ws/../x"]) {
    expect((await rawUpgrade(url, target, auth)).response).toMatch(/^HTTP\/1\.1 404 /);
  }
  expect(await (await fetch(url.replace("ws:", "http:"))).text()).toBe("ok");
  const runner = fakeRunner(url, token);
  await runner.opened;
});

test("a hub that can't load refuses the upgrade with 503", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const url = await listen(async () => {
    throw new Error("database unavailable");
  });
  expect((await rawUpgrade(url, "/runner/ws")).response).toMatch(/^HTTP\/1\.1 503 /);
  expect(t.logs().map((r) => r.body)).toContain("runner hub unavailable");
});

test("a malformed frame from an authenticated runner closes only that connection", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const { raw, response } = await rawUpgrade(url, "/runner/ws", {
    Authorization: `Bearer ${token}`,
    "Dispand-Protocol": String(PROTOCOL_VERSION),
  });
  expect(response).toMatch(/^HTTP\/1\.1 101 /);
  const closed = new Promise((resolve) => raw.once("close", resolve));
  raw.write(Buffer.from([0x81, 0x02, 0x68, 0x69])); // a text frame without the client mask
  await closed;
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));

  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
});

test("a revoke racing an in-flight upgrade leaves the runner offline", { tags: ["pglite-only"] }, async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const { started, release } = holdTokenLookups(context.db);

  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) } });
  cleanup.push(() => ws.terminate());
  ws.on("error", () => {});
  ws.on("open", () => {
    ws.send(JSON.stringify(hello));
    ws.send(JSON.stringify(event(1)));
  });
  const outcome = new Promise<string>((resolve) => {
    ws.on("unexpected-response", (_req, res) => resolve(`refused ${res.statusCode}`));
    ws.on("close", () => resolve("closed"));
  });
  await started; // the token was read before the revoke commits
  await call(router.runners.revoke, { runnerId }, { context });
  release();

  expect(await outcome).toBe("refused 401");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(context.hub.isOnline(runnerId)).toBe(false);
  const [row] = await context.db.select().from(runners).where(eq(runners.id, runnerId));
  expect(row!.lastSeq).toBe(0);
});

test("a handler whose insert fails logs nothing of the event", async () => {
  const { context, token, url } = await pairedRunner();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  // The insert fails, and Drizzle's error carries the bound params.
  context.hub.onEvent(async (_r, _s, e) => {
    await context.db.execute(sql`insert into missing_table values (${e.type === "text" ? e.delta : ""})`);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1, { type: "text", delta: "secret-token-in-payload" }));
  expect(await runner.closed).toBe(1011);
  expect(t.logs()).not.toEqual([]);
  const logged = await t.all();
  expect(logged).not.toContain("secret-token-in-payload");
  expect(logged).not.toContain("insert into");
});

test("a frame over the payload limit closes the connection and the server keeps serving", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.ws.send("x".repeat(1024 * 1024 + 1));
  expect(await runner.closed).toBe(1009);

  const again = fakeRunner(url, token);
  await again.opened;
  again.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
});

test("a runner flooding past the pending limit is closed with 1008, and the server keeps serving", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const handling = new Promise<void>((resolve) => (entered = resolve));
  context.hub.onEvent(async () => {
    calls++;
    entered();
    await held;
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1));
  // Its hello handled, its first event held in the handler: the rest pile up.
  await handling;
  for (let seq = 2; seq <= 1100; seq++) runner.send(event(seq));
  expect(await runner.closed).toBe(1008);
  release();

  // Nothing it had waiting was handled; it reconnects and resends from its first unacked event.
  const again = fakeRunner(url, token);
  await again.opened;
  again.send(hello);
  again.send(event(2));
  expect(await again.next()).toEqual({ type: "ack", seq: 2 });
  expect(calls).toBe(2);
  expect(context.hub.isOnline(runnerId)).toBe(true);
});

test("a burst under the pending limit is fully handled", async () => {
  const { context, token, url } = await pairedRunner();
  const handled: number[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  context.hub.onEvent(async (_runnerId, _sessionId, e) => {
    await held;
    handled.push(Number(e.type === "text" ? e.delta.slice(1) : 0));
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  for (let seq = 1; seq <= 300; seq++) runner.send(event(seq));
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  for (let seq = 1; seq <= 300; seq++) expect(await runner.next()).toEqual({ type: "ack", seq });
  expect(handled).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
});

test("a replaced connection's waiting messages are dropped, not kept on the runner's allowance", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const handled: number[] = [];
  context.hub.onEvent(async (_r, _s, e) => {
    await held;
    handled.push(Number(e.type === "text" ? e.delta.slice(1) : 0));
  });
  const pending = () => (context.hub as unknown as { states: Map<string, { pending: unknown[] }> }).states.get(runnerId)!.pending.length;
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  for (let seq = 1; seq <= 600; seq++) first.send(event(seq));
  await vi.waitFor(() => expect(pending()).toBe(599)); // seq 1 is in the handler

  const second = fakeRunner(url, token);
  await second.opened;
  await vi.waitFor(() => expect(pending()).toBe(0));
  const queued = received(context.hub, runnerId, 700);
  second.send(hello);
  for (let seq = 2; seq <= 700; seq++) second.send(event(seq)); // more than the first had left: still under the limit
  await queued;
  expect(pending()).toBe(700);
  release();
  // Each event is acked once handled, in order: the last ack follows the last of them.
  for (let seq = 2; seq <= 700; seq++) expect(await second.next()).toEqual({ type: "ack", seq });
  expect(handled).toEqual(Array.from({ length: 700 }, (_, i) => i + 1));
});

test("close() closes every runner socket", async () => {
  const one = await pairedRunner();
  const two = await pairRunner(one.context, "Laptop");
  const a = fakeRunner(one.url, one.token);
  const b = fakeRunner(one.url, two.token);
  await Promise.all([a.opened, b.opened]);
  a.send(hello);
  b.send(hello);
  await vi.waitFor(() => expect(one.context.hub.isOnline(two.runnerId)).toBe(true));
  void one.context.hub.close();
  expect(await Promise.all([a.closed, b.closed])).toEqual([1001, 1001]);
  expect(one.context.hub.isOnline(one.runnerId)).toBe(false);
  expect(one.context.hub.isOnline(two.runnerId)).toBe(false);
});

test("300 reconnects behind a stalled handler retain nothing of the dropped connections", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  // Stalled, like a database call that hangs: its promise stays reachable until released.
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const handling = new Promise<void>((resolve) => (entered = resolve));
  context.hub.onEvent(() => (entered(), stalled));
  const state = () => (context.hub as unknown as { states: Map<string, { pending: unknown[] }> }).states.get(runnerId)!;
  const gc = (globalThis as { gc?: () => void }).gc!;
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  first.send(event(1));
  // Its hello handled, its first event stalled in the handler: what follows only queues.
  await handling;

  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 300; i++) {
    const runner = fakeRunner(url, token);
    await runner.opened;
    // Just under the pending limit each time: the replaced connection's are dropped.
    const queued = received(context.hub, runnerId, 899);
    for (let seq = 2; seq <= 900; seq++) runner.send(event(seq));
    await queued;
    expect(state().pending).toHaveLength(899);
  }
  const last = fakeRunner(url, token);
  await last.opened;
  await vi.waitFor(() => expect(state().pending).toHaveLength(0));
  for (const fn of cleanup.splice(1)) fn();
  await new Promise((resolve) => setTimeout(resolve, 200));
  gc();
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(8 * 1024 * 1024);
  release();
  // 300 PGlite-backed connections: about 3 minutes on a loaded machine, past the 30 s default; ten minutes, as a busy CI machine goes past 3.
}, 600_000);

test("an upgrade still looking up its token when the hub closes is refused, and no socket stays open", { tags: ["pglite-only"] }, async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const { started, release } = holdTokenLookups(context.db);
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) } });
  cleanup.push(() => ws.terminate());
  ws.on("error", () => {});
  const outcome = new Promise<string>((resolve) => {
    ws.on("unexpected-response", (_req, res) => resolve(`refused ${res.statusCode}`));
    ws.on("open", () => resolve("opened"));
  });
  await started;
  void context.hub.close();
  release();

  expect(await outcome).toBe("refused 503");
  expect(context.hub.isOnline(runnerId)).toBe(false);
  expect((context.hub as unknown as { wss: { clients: Set<unknown> } }).wss.clients.size).toBe(0);
  // New upgrades are refused at once.
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) })).toBe(503);
});

test("a connection closed mid-burst leaves nothing on the runner's allowance: the replayed burst is accepted", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  context.hub.onEvent(() => held);
  const pending = () => (context.hub as unknown as { states: Map<string, { pending: unknown[] }> }).states.get(runnerId)!.pending.length;
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  for (let seq = 1; seq <= 900; seq++) first.send(event(seq));
  await vi.waitFor(() => expect(pending()).toBe(899));
  first.ws.close();
  await first.closed;
  await vi.waitFor(() => expect(pending()).toBe(0));

  // The runner comes back and replays its unacked burst: well under the limit.
  const second = fakeRunner(url, token);
  await second.opened;
  let closedWith: number | undefined;
  void second.closed.then((code) => (closedWith = code));
  second.send(hello);
  for (let seq = 1; seq <= 900; seq++) second.send(event(seq));
  release();
  for (let seq = 1; seq <= 900; seq++) expect(await second.next()).toEqual({ type: "ack", seq });
  expect(closedWith).toBeUndefined();
});

test("at shutdown, a replaced socket that never answers the close handshake is terminated", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const auth = { Authorization: `Bearer ${token}`, "Dispand-Protocol": String(PROTOCOL_VERSION) };
  const { raw, response } = await rawUpgrade(url, "/runner/ws", auth);
  expect(response).toMatch(/^HTTP\/1\.1 101 /);
  raw.on("data", () => {}); // reads the close frame, never answers it
  const closed = new Promise((resolve) => raw.once("close", resolve));
  // A new connection replaces it: the old one is asked to close and never does.
  const next = fakeRunner(url, token);
  await next.opened;
  next.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));

  const started = Date.now();
  void context.hub.close();
  await closed;
  expect(Date.now() - started).toBeLessThan(2500);
  await vi.waitFor(() => expect((context.hub as unknown as { wss: { clients: Set<unknown> } }).wss.clients.size).toBe(0));
});

test("a message refused by the protocol (a NUL in a text delta) is dropped and the connection stays usable", async () => {
  const { context, token, url } = await pairedRunner();
  const handled: number[] = [];
  context.hub.onEvent(async () => {
    handled.push(1);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1, { type: "text", delta: "a\u0000b" }));
  runner.send(event(2));
  expect(await runner.next()).toEqual({ type: "ack", seq: 2 });
  expect(handled).toEqual([1]);
  expect(runner.ws.readyState).toBe(WebSocket.OPEN);
});

// Each site that removes a connection, drops queued messages or closes a socket: what the old
// regex matched outside `retire`, as tokens (`connections.delete(` or `.clear(`, `.pending =`,
// `.pending.filter(`, `.splice(` or `.pop(`, `.close(` with a code, `.terminate(`), by the
// declaration it is in and its statement, compared by shape, in source order. All are in `retire`,
// which stays private: one added, moved or removed fails until listed.
const RETIRES: [string, string][] = [
  ["RunnerHub.retire", "this.connections.delete(conn.runnerId);"],
  // Its `.pending =` and its `.pending.filter(`.
  ["RunnerHub.retire", "state.pending = state.pending.filter((p) => p.conn !== conn);"],
  ["RunnerHub.retire", "state.pending = state.pending.filter((p) => p.conn !== conn);"],
  ["RunnerHub.retire", "if (code !== undefined && conn.ws.readyState !== WebSocket.CLOSING) conn.ws.close(code, reason);"],
  ["RunnerHub.retire", "if (conn.ws.readyState !== WebSocket.CLOSED) conn.ws.terminate();"],
];

test("connections end only through retire()", () => {
  const source = parse("hub.ts", readFileSync(new URL("./hub.ts", import.meta.url), "utf8"));
  const DOT = [".", "?."];
  // A name ending as the old regex's text did (no word boundary before it: `this.#connections` too).
  const ends = (name: string) => (t: ts.Node) => (ts.isIdentifier(t) || ts.isPrivateIdentifier(t)) && t.text.endsWith(name);
  const patterns: Step[][] = [
    [ends("connections"), optional("!"), DOT, named("delete", "clear"), optional("!"), optional("?."), "("],
    // `=` as the old regex read it, so `==` and `===` too.
    [DOT, named("pending"), optional("!"), (t) => t.getText().startsWith("=")],
    [DOT, named("pending"), optional("!"), DOT, named("filter", "splice", "pop"), optional("!"), optional("?."), "("],
    // With any argument, where the old regex took a number (`.close(1000`).
    [DOT, named("close"), optional("!"), optional("?."), "(", (t) => t.getText() !== ")"],
    [DOT, named("terminate"), optional("!"), optional("?."), "("],
  ];
  const sites = patterns.flatMap((pattern) => match(source, pattern).map(([at]) => at!)).sort((a, b) => a.getStart() - b.getStart());
  const listed = sites.map((at) => {
    const path = owner(at)?.path;
    const entry = RETIRES.find(([p, code]) => p === path && shape(statement(code)) === shape(statementOf(at)));
    return entry ? entry.join(": ") : `${path ?? "?"}: ${statementOf(at).getText()} (${where(at)}, not listed)`;
  });
  expect(listed).toEqual(RETIRES.map((entry) => entry.join(": ")));
  // As the old test found it: `private retire(`.
  expect(ts.getModifiers(owner(sites[0]!)!.node as ts.MethodDeclaration)?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)).toBe(true);
});

test("an event Postgres refuses as data (class 22) is logged, acked and dropped; the runner moves on", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  // Validation can't foresee every value storage refuses: stand one in with a cast the handler makes.
  const handled: string[] = [];
  context.hub.onEvent(async (_r, _s, e) => {
    const delta = e.type === "text" ? e.delta : e.type;
    handled.push(delta);
    await context.db.execute(sql`select ${delta}::int`);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1, { type: "text", delta: "boom" }));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  runner.send(event(2, { type: "text", delta: "2" }));
  expect(await runner.next()).toEqual({ type: "ack", seq: 2 });
  expect(runner.ws.readyState).toBe(WebSocket.OPEN);
  expect(handled).toEqual(["boom", "2"]);
  expect(t.logs()[0]).toMatchObject({ body: "runner event not storable, dropped", attributes: { runnerId, "db.response.status_code": "22P02" } });
  // A resend of the dropped seq is a duplicate now.
  runner.send(event(1, { type: "text", delta: "boom" }));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  expect(handled).toHaveLength(2);
});

test("caught up: the handler runs once the events sent before hello are handled, then sends go out", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const log: string[] = [];
  context.hub.onEvent(async (_r, _s, e) => {
    log.push(`event ${e.type === "text" ? e.delta : e.type}`);
  });
  context.hub.onCaughtUp(async (id, live) => {
    expect(id).toBe(runnerId);
    expect(context.hub.isOnline(runnerId)).toBe(true);
    log.push(`caught up ${live.map((s) => `${s.id}@${s.received}`).join(",")}`);
  });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_1", received: 1 }], lastSeq: 2 });
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  expect(await context.hub.send(runnerId, { type: "session.interrupt", sessionId: "ses_1" })).toBe(false);
  runner.send(event(2));
  expect(await runner.next()).toEqual({ type: "ack", seq: 2 });
  await vi.waitFor(() => expect(log).toEqual(["event d1", "event d2", "caught up ses_1@1"]));
  // Events after the hello's lastSeq don't reconcile again.
  runner.send(event(3));
  expect(await runner.next()).toEqual({ type: "ack", seq: 3 });
  expect(log).toEqual(["event d1", "event d2", "caught up ses_1@1", "event d3"]);
});

test("each connection is named: its caught-up report and what is written on it carry its id, a reconnect's another", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const reports: string[] = [];
  context.hub.onCaughtUp(async (_id, _live, connection) => {
    reports.push(connection);
  });
  const msg: ServerToRunner = { type: "session.interrupt", sessionId: "ses_1", turnId: "t", requestId: "r" };
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(await context.hub.send(runnerId, msg)).toBe(reports[0]);
  const second = fakeRunner(url, token);
  await second.opened;
  second.send(hello);
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  expect(reports[1]).not.toBe(reports[0]);
  expect(await context.hub.send(runnerId, msg)).toBe(reports[1]);
});

test("a failing caught-up handler drops the connection, and the next hello retries it", async () => {
  const { context, token, url } = await pairedRunner();
  vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  context.hub.onCaughtUp(async () => {
    calls++;
    if (calls === 1) throw new Error("database down");
  });
  const first = fakeRunner(url, token);
  await first.opened;
  first.send(hello);
  expect(await first.closed).toBe(1011);
  const second = fakeRunner(url, token);
  await second.opened;
  second.send(hello);
  await vi.waitFor(() => expect(calls).toBe(2));
});

test("a hello without its replay watermark is refused by the protocol: the runner is never reconciled", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  let reconciled = 0;
  context.hub.onCaughtUp(async () => {
    reconciled++;
  });
  const old = fakeRunner(url, token);
  await old.opened;
  const noWatermark = { ...hello } as Partial<Extract<RunnerToServer, { type: "hello" }>>;
  delete noWatermark.lastSeq;
  old.ws.send(JSON.stringify(noWatermark));
  old.send(event(1));
  // Not ready: the event is handled and acked (the hub keeps no session state), but nothing is reconciled.
  expect(await old.next()).toEqual({ type: "ack", seq: 1 });
  expect(reconciled).toBe(0);
  expect(context.hub.isOnline(runnerId)).toBe(false);
});

test("a runner older than the oldest protocol the hub takes (47: one session's inputs in order) gets 426", async () => {
  const { token, url } = await pairedRunner();
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(OLDEST_PROTOCOL_VERSION - 1) })).toBe(426);
});

test("a runner at the oldest protocol the hub takes connects, is recorded at it, and its calls come without arguments", async () => {
  expect(OLDEST_PROTOCOL_VERSION).toBeLessThan(PROTOCOL_VERSION);
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token, OLDEST_PROTOCOL_VERSION);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const [row] = await context.db.select({ protocolVersion: runners.protocolVersion }).from(runners).where(eq(runners.id, runnerId));
  expect(row!.protocolVersion).toBe(OLDEST_PROTOCOL_VERSION);
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed).toMatchObject({ status: "online", kind: "bare" });
  runner.send(event(1, { type: "tool", name: "Bash", status: "started" }));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
});

test("a v1 runner gets 426, and runners.list says it is outdated with the update command", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": "1" })).toBe(426);
  // Only once the token is known: anyone else gets 401, and nothing is recorded.
  expect(await upgradeStatus(url, { authorization: "Bearer not-a-token", "dispand-protocol": "1" })).toBe(401);
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed).toEqual(
    expect.objectContaining({
      id: runnerId,
      status: "outdated",
      updateCommand: `curl -fsSL ${context.auth.options.baseURL}/runner/install.sh | sh -s -- --update`,
    }),
  );

  // Updated: it connects with v2 and is online again, with no update command.
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const [online] = await call(router.runners.list, undefined, { context });
  expect(online).toMatchObject({ status: "online" });
  expect(online).not.toHaveProperty("updateCommand");
  runner.ws.close();
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
  const [offline] = await call(router.runners.list, undefined, { context });
  expect(offline).toMatchObject({ status: "offline" });
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const IMAGE = "ghcr.io/polystartup/dispand-runner:sha-0123456";

test("runners.list › an outdated container runner gets the image update for the server's commit, and a runner of unknown kind install.sh --update too", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const withCommit = { ...context, commit: COMMIT };
  // Its last hello, at this protocol, was the container supervisor's; then it came back older.
  await context.db
    .update(runners)
    .set({ clis: { claude: "2.1.0", sandboxed: true } })
    .where(eq(runners.id, runnerId));
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(OLDEST_PROTOCOL_VERSION - 1) })).toBe(426);
  const [container] = await call(router.runners.list, undefined, { context: withCommit });
  expect(container).toMatchObject({
    status: "outdated",
    ahead: false,
    imageUpdate: {
      image: IMAGE,
      compose: `docker pull ${IMAGE} && docker tag ${IMAGE} ghcr.io/polystartup/dispand-runner:latest && printf '\\nDISPAND_RUNNER_IMAGE=%s\\n' ${IMAGE} >> .env && DISPAND_RUNNER_IMAGE=${IMAGE} docker compose up -d --pull never -t 480`,
      // The script of the server's commit, fetched before the runner stops; a run cut short is safe to run again.
      vm: `f="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/${COMMIT}/deploy/runner/cloud-init.sh -o "$f" && sudo docker pull ${IMAGE} && sudo docker tag ${IMAGE} ghcr.io/polystartup/dispand-runner:latest && { sudo docker stop -t 480 dispand-runner; sudo docker rm -f dispand-runner; sudo env DISPAND_RUNNER_IMAGE=${IMAGE} bash "$f"; }; rm -f "$f"`,
    },
  });
  expect(container).not.toHaveProperty("updateCommand");
  // No `sandboxed` on record: a bare install is known only from a hello at this protocol, so it may be either.
  await context.db
    .update(runners)
    .set({ clis: { claude: "2.1.0" } })
    .where(eq(runners.id, runnerId));
  const [unknown] = await call(router.runners.list, undefined, { context: withCommit });
  expect(unknown).toMatchObject({
    status: "outdated",
    imageUpdate: { image: IMAGE },
    updateCommand: `curl -fsSL ${context.auth.options.baseURL}/runner/install.sh | sh -s -- --update`,
  });
});

test("runners.list › an outdated runner that once reported sandboxed gets only the container update", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, clis: { claude: "2.1.0", sandboxed: true } });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  runner.ws.close();
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
  // A 426 records only the version it was refused for: the hello's `clis` stay.
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(OLDEST_PROTOCOL_VERSION - 1) })).toBe(426);
  const [listed] = await call(router.runners.list, undefined, { context: { ...context, commit: COMMIT } });
  expect(listed).toMatchObject({ status: "outdated", imageUpdate: { image: IMAGE } });
  expect(listed).not.toHaveProperty("updateCommand");
});

test("runners.list › a runner one protocol version ahead of the server shows the image to run", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  await context.db
    .update(runners)
    .set({ clis: { claude: "2.1.0", sandboxed: true } })
    .where(eq(runners.id, runnerId));
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION + 1) })).toBe(400);
  const [listed] = await call(router.runners.list, undefined, { context: { ...context, commit: COMMIT } });
  expect(listed).toMatchObject({ status: "outdated", ahead: true, imageUpdate: { image: IMAGE } });
  // Back on this server's protocol, it is itself again.
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  runner.ws.close();
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(false));
  const [offline] = await call(router.runners.list, undefined, { context });
  expect(offline).toMatchObject({ status: "offline" });
  expect(offline).not.toHaveProperty("imageUpdate");
});

test("runners.list › each runner's kind: the container's from its sandboxed hello, the bare install's only from a hello at a protocol the hub takes, unknown otherwise", async () => {
  const { context, runnerId } = await pairedRunner();
  const kindOf = async (clis: { claude?: string; sandboxed?: boolean }, protocolVersion: number | null) => {
    await context.db.update(runners).set({ clis, protocolVersion }).where(eq(runners.id, runnerId));
    return ((await call(router.runners.list, undefined, { context })) as { kind: string }[])[0]!.kind;
  };
  expect(await kindOf({}, null)).toBe("unknown");
  expect(await kindOf({ claude: "2.1.0" }, PROTOCOL_VERSION)).toBe("bare");
  expect(await kindOf({ claude: "2.1.0" }, OLDEST_PROTOCOL_VERSION)).toBe("bare");
  expect(await kindOf({ claude: "2.1.0" }, OLDEST_PROTOCOL_VERSION - 1)).toBe("unknown");
  expect(await kindOf({ claude: "2.1.0", sandboxed: true }, PROTOCOL_VERSION)).toBe("container");
  expect(await kindOf({ claude: "2.1.0", sandboxed: true }, OLDEST_PROTOCOL_VERSION - 1)).toBe("container");
});

test("runners.list › a server built without a recorded commit names the latest runner image", async () => {
  const { context, token, url } = await pairedRunner();
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(OLDEST_PROTOCOL_VERSION - 1) })).toBe(426);
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed).toMatchObject({ imageUpdate: { image: "ghcr.io/polystartup/dispand-runner:latest" } });
  expect((listed as { imageUpdate: { vm: string } }).imageUpdate.vm).toContain(
    "https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh",
  );
});

test("a runner last seen before protocol 2 is outdated", async () => {
  const { context, runnerId } = await pairedRunner();
  // What the migration does to the runners seen before it.
  await context.db.update(runners).set({ protocolVersion: 1, lastSeenAt: new Date() }).where(eq(runners.id, runnerId));
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed).toMatchObject({ status: "outdated" });
});

test("an unknown protocol version is refused with 400, and only a number is recorded", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  for (const protocol of ["x", "", "1e3"]) {
    expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": protocol })).toBe(400);
  }
  const [row] = await context.db.select({ protocolVersion: runners.protocolVersion }).from(runners).where(eq(runners.id, runnerId));
  expect(row!.protocolVersion).toBeNull();
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION + 1) })).toBe(400);
});

test("hello records Codex's version and sign-in state, and the runner's own MCP servers", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, clis: { claude: "2.1.0", codex: { version: "0.166.0", signedIn: false } }, tools: ["fetch", "brave-search"] });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed?.clis).toEqual({ claude: "2.1.0", codex: { version: "0.166.0", signedIn: false } });
  expect(listed?.tools).toEqual(["fetch", "brave-search"]);
});

test("refreshClis persists a correlated replacement report and keeps the last inventory on failure", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const refresh = () => call(router.runners.refreshClis, { runnerId }, { context });
  await expect(refresh()).rejects.toMatchObject({ code: "CONFLICT" });
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const member = await personContext(context, "member", "member");
  await expect(call(router.runners.refreshClis, { runnerId }, { context: member })).rejects.toMatchObject({ code: "FORBIDDEN" });

  const report = { codex: { version: "1.0", signedIn: false } };
  const refreshed = refresh();
  const msg = await runner.next();
  if (msg.type !== "clis.request") throw new Error("expected a CLI scan");
  runner.send({ type: "clis.replied", requestId: msg.requestId, clis: report });
  await refreshed;

  const failure = expect(refresh()).rejects.toMatchObject({ code: "CONFLICT" });
  const retry = await runner.next();
  if (retry.type !== "clis.request") throw new Error("expected a CLI scan");
  runner.send({ type: "clis.replied", requestId: "unrequested", clis: {} });
  runner.send({ type: "clis.replied", requestId: retry.requestId, error: "scan unavailable" });
  await failure;
  const [listed] = await call(router.runners.list, undefined, { context });
  expect(listed?.clis).toEqual(report);
});

test("handBackFile takes the file only its own runner uploads while the request waits, once, and is traced", async () => {
  const telemetry = await captureTelemetry();
  const { context, runnerId, token, url } = await pairedRunner();
  const laptop = await pairRunner(context, "Laptop");
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const upload = (requestId: string, bearer: string, body = "a,b\n") =>
    handleRunnerFile(
      new Request(`https://dispand.test/runner/files/${requestId}`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body }),
      context,
      requestId,
    );
  // Nothing waits yet: no upload is taken.
  expect((await upload("req_1", token)).status).toBe(404);
  const sent = context.hub.handBackFile(runnerId, { type: "files.send", requestId: "req_1", sessionId: "ses_1", path: "out/a.csv" });
  expect(await runner.next()).toEqual({ type: "files.send", requestId: "req_1", sessionId: "ses_1", path: "out/a.csv" });
  // Another runner's token can't deliver this runner's file, an unknown token isn't a runner, and a second upload isn't taken.
  expect((await upload("req_1", laptop.token, "forged")).status).toBe(404);
  expect((await upload("req_1", "rt_nobody")).status).toBe(401);
  // While the install refuses the runner's organization, nothing is taken.
  const lift = refusing(context.db, context.organizationId, { key: "organization.refused", link: "/elsewhere" });
  expect((await upload("req_1", token)).status).toBe(403);
  lift();
  // Only a POST, and at most 10 MiB, which leaves the request waiting.
  const get = new Request("https://dispand.test/runner/files/req_1", { headers: { authorization: `Bearer ${token}` } });
  expect((await handleRunnerFile(get, context, "req_1")).status).toBe(405);
  expect((await upload("req_1", token, "x".repeat(MAX_FILE_BYTES + 1))).status).toBe(413);
  expect((await upload("req_1", token)).status).toBe(204);
  expect((await upload("req_1", token, "again")).status).toBe(404);
  runner.send({ type: "files.sent", requestId: "req_1" });
  expect(await sent).toEqual({ bytes: Buffer.from("a,b\n") });
  // Settled: a late upload isn't taken.
  expect((await upload("req_1", token)).status).toBe(404);

  // A refusal, and a reply that says sent with nothing uploaded: the agent is told why.
  const refused = context.hub.handBackFile(runnerId, { type: "files.send", requestId: "req_2", sessionId: "ses_1", path: "x" });
  await runner.next();
  runner.send({ type: "files.sent", requestId: "req_2", error: "No such file." });
  expect(await refused).toEqual({ error: "No such file." });
  const empty = context.hub.handBackFile(runnerId, { type: "files.send", requestId: "req_3", sessionId: "ses_1", path: "x" });
  await runner.next();
  runner.send({ type: "files.sent", requestId: "req_3" });
  expect(await empty).toEqual({ error: "The runner didn't hand over the file." });
  // A runner offline fails it.
  await expect(context.hub.handBackFile(laptop.runnerId, { type: "files.send", requestId: "req_4", sessionId: "ses_2", path: "x" })).rejects.toThrow();
  const spans = telemetry.spans().filter((span) => span.name === "runner.files_send");
  expect(spans.map((span) => span.attributes["dispand.result"])).toEqual(["ok", "refused", "refused", "failed"]);
});

test("request sends tool.discover and resolves with the runner's reply to it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const reply = context.hub.request(runnerId, { type: "tool.discover", requestId: "req_1", tool: "fetch" });
  expect(await runner.next()).toEqual({ type: "tool.discover", requestId: "req_1", tool: "fetch" });
  // Another request id is ignored; the matching one resolves it, and nothing is acked.
  runner.send({ type: "tool.discovered", requestId: "req_other", error: "x" });
  const actions = [{ name: "fetch", description: "Fetches", inputSchema: { type: "object" } }];
  runner.send({ type: "tool.discovered", requestId: "req_1", actions });
  expect(await reply).toEqual({ type: "tool.discovered", requestId: "req_1", actions });
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
});

test("call sends tool.call and resolves only with a tool.called reply to it", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const msg = { type: "tool.call" as const, requestId: "req_c", tool: "mail", action: "search", arguments: { query: "is:unread" } };
  const reply = context.hub.call(runnerId, msg);
  expect(await runner.next()).toEqual(msg);
  // A listing's reply with the same id is not a call's: it resolves nothing.
  runner.send({ type: "tool.discovered", requestId: "req_c", actions: [] });
  runner.send({ type: "tool.called", requestId: "req_c", content: [{ type: "text", text: "[]" }], isError: false });
  expect(await reply).toEqual({ type: "tool.called", requestId: "req_c", content: [{ type: "text", text: "[]" }], isError: false });
  // Traced and counted by outcome, never with its arguments or result.
  const spans = t.spans().filter((sp) => sp.name === "runner.tool_call");
  expect(spans.map((sp) => sp.attributes["dispand.result"])).toEqual(["ok"]);
  expect(JSON.stringify(spans.map((sp) => sp.attributes))).not.toContain("is:unread");
});

test("narrowSession sends session.narrow and resolves with its reply, a refusal included; an offline runner fails it", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const narrow = (requestId: string) => ({ type: "session.narrow" as const, requestId, sessionId: "ses_1", hosts: ["pypi.org"] });
  await expect(context.hub.narrowSession(runnerId, narrow("n0"))).rejects.toThrow("runner offline");
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const narrowed = context.hub.narrowSession(runnerId, narrow("n1"));
  expect(await runner.next()).toEqual(narrow("n1"));
  runner.send({ type: "session.narrowed", requestId: "n1" });
  expect(await narrowed).toEqual({ type: "session.narrowed", requestId: "n1" });
  const refused = context.hub.narrowSession(runnerId, narrow("n2"));
  await runner.next();
  runner.send({ type: "session.narrowed", requestId: "n2", error: "no sandbox" });
  expect(await refused).toEqual({ type: "session.narrowed", requestId: "n2", error: "no sandbox" });
});

test("fetchFiles sends files.fetch and resolves with its reply, a refusal included; an offline runner fails it, each outcome traced", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { context, runnerId, token, url } = await pairedRunner();
  const fetch = (requestId: string) => ({
    type: "files.fetch" as const,
    requestId,
    sessionId: "ses_1",
    files: [{ attachmentId: "att_1", path: ".dispand/attachments/att_1/file.pdf" }],
  });
  await expect(context.hub.fetchFiles(runnerId, fetch("f0"))).rejects.toThrow("runner offline");
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const copied = context.hub.fetchFiles(runnerId, fetch("f1"));
  expect(await runner.next()).toEqual(fetch("f1"));
  // Another request's reply resolves nothing.
  runner.send({ type: "tool.called", requestId: "f1", content: [], isError: false });
  runner.send({ type: "files.fetched", requestId: "f1" });
  expect(await copied).toEqual({ type: "files.fetched", requestId: "f1" });
  const refused = context.hub.fetchFiles(runnerId, fetch("f2"));
  await runner.next();
  runner.send({ type: "files.fetched", requestId: "f2", error: "The runner couldn't copy the file." });
  expect(await refused).toEqual({ type: "files.fetched", requestId: "f2", error: "The runner couldn't copy the file." });
  const spans = t.spans().filter((sp) => sp.name === "runner.files_fetch");
  expect(spans.map((sp) => sp.attributes["dispand.result"])).toEqual(["failed", "ok", "refused"]);
});

test("request fails at once for an offline runner, after its timeout, and when the runner disconnects", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const discover = (requestId: string) => ({ type: "tool.discover" as const, requestId, tool: "fetch" });
  await expect(context.hub.request(runnerId, discover("r0"))).rejects.toThrow("runner offline");
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  await expect(context.hub.request(runnerId, discover("r1"), 50)).rejects.toThrow("timed out");
  const pending = context.hub.request(runnerId, discover("r2"));
  await runner.next();
  await runner.next();
  runner.ws.close();
  await expect(pending).rejects.toThrow("runner offline");
});

test("a runner can't answer another runner's request", async () => {
  const a = await pairedRunner();
  const other = await pairRunner(a.context, "Other");
  const ra = fakeRunner(a.url, a.token);
  const rb = fakeRunner(a.url, other.token);
  await Promise.all([ra.opened, rb.opened]);
  ra.send(hello);
  rb.send(hello);
  await vi.waitFor(() => expect(a.context.hub.isOnline(a.runnerId) && a.context.hub.isOnline(other.runnerId)).toBe(true));
  const reply = a.context.hub.request(a.runnerId, { type: "tool.discover", requestId: "req_1", tool: "fetch" }, 300);
  rb.send({ type: "tool.discovered", requestId: "req_1", actions: [] });
  await expect(reply).rejects.toThrow("timed out");
});

test("request times out even while its write is stalled", async () => {
  const { context, runnerId } = await pairedRunner();
  // A socket under backpressure: the write never completes.
  vi.spyOn(context.hub, "send").mockReturnValue(new Promise<string | false>(() => {}));
  await expect(context.hub.request(runnerId, { type: "tool.discover", requestId: "req_s", tool: "fetch" }, 50)).rejects.toThrow("timed out");
});

test("a runner's connection is counted, each message counted and traced but streamed words, and nothing of their content leaves", async () => {
  const { context, token, url } = await pairedRunner();
  context.hub.onEvent(async () => {});
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send({ type: "event", sessionId: "ses_1", seq: 1, event: { type: "text", delta: "sentinel-streamed-words" } });
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  runner.send({ type: "event", sessionId: "ses_1", seq: 2, event: { type: "result", text: "sentinel-result-text" } });
  expect(await runner.next()).toEqual({ type: "ack", seq: 2 });
  expect(
    t
      .spans()
      .filter((x) => x.name === "runner.message")
      .map((x) => x.attributes["dispand.message.type"]),
  ).toEqual(["hello", "event.result"]);
  const points = await t.metrics();
  expect(points).toContainEqual({ name: "dispand.runner.connections", attributes: { "dispand.result": "accepted" } });
  expect(points).toContainEqual({ name: "dispand.runner.messages", attributes: { "dispand.message.type": "event.text" } });
  const all = await t.all();
  for (const sentinel of ["sentinel-streamed-words", "sentinel-result-text", token]) expect(all).not.toContain(sentinel);
});

test("model discovery correlates replies and records only result metadata", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const pending = call(router.harnesses.models, { runnerId, kind: "codex" }, { context });
  const request = await runner.next();
  if (request.type !== "models.request") throw new Error("expected model request");
  runner.send({ type: "tool.discovered", requestId: request.requestId, actions: [] });
  runner.send({ type: "models.replied", requestId: request.requestId, models: [{ id: "model-a", label: "Model A" }] });
  expect(await pending).toEqual([{ id: "model-a", label: "Model A" }]);
  expect(t.spans().some((s) => s.name === "runner.models")).toBe(true);
  expect(await t.metrics()).toContainEqual({ name: "dispand.runner.model_lists", attributes: { "dispand.result": "ok" } });
});

test("an unknown grant is denied, with the switch on or off, and an unknown enrollment code binds nothing", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  runner.send({ type: "grant.check", askId: "ask_1", grantId: "grant_1" });
  expect(await runner.next()).toEqual({ type: "grant.checked", askId: "ask_1" });
  personalSwitch.on = false;
  onTestFinished(() => void (personalSwitch.on = true));
  runner.send({ type: "grant.check", askId: "ask_3", grantId: "grant_1" });
  expect(await runner.next()).toEqual({ type: "grant.checked", askId: "ask_3" });
  runner.send({ type: "subscription.enroll", askId: "ask_2", harness: "codex", identity: identityA, challenge: "a".repeat(32) });
  expect(await runner.next()).toMatchObject({ type: "subscription.enrolled", askId: "ask_2", error: expect.any(String) });
  expect(await t.metrics()).toContainEqual({ name: "dispand.runner.personal_refusals", attributes: { "dispand.message.type": "grant.check" } });
  expect(await t.metrics()).toContainEqual({ name: "dispand.runner.enrollments", attributes: { "dispand.result": "refused" } });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
  expect(context.hub.isOnline(runnerId)).toBe(true);
});

const identityA = `sha256:${"a".repeat(64)}`;
const identityB = `sha256:${"b".repeat(64)}`;
const signedIn = (identity: string): RunnerToServer => ({
  ...hello,
  clis: { codex: { version: "0.50.0", signedIn: true }, subscriptions: [{ harness: "codex", identity, signInNeeded: false }] },
});

/** A paired runner, online and reporting a Codex subscription signed in as `identityA`, and a member of its workspace. */
async function subscriberRunner() {
  const paired = await pairedRunner();
  const runner = fakeRunner(paired.url, paired.token);
  await runner.opened;
  runner.send(signedIn(identityA));
  await vi.waitFor(() => expect(paired.context.hub.isOnline(paired.runnerId)).toBe(true));
  const mia = await personContext(paired.context, "mia", "member");
  let ask = 0;
  /** Confirms `challenge` on `on` as the runner's Codex sign-in: the hub's reply. */
  const confirm = async (challenge: string, on = runner, identity = identityA) => {
    on.send({ type: "subscription.enroll", askId: `ask_${++ask}`, harness: "codex", identity, challenge });
    return on.next();
  };
  /** A new connection of the runner, which replaces the last, saying `said` as its hello. */
  const reconnect = async (said: RunnerToServer) => {
    const again = fakeRunner(paired.url, paired.token);
    await again.opened;
    again.send(said);
    // Online again once its hello is handled: the last connection was replaced as this one opened.
    await vi.waitFor(() => expect(paired.context.hub.isOnline(paired.runnerId)).toBe(true));
  };
  return { ...paired, runner, mia, confirm, reconnect };
}

test("enrollment binds only with both proofs: the subscriber's challenge, confirmed on the signed-in runner", async () => {
  const { context, runnerId, mia, confirm } = await subscriberRunner();
  // The runner alone: a challenge nobody started binds nothing.
  expect(await confirm("x".repeat(43))).toMatchObject({ error: expect.any(String) });
  // The session alone: a started challenge binds nothing until the runner confirms it.
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
  const reply = await confirm(challenge);
  expect(reply).toMatchObject({ type: "subscription.enrolled", enrollmentId: expect.any(String) });
  const enrollmentId = (reply as { enrollmentId: string }).enrollmentId;
  expect(await context.db.select().from(subscriptionEnrollments)).toMatchObject([
    { id: enrollmentId, workspaceId: context.workspaceId, runnerId, userId: "mia", harness: "codex", identity: identityA },
  ]);
  expect(await call(router.runners.subscriptions, undefined, { context: mia })).toEqual([
    { id: enrollmentId, runnerId, harness: "codex", mine: true, createdAt: expect.any(Date), signInNeeded: false, connectAgain: false },
  ]);
  const [row] = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.subscriptionEnrolled"));
  expect(row?.details).toEqual({ runnerId, userId: "mia" });
  // A second enrollment of the same harness on this runner replaces the first: one per harness per runner.
  const again = await call(router.runners.startEnrollment, { runnerId }, { context });
  expect(await confirm(again.challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  expect(await context.db.select({ userId: subscriptionEnrollments.userId }).from(subscriptionEnrollments)).toEqual([{ userId: context.ownerId }]);
});

test("a challenge replayed, expired or confirmed on another runner binds nothing", async () => {
  const { context, mia, runnerId, confirm } = await subscriberRunner();
  const first = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  expect(await confirm(first.challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  await context.db.delete(subscriptionEnrollments);
  expect(await confirm(first.challenge)).toMatchObject({ error: expect.any(String) });

  const expired = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  await context.db
    .update(subscriptionChallenges)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(isNull(subscriptionChallenges.usedAt));
  expect(await confirm(expired.challenge)).toMatchObject({ error: expect.any(String) });

  const other = await pairRunner(context, "Other");
  const otherRunner = fakeRunner(await listen(context.hub), other.token);
  await otherRunner.opened;
  otherRunner.send(signedIn(identityA));
  await vi.waitFor(() => expect(context.hub.isOnline(other.runnerId)).toBe(true));
  const elsewhere = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  expect(await confirm(elsewhere.challenge, otherRunner)).toMatchObject({ error: expect.any(String) });
  // Spent there: it doesn't bind on its own runner afterwards either.
  expect(await confirm(elsewhere.challenge)).toMatchObject({ error: expect.any(String) });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
});

test("another person's Private runner: its enrollments aren't listed and nobody else starts one", async () => {
  const { context, runnerId, mia, confirm } = await subscriberRunner();
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context });
  expect(await confirm(challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  await context.db.update(runners).set({ access: "private", ownerId: context.ownerId }).where(eq(runners.id, runnerId));
  expect(await call(router.runners.subscriptions, undefined, { context: mia })).toEqual([]);
  await expect(call(router.runners.startEnrollment, { runnerId }, { context: mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.runners.subscriptions, undefined, { context })).toHaveLength(1);
});

test("a changed provider identity invalidates the binding", async () => {
  const { context, mia, runnerId, confirm, reconnect } = await subscriberRunner();
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  expect(await confirm(challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  // A reconnect with the same sign-in keeps it.
  await reconnect(signedIn(identityA));
  await vi.waitFor(async () => expect(await context.db.select().from(subscriptionEnrollments)).toHaveLength(1));
  await reconnect(signedIn(identityB));
  await vi.waitFor(async () => expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]));
  const [row] = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.subscriptionEnded"));
  expect(row?.details).toEqual({ runnerId, userId: "mia", enrollmentId: expect.stringMatching(/^enr_/), reason: "identity-changed" });
});

test("revoking membership or the runner ends it, as the subscriber can, and a removed person regains none", async () => {
  const { context, mia, runnerId, confirm } = await subscriberRunner();
  const enroll = async () => {
    const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
    expect(await confirm(challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  };
  await enroll();
  // Checked at use: without access now, the enrollment holds nowhere, even before any removal path ran.
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "mia"));
  expect(await call(router.runners.subscriptions, undefined, { context })).toEqual([]);
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: "mia", role: "member" });
  expect(await call(router.runners.subscriptions, undefined, { context })).toHaveLength(1);

  await call(router.workspace.removePerson, { organizationId: context.organizationId, workspaceId: context.workspaceId, userId: "mia" }, { context });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
  await context.db.insert(workspaceMembers).values({ workspaceId: context.workspaceId, userId: "mia", role: "member" });
  expect(await call(router.runners.subscriptions, undefined, { context })).toEqual([]);

  // The subscriber ends their own.
  await enroll();
  const [own] = await call(router.runners.subscriptions, undefined, { context: mia });
  await call(router.runners.endSubscription, { enrollmentId: own!.id }, { context: mia });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);

  await enroll();
  await call(router.runners.revoke, { runnerId }, { context });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
  expect(
    (await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.subscriptionEnded")).orderBy(audit.id)).map(
      (r) => r.details.reason,
    ),
  ).toEqual(["access-lost", "revoked", "runner-revoked"]);
});

test("a manager can't enroll another person, end their subscription or read its identity", async () => {
  const { context, mia, runnerId, confirm } = await subscriberRunner();
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  const { enrollmentId } = (await confirm(challenge)) as { enrollmentId: string };
  // The owner manages the workspace: they see the runner has an enrollment, not whose identity.
  expect(await call(router.runners.subscriptions, undefined, { context })).toEqual([
    { id: enrollmentId, runnerId, harness: "codex", mine: false, createdAt: expect.any(Date), signInNeeded: false, connectAgain: false },
  ]);
  await expect(call(router.runners.endSubscription, { enrollmentId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The procedure has no one to name: a challenge binds whoever started it, never the person a manager names.
  const named = await call(router.runners.startEnrollment, { runnerId, userId: "mia" } as never, { context });
  await confirm(named.challenge);
  expect(await context.db.select({ userId: subscriptionEnrollments.userId }).from(subscriptionEnrollments)).toEqual([{ userId: context.ownerId }]);
  // A Job enrolls no one's subscription.
  const job = { ...context, job: await jobIdentity(context) };
  await expect(call(router.runners.startEnrollment, { runnerId }, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.runners.endSubscription, { enrollmentId }, { context: mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("the provider identity digest never reaches runners.list or the stored CLI inventory", async () => {
  const { context, runnerId } = await subscriberRunner();
  const listed = JSON.stringify(await call(router.runners.list, undefined, { context }));
  expect(listed).not.toContain("a".repeat(64));
  const [row] = await context.db.select({ clis: runners.clis }).from(runners).where(eq(runners.id, runnerId));
  expect(row?.clis).toEqual({ codex: { version: "0.50.0", signedIn: true } });
});

test("a sign-in the runner reports as needed shows to the subscriber and to managers, never the digest, and to no other member", async () => {
  const { context, mia, runnerId, confirm, reconnect } = await subscriberRunner();
  const ava = await personContext(context, "ava", "member");
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  const { enrollmentId } = (await confirm(challenge)) as { enrollmentId: string };
  await reconnect({
    ...hello,
    clis: { codex: { version: "0.50.0", signedIn: true }, subscriptions: [{ harness: "codex", identity: identityA, signInNeeded: true }] },
  });
  await vi.waitFor(async () =>
    expect((await context.db.select({ signInNeeded: subscriptionEnrollments.signInNeeded }).from(subscriptionEnrollments))[0]?.signInNeeded).toBe(true),
  );
  const listed = async (as: typeof context) => call(router.runners.subscriptions, undefined, { context: as });
  expect(await listed(mia)).toEqual([
    { id: enrollmentId, runnerId, harness: "codex", mine: true, createdAt: expect.any(Date), signInNeeded: true, connectAgain: false },
  ]);
  expect(await listed(context)).toEqual([
    { id: enrollmentId, runnerId, harness: "codex", mine: false, createdAt: expect.any(Date), signInNeeded: true, connectAgain: false },
  ]);
  expect(await listed(ava)).toEqual([{ id: enrollmentId, runnerId, harness: "codex", mine: false, createdAt: expect.any(Date) }]);
  for (const as of [mia, context, ava]) {
    expect(JSON.stringify(await listed(as))).not.toContain("a".repeat(64));
    expect(JSON.stringify(await call(router.runners.list, undefined, { context: as }))).not.toContain("a".repeat(64));
  }
  // Signed in again while away: it clears, the enrollment holds, and what paused for it is told once the runner caught up.
  const subscribed = vi.fn();
  context.hub.onSubscribed(subscribed);
  await reconnect(signedIn(identityA));
  await vi.waitFor(async () => expect((await listed(mia))[0]).toMatchObject({ id: enrollmentId, signInNeeded: false }));
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalledWith(runnerId));
});

test("a runner's unasked report of a subscription that stopped serving, or serves again, shows at once, and changes nothing else", async () => {
  const { context, runner, mia, runnerId, confirm } = await subscriberRunner();
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context: mia });
  const { enrollmentId } = (await confirm(challenge)) as { enrollmentId: string };
  const stopped = [{ harness: "codex" as const, identity: identityA, signInNeeded: true }];
  // No subscriptions in it: ignored, as every unasked reply is.
  runner.send({ type: "clis.replied", requestId: "unasked-1", clis: {} });
  runner.send({ type: "clis.replied", requestId: "unasked-2", clis: { codex: { version: "9.9.9", signedIn: false }, subscriptions: stopped } });
  const listed = async () => call(router.runners.subscriptions, undefined, { context: mia });
  await vi.waitFor(async () => expect(await listed()).toEqual([expect.objectContaining({ id: enrollmentId, signInNeeded: true })]));
  // Signed in again: the runner's next unasked report puts the card back to enrolled.
  runner.send({ type: "clis.replied", requestId: "unasked-3", clis: { subscriptions: [{ ...stopped[0]!, signInNeeded: false }] } });
  await vi.waitFor(async () => expect(await listed()).toEqual([expect.objectContaining({ id: enrollmentId, signInNeeded: false })]));
  // The stored inventory is the hello's: an unasked report updates the subscriptions only.
  const [row] = await context.db.select({ clis: runners.clis }).from(runners).where(eq(runners.id, runnerId));
  expect(row?.clis).toEqual({ codex: { version: "0.50.0", signedIn: true } });
});

test("an owner who hands the organization over loses their subscriptions in workspaces they aren't assigned to", async () => {
  const { context, runnerId, mia, confirm } = await subscriberRunner();
  const { challenge } = await call(router.runners.startEnrollment, { runnerId }, { context });
  expect(await confirm(challenge)).toMatchObject({ enrollmentId: expect.any(String) });
  const named = { ...context, headers: new Headers([...context.headers, [ORGANIZATION_HEADER, context.organizationId]]) };
  await call(router.organization.transferOwnership, { userId: mia.ownerId }, { context: named });
  expect(await context.db.select().from(subscriptionEnrollments)).toEqual([]);
});

test("a refused admission answers 503 and attaches nothing", async () => {
  const { context, runnerId, token } = await pairedRunner();
  const asked: { id: string; tokenHash: string }[] = [];
  const hub = new RunnerHub(context.db, (runner) => (asked.push(runner), false));
  onTestFinished(() => hub.close());
  const url = await listen(hub);
  expect(await upgradeStatus(url, { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) })).toBe(503);
  const [row] = await context.db.select({ tokenHash: runners.tokenHash }).from(runners).where(eq(runners.id, runnerId));
  expect(asked).toEqual([{ id: runnerId, tokenHash: row!.tokenHash }]);
  expect(hub.isOnline(runnerId)).toBe(false);
  expect((hub as unknown as { connections: Map<string, unknown> }).connections.size).toBe(0);
});

test("a handed-off runner can connect again at once, and its next connection reads last_seq from the database", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const handled: number[] = [];
  context.hub.onEvent(async (_runnerId, _sessionId, _event, seq) => void handled.push(seq));
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  runner.send(event(1));
  expect(await runner.next()).toEqual({ type: "ack", seq: 1 });
  await context.hub.handOff(runnerId);
  expect(await runner.closed).toBe(4002);
  expect(context.hub.isOnline(runnerId)).toBe(false);
  // Another process held it meanwhile and handled up to seq 5.
  await context.db.update(runners).set({ lastSeq: 5 }).where(eq(runners.id, runnerId));
  const again = fakeRunner(url, token);
  await again.opened;
  again.send(hello);
  again.send(event(5));
  expect(await again.next()).toEqual({ type: "ack", seq: 5 });
  again.send(event(6));
  expect(await again.next()).toEqual({ type: "ack", seq: 6 });
  expect(handled).toEqual([1, 6]);
});

test("an upgrade admitted before a hand-off doesn't attach after it, and its next connection starts from the seq another process left", async () => {
  const { context, runnerId, token } = await pairedRunner();
  let admitted!: () => void;
  const wait = new Promise<void>((resolve) => (admitted = resolve));
  let first = true;
  const hub = new RunnerHub(context.db, async () => {
    if (first) {
      first = false;
      // Admitted, then handed off while its seq is read.
      queueMicrotask(() => void hub.handOff(runnerId).then(admitted));
    }
    return true;
  });
  onTestFinished(() => hub.close());
  const url = await listen(hub);
  const late = fakeRunner(url, token);
  late.opened.catch(() => {});
  await wait;
  expect(await late.closed).not.toBe(1000);
  expect(hub.isOnline(runnerId)).toBe(false);
  // Connected again here, after another process handled up to seq 7.
  await context.db.update(runners).set({ lastSeq: 7 }).where(eq(runners.id, runnerId));
  const handled: number[] = [];
  hub.onEvent(async (_runnerId, _sessionId, _event, seq) => void handled.push(seq));
  const again = fakeRunner(url, token);
  await again.opened;
  again.send(hello);
  again.send(event(7));
  expect(await again.next()).toEqual({ type: "ack", seq: 7 });
  expect(handled).toEqual([]);
});

test("a runner silent from one server ping to the next is disconnected, and one that answers stays", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const runner = fakeRunner(url, token);
    await runner.opened;
    runner.send(hello);
    await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
    const conn = (context.hub as unknown as { connections: Map<string, { ws: WebSocket }> }).connections.get(runnerId)!;
    // Its pongs keep it: each reaches the hub before the next ping.
    for (let i = 0; i < 3; i++) {
      const ponged = new Promise((resolve) => conn.ws.once("pong", resolve));
      await vi.advanceTimersByTimeAsync(30_000);
      await ponged;
    }
    expect(context.hub.isOnline(runnerId)).toBe(true);
    // It stops reading: the next ping goes unanswered, and the one after ends it.
    (runner.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(context.hub.isOnline(runnerId)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(context.hub.isOnline(runnerId)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("a second hello on the same connection ends it, and its catch-up runs once", async () => {
  const { context, token, url } = await pairedRunner();
  let catchUps = 0;
  context.hub.onCaughtUp(async () => void catchUps++);
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send(hello);
  await vi.waitFor(() => expect(catchUps).toBe(1));
  runner.send(hello);
  expect(await runner.closed).toBe(1002);
  expect(catchUps).toBe(1);
});

test("a session that ends on its runner leaves nothing of it held for the connection", async () => {
  const { context, runnerId, token, url } = await pairedRunner();
  const runner = fakeRunner(url, token);
  await runner.opened;
  runner.send({ ...hello, sessions: [{ id: "ses_1", received: 2 }] });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  const conn = () => (context.hub as unknown as { connections: Map<string, { inputs: Map<string, number> }> }).connections.get(runnerId)!;
  expect(conn().inputs.has("ses_1")).toBe(true);
  runner.send(event(1, { type: "session-ended" }));
  await vi.waitFor(() => expect(conn().inputs.has("ses_1")).toBe(false));
});

test("runners.list › only a container runner on SANDBOX_IMAGE_PROTOCOL or later takes a runner tool with its own image", async () => {
  const { context, runnerId } = await pairedRunner();
  const listed = async (protocolVersion: number, sandboxed: boolean) => {
    await context.db.update(runners).set({ protocolVersion, clis: { sandboxed } }).where(eq(runners.id, runnerId));
    return (await call(router.runners.list, undefined, { context }))[0]?.sandboxImages;
  };
  expect(await listed(SANDBOX_IMAGE_PROTOCOL - 1, true)).toBe(false);
  expect(await listed(SANDBOX_IMAGE_PROTOCOL, true)).toBe(true);
  expect(await listed(SANDBOX_IMAGE_PROTOCOL, false)).toBe(false);
});
