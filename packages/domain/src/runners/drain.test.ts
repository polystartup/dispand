import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import { CHECK_REFUSALS, PROTOCOL_VERSION } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { eq } from "drizzle-orm";
import { audit, runners } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { CHECK_NEEDS_UPDATE, CHECK_RUNNER_STOPPING } from "./hub.ts";
import { harnessIn, liveSession, ownerContext, pairRunner, personContext } from "./test-support.ts";
import { upgradeRunner } from "./upgrade.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import type { CliHarness, CloudHarness, HarnessAdapter } from "../engine/harness.ts";
import { RoutingAdapter } from "../engine/routing-adapter.ts";

/** A paired runner connected to the hub on `protocol`: what it sends as is, and what it got. */
async function connected(protocol = PROTOCOL_VERSION) {
  const context = await ownerContext();
  const { runnerId, token } = await pairRunner(context, "Workstation");
  const server = createServer();
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const got: { type: string }[] = [];
  // A process of the runner: its socket, and its hello.
  const open = async (sessions: string[] = []) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`, {
      headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(protocol) },
    });
    onTestFinished(() => ws.terminate());
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as { type: string }));
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    const send = (msg: unknown) => ws.send(JSON.stringify(msg));
    const before = new Date();
    send({ type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: sessions.map((id) => ({ id, received: 1 })), lastSeq: 0 });
    // Its hello written (one listing sessions this server has no step of isn't caught up here, so not online).
    await vi.waitFor(async () => {
      const [row] = await context.db.select({ seen: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId));
      expect(row!.seen!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    });
    if (!sessions.length) await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
    return { ws, send };
  };
  const { ws, send } = await open();
  return { context, hub: context.hub, runnerId, send, got, ws, open };
}

test("a draining runner's last word is written on its row, stopping the wait holds its turns at once, and its next hello clears it", async () => {
  const { hub, runnerId, send, got } = await connected();
  expect(await hub.draining(runnerId)).toBeNull();
  // Not draining: nothing to stop waiting for, and nothing is sent.
  expect(await hub.holdDrain(runnerId)).toBe(false);
  const before = Date.now();
  send({ type: "runner.draining", leftMs: 120_000, sessions: [{ id: "ses_1", state: "calling" }] });
  await vi.waitFor(async () => expect((await hub.draining(runnerId))?.sessions).toEqual([{ id: "ses_1", state: "calling" }]));
  // At most one written a second: one right after is passed over (the runner says it again within 15 s), but its last, with nothing left.
  send({ type: "runner.draining", leftMs: 110_000, sessions: [{ id: "ses_1", state: "turn" }] });
  send({ type: "runner.draining", leftMs: 100_000, sessions: [{ id: "ses_1", state: "holding" }] });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect((await hub.draining(runnerId))?.sessions).toEqual([{ id: "ses_1", state: "calling" }]);
  send({ type: "runner.draining", leftMs: 120_000, sessions: [] });
  await vi.waitFor(async () => expect((await hub.draining(runnerId))?.sessions).toEqual([]));
  const until = (await hub.draining(runnerId))!.until.getTime();
  expect(until).toBeGreaterThanOrEqual(before + 120_000 - 1_000);
  expect(until).toBeLessThanOrEqual(Date.now() + 120_000);
  expect(await hub.holdDrain(runnerId)).toBe(true);
  await vi.waitFor(() => expect(got).toContainEqual({ type: "runner.hold" }));
  // Its deadline is now: a second stop finds nothing to cut short.
  expect((await hub.draining(runnerId))!.until.getTime()).toBeLessThanOrEqual(Date.now());
  expect(await hub.holdDrain(runnerId)).toBe(false);
});

test("the runner's next process clears its drain at its hello", async () => {
  const { hub, runnerId, send, ws, open } = await connected();
  send({ type: "runner.draining", leftMs: 60_000, sessions: [] });
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).not.toBeNull());
  ws.close();
  await vi.waitFor(() => expect(hub.isOnline(runnerId)).toBe(false));
  // Gone, it stays marked: its work waits for its next process.
  expect(await hub.draining(runnerId)).not.toBeNull();
  // The stopping process back on a new socket, still running a session: still draining.
  const back = await open(["ses_1"]);
  expect(await hub.draining(runnerId)).not.toBeNull();
  back.ws.close();
  // A new process runs none yet.
  await open();
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).toBeNull());
});

test("a socket's end never moves its runner's last-seen time back: the runner's next process may have said hello first", async () => {
  const { context, hub, runnerId, ws } = await connected();
  // Written by the next process's hello, as it can be before this socket's end is.
  const later = new Date(Date.now() + 60_000);
  await context.db.update(runners).set({ lastSeenAt: later }).where(eq(runners.id, runnerId));
  ws.close();
  await vi.waitFor(() => expect(hub.isOnline(runnerId)).toBe(false));
  // Its end's write landed.
  await hub.close();
  const [row] = await context.db.select({ seen: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId));
  expect(row!.seen).toEqual(later);
});

test("a runner before protocol 63 is never sent a hold", async () => {
  const { hub, runnerId, send, got } = await connected(62);
  send({ type: "runner.draining", leftMs: 60_000, sessions: [{ id: "ses_1", state: "turn" }] });
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).not.toBeNull());
  expect(await hub.holdDrain(runnerId)).toBe(false);
  expect(got.filter((m) => m.type === "runner.hold")).toEqual([]);
});

test("stopping the wait is traced and counted by outcome", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { hub, runnerId, send } = await connected();
  await hub.holdDrain(runnerId);
  send({ type: "runner.draining", leftMs: 60_000, sessions: [] });
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).not.toBeNull());
  await hub.holdDrain(runnerId);
  const holds = (await t.metrics()).filter((m) => m.name === "dispand.runner.drain_holds").map((m) => m.attributes);
  expect(holds).toEqual(expect.arrayContaining([{ "dispand.result": "not-draining" }, { "dispand.result": "ok" }]));
  expect(
    t
      .spans()
      .filter((s) => s.name === "runner.drain_hold")
      .map((s) => s.attributes["dispand.result"]),
  ).toEqual(["not-draining", "ok"]);
});

test("runners.list says how long a stopping runner still lets its turns end, and runners.work what each of its sessions does", async () => {
  const { context, runnerId, send } = await connected();
  const listed = async () => (await call(router.runners.list, undefined, { context })).find((r) => r.id === runnerId)?.draining;
  const { harnessId } = await harnessIn(context.db, context.workspaceId, context.ownerId);
  const agent = await call(router.agents.create, { name: "A", harnessId, systemPrompt: "" }, { context });
  const session = await liveSession(context.db, context, runnerId, agent.id);
  expect(await listed()).toBeNull();
  send({ type: "runner.draining", leftMs: 120_000, sessions: [{ id: session, state: "calling" }] });
  await vi.waitFor(async () => expect(await listed()).toBeTruthy());
  const { leftMs } = (await listed())!;
  expect(leftMs).toBeLessThanOrEqual(120_000);
  expect(leftMs).toBeGreaterThan(100_000);
  expect((await call(router.runners.work, { runnerId }, { context })).work).toMatchObject([{ drain: "calling" }]);
});

test("runners.stopWaiting is a manager's, says so when the runner isn't stopping, and the Audit says who and on which runner", async () => {
  const { context, runnerId, send, got } = await connected();
  await expect(call(router.runners.stopWaiting, { runnerId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  send({
    type: "runner.draining",
    leftMs: 60_000,
    sessions: [
      { id: "ses_1", state: "turn" },
      { id: "ses_2", state: "calling" },
    ],
  });
  await vi.waitFor(async () => expect(await context.hub.draining(runnerId)).not.toBeNull());
  const pat = await personContext(context, "pat", "member");
  await expect(call(router.runners.stopWaiting, { runnerId }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(got.filter((m) => m.type === "runner.hold")).toEqual([]);
  await call(router.runners.stopWaiting, { runnerId }, { context });
  await vi.waitFor(() => expect(got).toContainEqual({ type: "runner.hold" }));
  // Its deadline is now: nothing more to cut short, and no second row.
  await expect(call(router.runners.stopWaiting, { runnerId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  const rows = await context.db.select().from(audit).where(eq(audit.action, "workspace.runnerWaitStopped"));
  expect(rows).toMatchObject([{ actor: { type: "user", userId: context.ownerId }, details: { runnerId } }]);
  expect(rows[0]!.details).not.toHaveProperty("jobs");
});

test("a runner whose own deadline passed has nothing left to cut short: no hold, no Audit row", async () => {
  const { context, runnerId, send, got } = await connected();
  send({ type: "runner.draining", leftMs: 0, sessions: [{ id: "ses_1", state: "holding" }] });
  await vi.waitFor(async () => expect(await context.hub.draining(runnerId)).not.toBeNull());
  await expect(call(router.runners.stopWaiting, { runnerId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(got.filter((m) => m.type === "runner.hold")).toEqual([]);
  expect(await context.db.select().from(audit).where(eq(audit.action, "workspace.runnerWaitStopped"))).toEqual([]);
});

test("a drain report sent before a person stopped waiting doesn't put the deadline back", async () => {
  const { hub, runnerId, send, got } = await connected();
  send({ type: "runner.draining", leftMs: 60_000, sessions: [{ id: "ses_1", state: "turn" }] });
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).not.toBeNull());
  expect(await hub.holdDrain(runnerId)).toBe(true);
  await vi.waitFor(() => expect(got).toContainEqual({ type: "runner.hold" }));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  // Sent before the hold reached it: still a minute left by its own count, and a session now holding.
  send({ type: "runner.draining", leftMs: 59_000, sessions: [{ id: "ses_1", state: "holding" }] });
  await vi.waitFor(async () => expect((await hub.draining(runnerId))!.sessions).toEqual([{ id: "ses_1", state: "holding" }]));
  expect((await hub.draining(runnerId))!.until.getTime()).toBeLessThanOrEqual(Date.now());
  expect(await hub.holdDrain(runnerId)).toBe(false);
});

test("a check is sent to a runner on 66 or later and answered by it; an older or draining one is refused it, as a start is", async () => {
  const check = (requestId: string) => ({
    ...{ type: "check.run" as const, requestId, repository: "https://github.com/a/b", branch: "main" },
    ...{ command: "npm test", timeoutMs: 60_000 },
  });
  const old = await connected(65);
  expect(await old.hub.runCheck(old.runnerId, check("req_old"))).toMatchObject({ error: CHECK_NEEDS_UPDATE });
  expect(old.got.filter((m) => m.type === "check.run")).toEqual([]);
  // One through the Git gateway goes only to a runner on 68 or later, which clones it with the check's token.
  const before = await connected(67);
  expect(await before.hub.runCheck(before.runnerId, { ...check("req_gw"), gateway: { token: "dc_x", narrow: ["registry.npmjs.org"] } })).toMatchObject({
    error: CHECK_NEEDS_UPDATE,
  });
  expect(before.got.filter((m) => m.type === "check.run")).toEqual([]);

  const { hub, runnerId, send, got } = await connected();
  const asked = hub.runCheck(runnerId, check("req_1"));
  await vi.waitFor(() => expect(got).toContainEqual(check("req_1")));
  send({ type: "check.ran", requestId: "req_1", sha: "a".repeat(40), exitCode: 0, output: "ok", durationMs: 9 });
  expect(await asked).toMatchObject({ sha: "a".repeat(40), exitCode: 0 });
  send({ type: "runner.draining", leftMs: 300_000, sessions: [] });
  await vi.waitFor(async () => expect(await hub.draining(runnerId)).not.toBeNull());
  expect(await hub.runCheck(runnerId, check("req_2"))).toMatchObject({ error: CHECK_RUNNER_STOPPING });
  expect(got.filter((m) => m.type === "check.run")).toHaveLength(1);
  // A runner that isn't connected is never sent it: it ran nowhere, which a hold needn't wait for.
  expect(await hub.runCheck("rn_elsewhere", check("req_3"))).toMatchObject({ error: CHECK_REFUSALS.offline });
});

test("a stopped Job's check is stopped on its runner from protocol 67; an older one runs it to its time limit", async () => {
  const old = await connected(66);
  expect(await old.hub.stopCheck(old.runnerId, "req_old")).toBe(false);
  expect(old.got.filter((m) => m.type === "check.stop")).toEqual([]);
  const { context, hub, runnerId, got } = await connected();
  // As the engine sends it: through the routing adapter, to the CLI adapter, to the hub.
  const adapter = new RoutingAdapter(context.db, new CliHarnessAdapter(context.db, hub, context.secrets), {} as HarnessAdapter<CloudHarness>);
  expect(await adapter.stopCheck(runnerId, "req_1")).toBe(true);
  // With no runner adapter, there is no runner to tell.
  expect(await new RoutingAdapter(context.db, {} as HarnessAdapter<CliHarness>, {} as HarnessAdapter<CloudHarness>).stopCheck(runnerId, "req_x")).toBe(false);
  await vi.waitFor(() => expect(got).toContainEqual({ type: "check.stop", requestId: "req_1" }));
  expect(await hub.stopCheck("rn_elsewhere", "req_2")).toBe(false);
});

test("a check its runner disconnects from while it runs is cut, not refused: it may run on there", async () => {
  const { hub, runnerId, got, ws } = await connected();
  const asked = hub.runCheck(runnerId, {
    ...{ type: "check.run" as const, requestId: "req_cut", repository: "https://github.com/a/b", branch: "main" },
    ...{ command: "npm test", timeoutMs: 60_000 },
  });
  await vi.waitFor(() => expect(got).toContainEqual(expect.objectContaining({ requestId: "req_cut" })));
  ws.terminate();
  expect(await asked).toMatchObject({ error: CHECK_REFUSALS.cut });
});
