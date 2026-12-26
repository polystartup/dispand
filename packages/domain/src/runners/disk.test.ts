import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { call } from "@orpc/server";
import { PROTOCOL_VERSION } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { router } from "../rpc/router.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ownerContext, pairRunner } from "./test-support.ts";
import { upgradeRunner } from "./upgrade.ts";

const disk = { type: "runner.disk", freeBytes: 12e9, totalBytes: 40e9, runsBytes: null, keepRunsDays: null };

/** A paired runner connected to the hub, what it sends as is, and the disk the runners list gives for it. */
async function connected() {
  const context = await ownerContext();
  const { token } = await pairRunner(context, "Workstation");
  const server = createServer();
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`, {
    headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) },
  });
  onTestFinished(() => (ws.terminate(), void server.close()));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const send = (msg: unknown) => ws.send(JSON.stringify(msg));
  send({ type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: [], lastSeq: 0 });
  return { send, listed: async () => (await call(router.runners.list, undefined, { context }))[0]?.disk };
}

test("a runner's disk is null until it reports one, then its latest report with when it came; a bad one changes nothing", async () => {
  const { send, listed } = await connected();
  expect(await listed()).toBeNull();
  const before = Date.now();
  send(disk);
  await vi.waitFor(async () =>
    expect(await listed()).toEqual({ freeBytes: 12e9, totalBytes: 40e9, runsBytes: null, keepRunsDays: null, reportedAt: expect.any(String) }),
  );
  const reportedAt = Date.parse((await listed())!.reportedAt);
  expect(reportedAt).toBeGreaterThanOrEqual(before);
  expect(reportedAt).toBeLessThanOrEqual(Date.now());
  send({ ...disk, freeBytes: 41e9 });
  send({ ...disk, freeBytes: 2e9, runsBytes: 3.1e9, keepRunsDays: 90, path: "/srv/work" });
  await vi.waitFor(async () =>
    expect(await listed()).toEqual({ freeBytes: 2e9, totalBytes: 40e9, runsBytes: 3.1e9, keepRunsDays: 90, reportedAt: expect.any(String) }),
  );
});

test("a disk report is a span and a count of its kind, like every other message of a runner", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { send, listed } = await connected();
  send(disk);
  await vi.waitFor(async () => expect(await listed()).toBeTruthy());
  const of = { "dispand.message.type": "runner.disk" };
  await vi.waitFor(() => expect(t.spans().map((s) => s.attributes)).toContainEqual({ "dispand.runner.id": expect.any(String), ...of }));
  expect(await t.metrics()).toContainEqual({ name: "dispand.runner.messages", attributes: of });
});
