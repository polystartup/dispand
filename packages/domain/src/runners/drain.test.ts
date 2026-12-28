import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PROTOCOL_VERSION } from "@dispand/runner-protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { captureTelemetry } from "../telemetry/testing.ts";
import { ownerContext, pairRunner } from "./test-support.ts";
import { upgradeRunner } from "./upgrade.ts";

/** A paired runner connected to the hub on `protocol`: what it sends as is, and what it got. */
async function connected(protocol = PROTOCOL_VERSION) {
  const context = await ownerContext();
  const { runnerId, token } = await pairRunner(context, "Workstation");
  const server = createServer();
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => context.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`, {
    headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(protocol) },
  });
  onTestFinished(() => (ws.terminate(), void server.close()));
  const got: { type: string }[] = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as { type: string }));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const send = (msg: unknown) => ws.send(JSON.stringify(msg));
  send({ type: "hello", runnerVersion: "0.1.0", clis: {}, tools: [], sessions: [], lastSeq: 0 });
  await vi.waitFor(() => expect(context.hub.isOnline(runnerId)).toBe(true));
  return { hub: context.hub, runnerId, send, got };
}

test("a draining runner's last word on what it waits for is kept, and stopping the wait holds its turns", async () => {
  const { hub, runnerId, send, got } = await connected();
  expect(hub.draining(runnerId)).toBeNull();
  // Not draining: nothing to stop waiting for, and nothing is sent.
  expect(await hub.holdDrain(runnerId)).toBe(false);
  send({ type: "runner.draining", leftMs: 300_000, sessions: [{ id: "ses_1", state: "turn" }] });
  send({ type: "runner.draining", leftMs: 120_000, sessions: [{ id: "ses_1", state: "calling" }] });
  await vi.waitFor(() => expect(hub.draining(runnerId)).toEqual({ leftMs: 120_000, sessions: [{ id: "ses_1", state: "calling" }], at: expect.any(Date) }));
  expect(await hub.holdDrain(runnerId)).toBe(true);
  await vi.waitFor(() => expect(got).toContainEqual({ type: "runner.hold" }));
});

test("a runner before protocol 63 is never sent a hold", async () => {
  const { hub, runnerId, send, got } = await connected(62);
  send({ type: "runner.draining", leftMs: 0, sessions: [{ id: "ses_1", state: "holding" }] });
  await vi.waitFor(() => expect(hub.draining(runnerId)).not.toBeNull());
  expect(await hub.holdDrain(runnerId)).toBe(false);
  expect(got.filter((m) => m.type === "runner.hold")).toEqual([]);
});

test("stopping the wait is traced and counted by outcome", async () => {
  const t = await captureTelemetry();
  onTestFinished(() => t.stop());
  const { hub, runnerId, send } = await connected();
  await hub.holdDrain(runnerId);
  send({ type: "runner.draining", leftMs: 0, sessions: [] });
  await vi.waitFor(() => expect(hub.draining(runnerId)).not.toBeNull());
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
