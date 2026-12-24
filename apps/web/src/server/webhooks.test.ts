import { createHmac } from "node:crypto";
import { router } from "@dispand/domain";
import { ownerContext, runnerWithClis } from "@dispand/domain/test-support";
import { call } from "@orpc/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { admitAddress, BODY_DEADLINE_MS, handleWebhook, MAX_REQUESTS_PER_ADDRESS } from "./webhooks.ts";

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("http://localhost/hooks/x", { method: "POST", body, headers, duplex: "half" } as RequestInit);

test("an unknown URL, a body past 256 KiB and one that isn't text are refused, without a word that tells them apart", async () => {
  const { db, secrets } = await ownerContext();
  const unknown = await handleWebhook(post("{}"), db, secrets, "A".repeat(43));
  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toBe("");
  expect((await handleWebhook(post("x".repeat(256 * 1024 + 1)), db, secrets, "A".repeat(43))).status).toBe(413);
  expect((await handleWebhook(post(new Uint8Array([0xff, 0xfe, 0x41])), db, secrets, "A".repeat(43))).status).toBe(415);
  expect((await handleWebhook(post("a\u0000b"), db, secrets, "A".repeat(43))).status).toBe(415);
  // Valid UTF-8 that holds U+FFFD itself, or starts with a BOM, is text: only the unknown URL refuses it.
  expect((await handleWebhook(post("\uFFFD"), db, secrets, "A".repeat(43))).status).toBe(404);
  expect((await handleWebhook(post(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])), db, secrets, "A".repeat(43))).status).toBe(404);
});

test("one address gets 120 requests a minute, any URL; an IPv6 /64 is one address", () => {
  const now = 1_000_000;
  for (let i = 0; i < MAX_REQUESTS_PER_ADDRESS; i++) expect(admitAddress(`2001:db8::${i}`, now)).toBe(true);
  expect(admitAddress("2001:db8::ffff", now)).toBe(false);
  expect(admitAddress("192.0.2.1", now)).toBe(true);
  expect(admitAddress("2001:db8::1", now + 60_000)).toBe(true);
});

test("past its minute's requests, an address gets 429 before its body is read", async () => {
  const { db, secrets } = await ownerContext();
  for (let i = 0; i < MAX_REQUESTS_PER_ADDRESS; i++) admitAddress("198.51.100.7");
  const limited = await handleWebhook(post("{}", { "x-real-ip": "198.51.100.7" }), db, secrets, "A".repeat(43));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("60");
});

test("a body not all there 10 s after the request is refused with 408, before its URL is checked", async () => {
  const { db, secrets } = await ownerContext();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  // One byte, then nothing: the sender holds the connection open.
  const stalled = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new Uint8Array([0x7b])) });
  let settled: Response | undefined;
  void handleWebhook(post(stalled), db, secrets, "A".repeat(43)).then((response) => (settled = response));
  await vi.advanceTimersByTimeAsync(BODY_DEADLINE_MS - 1);
  expect(settled).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled?.status).toBe(408);
});

/** A webhook trigger with this event list, and its URL's secret. */
async function webhookFor(events: string[]) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const config = { kind: "webhook" as const, events };
  const { id } = await call(router.triggers.create, { agentId: agent.id, name: "Events", instructions: "Triage.", config }, { context });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context });
  return { context, id, secret: path.slice("/hooks/".length) };
}

test("a GitHub delivery's event is read from X-GitHub-Event: one the trigger's list leaves out gets 202 too, and stores nothing", async () => {
  const { context, id, secret } = await webhookFor(["issues"]);
  await call(router.triggers.setSignature, { id, preset: "github", secret: "shared" }, { context });
  const signature = `sha256=${createHmac("sha256", "shared").update("{}").digest("hex")}`;
  const send = async (event: string) => {
    const request = post("{}", { "x-hub-signature-256": signature, "x-github-event": event });
    return (await handleWebhook(request, context.db, context.secrets, secret)).status;
  };
  expect(await send("ping")).toBe(202);
  expect(await send("issues")).toBe(202);
  const view = await call(router.triggers.get, { id }, { context });
  expect(view.lastDeliveries).toHaveLength(1);
  expect(view.webhookFiltered).toMatchObject([{ name: "ping", count: 1 }]);
});

/** A trigger that checks Standard Webhooks signatures; `send` delivers under these header names an event signed as this id, now. */
async function standardWebhook() {
  const { context, id, secret } = await webhookFor(["order.created"]);
  const key = Buffer.alloc(24, "k");
  await call(router.triggers.setSignature, { id, preset: "standard", secret: `whsec_${key.toString("base64")}` }, { context });
  const body = '{"type":"order.created"}';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v1,${createHmac("sha256", key).update(`msg_1.${timestamp}.${body}`).digest("base64")}`;
  const send = async (names: { id: string; timestamp: string; signature: string }, over: Record<string, string> = {}) => {
    const headers = { [names.id]: "msg_1", [names.timestamp]: timestamp, [names.signature]: signature, ...over };
    return (await handleWebhook(post(body, headers), context.db, context.secrets, secret)).status;
  };
  const deliveries = async () => (await call(router.triggers.get, { id }, { context })).lastDeliveries;
  return { send, deliveries };
}
const namedBy = (prefix: string) => ({ id: `${prefix}-id`, timestamp: `${prefix}-timestamp`, signature: `${prefix}-signature` });

test.each(["webhook", "svix"])(
  "a Standard Webhooks delivery is checked with its %s-id, -timestamp and -signature headers, its id marking repeats",
  async (prefix) => {
    const { send, deliveries } = await standardWebhook();
    expect(await send(namedBy(prefix))).toBe(202);
    // Sent again: accepted, stored once.
    expect(await send(namedBy(prefix), { "idempotency-key": "other" })).toBe(202);
    expect(await send(namedBy(prefix), { [`${prefix}-id`]: "msg_2" })).toBe(404);
    expect(await deliveries()).toMatchObject([{ itemId: "key:msg_1" }]);
  },
);

test("a delivery that mixes webhook-* and svix-* headers is refused: one webhook-* header, and no svix-* one counts", async () => {
  const { send, deliveries } = await standardWebhook();
  const svix = namedBy("svix");
  expect(await send({ ...svix, id: "webhook-id" })).toBe(404);
  expect(await send({ ...svix, timestamp: "webhook-timestamp" })).toBe(404);
  expect(await send({ ...namedBy("webhook"), signature: "svix-signature" })).toBe(404);
  // A whole valid svix-* set beside one webhook-* header.
  for (const name of Object.values(namedBy("webhook"))) expect(await send(svix, { [name]: "other" }), name).toBe(404);
  expect(await deliveries()).toEqual([]);
});
