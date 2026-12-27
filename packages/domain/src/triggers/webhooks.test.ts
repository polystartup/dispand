import { createHmac } from "node:crypto";
import { call } from "@orpc/server";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, pollItems, runs, triggers } from "../db/schema.ts";
import { NOT_TOOLS } from "../platform/tools.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { asCli, ownerContext, refusing, runnerWithClis } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { DELIVERY_WAIT_MS, MAX_IN_LINE, MAX_WAITING_DELIVERIES, receiveDelivery } from "./webhooks.ts";
import { wouldDrop } from "./procedures.ts";
import type { SignatureHeaders } from "./signatures.ts";

const unsigned: SignatureHeaders = { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null };

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Issues", instructions: "Triage this issue.", config: { kind: "webhook" } },
    { context },
  );
  const { path } = await call(router.triggers.replaceUrl, { id: trigger.id }, { context });
  const secret = path.slice("/hooks/".length);
  const send = (body: string, key: string | null = null, s = secret, signatures: Partial<SignatureHeaders> = {}) =>
    receiveDelivery(context.db, context.secrets, {
      secret: s,
      body,
      raw: Buffer.from(body),
      signatures: { ...unsigned, ...signatures },
      bytes: Buffer.byteLength(body),
      contentType: "application/json",
      key,
    });
  const jobs = () => context.db.select().from(runs).where(eq(runs.triggerId, trigger.id)).orderBy(asc(runs.createdAt));
  return { context, engine, trigger, secret, send, jobs, scheduler: new Scheduler(context.db, engine) };
}

test("webhooks › a delivery is stored at once, and the scheduler starts one Job told what was sent, in a data block", async () => {
  const s = await setup();
  expect(await s.send('{"action":"opened"}', "guid-1")).toMatchObject({ result: "stored" });
  expect(await s.jobs()).toEqual([]);
  await s.scheduler.claim();
  const [job] = await s.jobs();
  expect(job).toMatchObject({
    cause: { kind: "webhook", triggerId: s.trigger.id, itemId: "key:guid-1", depth: 0 },
    trigger: { type: "webhook", outputs: { delivery_id: "key:guid-1", content_type: "application/json", event: "", body: '{"action":"opened"}' } },
  });
  // The trigger lists it: when, its size and its Job, never what it held.
  const view = await call(router.triggers.get, { id: s.trigger.id }, { context: s.context });
  expect(view).toMatchObject({ lastDeliveries: [{ itemId: "key:guid-1", status: "started", bytes: 19, runId: job!.id }] });
  expect(JSON.stringify(view)).not.toContain("opened");
  // Only ids, the size and the result reach the Audit.
  const [row] = await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"));
  expect(row!.details).toEqual({ triggerId: s.trigger.id, agentId: s.trigger.agentId, status: "stored", bytes: 19 });
});

test("webhooks › a repeated delivery, by its id, starts no second Job, even once its first was started; without an id each one does", async () => {
  const s = await setup();
  expect((await s.send("a", "guid-1")).result).toBe("stored");
  expect((await s.send("b", "guid-1")).result).toBe("duplicate");
  await s.scheduler.claim();
  expect((await s.send("a", "guid-1")).result).toBe("duplicate");
  // The same body twice without an id: two events (a deploy hook, a ping).
  expect((await s.send("{}")).result).toBe("stored");
  expect((await s.send("{}")).result).toBe("stored");
  // Two at once (two replicas): one stored.
  const both = await Promise.all([s.send("c", "guid-2"), s.send("c", "guid-2")]);
  expect(both.filter((r) => r.result === "stored")).toHaveLength(1);
  for (let i = 0; i < 4; i++) await s.scheduler.claim();
  expect(await s.jobs()).toHaveLength(4);
});

test("webhooks › an unknown, malformed, replaced or disabled URL is not found, and stores nothing", async () => {
  const s = await setup();
  expect((await s.send("x", null, "A".repeat(43))).result).toBe("not-found");
  expect((await s.send("x", null, "short")).result).toBe("not-found");
  await call(router.triggers.update, { id: s.trigger.id, enabled: false }, { context: s.context });
  expect((await s.send("x")).result).toBe("not-found");
  await call(router.triggers.update, { id: s.trigger.id, enabled: true }, { context: s.context });
  await call(router.triggers.replaceUrl, { id: s.trigger.id }, { context: s.context });
  expect((await s.send("x")).result).toBe("not-found");
  expect(await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, s.trigger.id))).toEqual([]);
  // Only the hash is kept.
  const [row] = await s.context.db.select({ hash: triggers.webhookSecretHash }).from(triggers).where(eq(triggers.id, s.trigger.id));
  expect(row!.hash).toMatch(/^[0-9a-f]{64}$/);
});

test("webhooks › while the install refuses its organization, a delivery is refused before anything is stored or audited", async () => {
  const s = await setup();
  const lift = refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "https://example.com/billing" });
  expect(await s.send("{}", "guid-1")).toEqual({ result: "refused", triggerId: s.trigger.id });
  // A URL that wouldn't take it anyway is still not found.
  await s.context.db.update(triggers).set({ enabled: false }).where(eq(triggers.id, s.trigger.id));
  expect((await s.send("{}", "guid-1")).result).toBe("not-found");
  await s.context.db.update(triggers).set({ enabled: true }).where(eq(triggers.id, s.trigger.id));
  expect(await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, s.trigger.id))).toEqual([]);
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"))).toEqual([]);
  // Once it may be used again, the sender's retry is stored.
  lift();
  expect((await s.send("{}", "guid-1")).result).toBe("stored");
  // With a signature check, an unsigned one is still refused as forged while refused, with no Audit row.
  await call(router.triggers.setSignature, { id: s.trigger.id, preset: "hmac", secret: "shared" }, { context: s.context });
  const audited = (await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"))).length;
  refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "https://example.com/billing" });
  expect((await s.send("{}", "guid-2")).result).toBe("bad-signature");
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"))).toHaveLength(audited);
});

test("webhooks › past the waiting limit a delivery is refused; past the hour's cap they wait their turn", async () => {
  const s = await setup();
  await call(router.triggers.update, { id: s.trigger.id, rateCap: 1 }, { context: s.context });
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) expect((await s.send(`d${i}`)).result).toBe("stored");
  expect((await s.send("one more")).result).toBe("full");
  await s.scheduler.claim();
  expect(await s.jobs()).toHaveLength(1);
  expect((await s.send("now there is room")).result).toBe("stored");
});

test("webhooks › a URL is made by a person only, for a webhook trigger only", async () => {
  const s = await setup();
  // No agent's tool reaches it: a Job never holds a URL.
  expect(NOT_TOOLS).toContain("triggers.replaceUrl");
  const button = await call(
    router.triggers.create,
    { agentId: s.trigger.agentId, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  await expect(call(router.triggers.replaceUrl, { id: button.id }, { context: s.context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("webhooks › deliveries waiting when the trigger is turned off are refused, and start no Job", async () => {
  const s = await setup();
  expect((await s.send("x", "guid-1")).result).toBe("stored");
  await call(router.triggers.update, { id: s.trigger.id, enabled: false }, { context: s.context });
  await s.scheduler.claim();
  expect(await s.jobs()).toEqual([]);
  const [item] = await s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, s.trigger.id));
  expect(item!.status).toBe("refused");
});

test("webhooks › ten different deliveries sent together are all stored, and start ten Jobs", async () => {
  const s = await setup();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => s.send(`{"n":${i}}`, `guid-${i}`)));
  expect(results.map((r) => r.result)).toEqual(Array(10).fill("stored"));
  for (let i = 0; i < 10 && (await s.jobs()).length < 10; i++) await s.scheduler.claim();
  expect(await s.jobs()).toHaveLength(10);
});

test("webhooks › past the line's length, a delivery doesn't wait: it is stored if the trigger is free, else busy", async () => {
  const s = await setup();
  const results = await Promise.all(Array.from({ length: MAX_IN_LINE + 1 }, (_, i) => s.send(`{"n":${i}}`, `guid-${i}`)));
  expect(results.every((r) => r.result === "stored" || r.result === "busy")).toBe(true);
  // The line's own deliveries all wait their turn.
  expect(results.filter((r) => r.result === "stored").length).toBeGreaterThanOrEqual(MAX_IN_LINE);
});

test("webhooks › a delivery waits briefly for another replica's delivery of its trigger, then is stored", async () => {
  const s = await setup();
  // Another replica storing a delivery: it holds the trigger's lock for a moment.
  const other = s.context.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:webhook:${s.trigger.id}`}))`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await s.send("x", "guid-1")).result).toBe("stored");
  await other;
});

test("webhooks › with a signature check, only a signed delivery is stored; Stripe's are keyed by their event id", async () => {
  const s = await setup();
  const set = (input: { id: string; preset: "github" | "stripe" | "hmac"; secret: string } | { id: string; preset: null }) =>
    call(router.triggers.setSignature, input, { context: s.context });
  // GitHub's documented example.
  await set({ id: s.trigger.id, preset: "github", secret: "It's a Secret to Everybody" });
  const github = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
  expect((await s.send("Hello, World!")).result).toBe("bad-signature");
  expect((await s.send("Hello, World?", null, s.secret, { github })).result).toBe("bad-signature");
  expect((await s.send("Hello, World!", "guid-1", s.secret, { github })).result).toBe("stored");
  const refused = await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"));
  expect(refused.filter((r) => r.result === "refused").map((r) => (r.details as { status: string }).status)).toEqual(["bad-signature", "bad-signature"]);
  // The view tells the preset, never the secret.
  const view = await call(router.triggers.get, { id: s.trigger.id }, { context: s.context });
  expect(view).toMatchObject({ webhookSignature: "github" });
  expect(JSON.stringify(view)).not.toContain("Everybody");
  // Stripe: keyed by the event's id, whatever the headers say.
  await set({ id: s.trigger.id, preset: "stripe", secret: "whsec_test_secret" });
  const body = '{"id":"evt_test_1","type":"invoice.paid"}';
  const stripe = "t=1798765432,v1=bc8c9e3ca61ef56f35dca679f1e7ad22a1023acba52b263701d3d93c36928b15";
  const at = new Date(1798765432 * 1000);
  const sendStripe = (key: string) =>
    receiveDelivery(
      s.context.db,
      s.context.secrets,
      {
        secret: s.secret,
        body,
        raw: Buffer.from(body),
        signatures: { ...unsigned, stripe },
        bytes: body.length,
        contentType: "application/json",
        key,
      },
      at,
    );
  expect((await sendStripe("a")).result).toBe("stored");
  expect((await sendStripe("b")).result).toBe("duplicate");
  const keys = await s.context.db.select({ itemId: pollItems.itemId }).from(pollItems).where(eq(pollItems.triggerId, s.trigger.id));
  expect(keys.map((k) => k.itemId).sort()).toEqual(["key:evt_test_1", "key:guid-1"]);
  // Removed: the URL alone is the key again.
  await set({ id: s.trigger.id, preset: null });
  expect((await s.send("{}")).result).toBe("stored");
  // A person's only: no agent's tool reaches it.
  expect(NOT_TOOLS).toContain("triggers.setSignature");
});

/** `setup` with the Standard Webhooks check; `standard` sends a delivery signed now, under this `webhook-id`. */
async function fromStandard(events?: string[]) {
  const s = await setup();
  const key = Buffer.alloc(32, "k");
  await call(router.triggers.setSignature, { id: s.trigger.id, preset: "standard", secret: `whsec_${key.toString("base64")}` }, { context: s.context });
  if (events) await call(router.triggers.update, { id: s.trigger.id, config: { kind: "webhook", events } }, { context: s.context });
  const standard = async (id: string, body: string, { signed = body, idempotencyKey = null as string | null } = {}) => {
    const standardTimestamp = String(Math.floor(Date.now() / 1000));
    const v1 = createHmac("sha256", key).update(`${id}.${standardTimestamp}.${signed}`).digest("base64");
    return (await s.send(body, idempotencyKey, s.secret, { standard: `v1,${v1}`, standardId: id, standardTimestamp })).result;
  };
  return { ...s, standard };
}

test("webhooks › a Standard Webhooks delivery sent again with its webhook-id starts no second Job, whatever its Idempotency-Key", async () => {
  const s = await fromStandard();
  expect(await s.standard("msg_1", "{}", { idempotencyKey: "a" })).toBe("stored");
  expect(await s.standard("msg_1", "{}", { idempotencyKey: "b" })).toBe("duplicate");
  expect(await s.standard("msg_2", "{}", { idempotencyKey: "a" })).toBe("stored");
  // A forged one takes no key: the real one after it is stored.
  expect(await s.standard("msg_3", '{"a":1}', { signed: '{"a":2}' })).toBe("bad-signature");
  expect(await s.standard("msg_3", '{"a":1}')).toBe("stored");
  const keys = await s.context.db.select({ itemId: pollItems.itemId }).from(pollItems).where(eq(pollItems.triggerId, s.trigger.id));
  expect(keys.map((k) => k.itemId).sort()).toEqual(["key:msg_1", "key:msg_2", "key:msg_3"]);
});

test("webhooks › a secret that isn't a Standard Webhooks one is refused with a message to translate, and changes nothing", async () => {
  const s = await setup();
  const set = (preset: "standard" | "hmac", secret: string) => call(router.triggers.setSignature, { id: s.trigger.id, preset, secret }, { context: s.context });
  await expect(set("standard", "whsec_short")).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "That doesn't look like a Standard Webhooks secret. Copy it again from the sender, starting with whsec_.",
    data: { key: "triggers.notStandardSecret" },
  });
  const preset = async () => (await call(router.triggers.get, { id: s.trigger.id }, { context: s.context })).webhookSignature;
  expect(await preset()).toBeNull();
  await set("standard", ` ${Buffer.alloc(24).toString("base64")} `);
  expect(await preset()).toBe("standard");
  // The others take any secret.
  await set("hmac", "whsec_short");
  expect(await preset()).toBe("hmac");
});

/** `setup` with GitHub's signature check and, when given, a list; `event` sends a signed delivery GitHub names so. */
async function fromGitHub(events?: string[]) {
  const s = await setup();
  await call(router.triggers.setSignature, { id: s.trigger.id, preset: "github", secret: "shared" }, { context: s.context });
  const only = (names?: string[]) =>
    call(router.triggers.update, { id: s.trigger.id, config: { kind: "webhook", ...(names ? { events: names } : {}) } }, { context: s.context });
  if (events) await only(events);
  const event = async (name: string | null, key: string | null = null, body = "{}") => {
    const github = `sha256=${createHmac("sha256", "shared").update(body).digest("hex")}`;
    return (await s.send(body, key, s.secret, { github, githubEvent: name })).result;
  };
  const items = () => s.context.db.select().from(pollItems).where(eq(pollItems.triggerId, s.trigger.id));
  const filtered = async () => (await call(router.triggers.get, { id: s.trigger.id }, { context: s.context })).webhookFiltered!;
  return { ...s, only, event, items, filtered };
}

test("webhook events › without a list, every event starts a Job, told its name in a data block", async () => {
  const s = await fromGitHub();
  expect(await s.event("ping")).toBe("stored");
  expect(await s.event("push")).toBe("stored");
  // An empty list is no list.
  await s.only([]);
  expect(await s.event(null)).toBe("stored");
  for (let i = 0; i < 3; i++) await s.scheduler.claim();
  const told = (await s.jobs()).map((j) => (j.trigger as unknown as { outputs: { event: string } }).outputs.event);
  expect(told.sort()).toEqual(["", "ping", "push"]);
  expect(await s.filtered()).toEqual([]);
});

test("webhook events › an event not on the list, or with no name, is filtered: nothing stored, counted by name", async () => {
  const s = await fromGitHub(["issues"]);
  expect(await s.event("ping", "guid-1")).toBe("filtered");
  expect(await s.event("ping", "guid-1")).toBe("filtered");
  expect(await s.event("Issues")).toBe("filtered");
  expect(await s.event(null)).toBe("filtered");
  expect(await s.event("two words")).toBe("filtered");
  expect(await s.items()).toEqual([]);
  expect(await s.event("issues", "guid-2")).toBe("stored");
  const counts = await s.filtered();
  expect(Object.fromEntries(counts.map((f) => [f.name ?? "none", f.count]))).toEqual({ ping: 2, Issues: 1, none: 2 });
  // Newest first, each with when it last came.
  expect(counts.map((f) => f.at.getTime())).toEqual(counts.map((f) => f.at.getTime()).sort((a, b) => b - a));
  // A forged one is refused, never filtered.
  expect((await s.send("{}", null, s.secret, { githubEvent: "ping" })).result).toBe("bad-signature");
});

test("webhook events › a Stripe event's type is read from its signed body", async () => {
  const s = await setup();
  await call(router.triggers.setSignature, { id: s.trigger.id, preset: "stripe", secret: "whsec_test" }, { context: s.context });
  await call(router.triggers.update, { id: s.trigger.id, config: { kind: "webhook", events: ["invoice.payment_failed"] } }, { context: s.context });
  const t = Math.floor(Date.now() / 1000);
  const send = async (body: string, signed = body) => {
    const v1 = createHmac("sha256", "whsec_test").update(`${t}.${signed}`).digest("hex");
    return (await s.send(body, null, s.secret, { stripe: `t=${t},v1=${v1}`, githubEvent: "invoice.payment_failed" })).result;
  };
  expect(await send('{"id":"evt_1","type":"invoice.payment_failed"}')).toBe("stored");
  expect(await send('{"id":"evt_2","type":"charge.refunded"}')).toBe("filtered");
  // Another service's header names nothing.
  expect(await send('{"id":"evt_3"}')).toBe("filtered");
  expect(await send('{"id":"evt_4","type":"invoice.payment_failed"}', '{"id":"evt_4","type":"charge.refunded"}')).toBe("bad-signature");
});

test("webhook events › a Standard Webhooks event's type is read from its signed body", async () => {
  const s = await fromStandard(["order.created"]);
  expect(await s.standard("msg_1", '{"type":"order.created","data":{}}')).toBe("stored");
  expect(await s.standard("msg_2", '{"type":"order.deleted","data":{}}')).toBe("filtered");
  expect(await s.standard("msg_3", '{"data":{"type":"order.created"}}')).toBe("filtered");
  expect(await s.standard("msg_4", '{"type":"order.created"}', { signed: '{"type":"order.deleted"}' })).toBe("bad-signature");
  const view = await call(router.triggers.get, { id: s.trigger.id }, { context: s.context });
  expect(view.webhookFiltered!.map((f) => f.name).sort()).toEqual([null, "order.deleted"]);
});

test("webhook events › a filtered delivery takes no repeat key: sent again once its event is listed, it is stored", async () => {
  const s = await fromGitHub(["issues"]);
  expect(await s.event("pull_request", "guid-1")).toBe("filtered");
  await s.only(["issues", "pull_request"]);
  expect(await s.event("pull_request", "guid-1")).toBe("stored");
});

test("webhook events › with a list and no check that gives a name, every delivery is filtered", async () => {
  const s = await fromGitHub(["issues"]);
  await call(router.triggers.setSignature, { id: s.trigger.id, preset: null }, { context: s.context });
  expect(await s.event("issues")).toBe("filtered");
  expect((await s.filtered()).map((f) => f.name)).toEqual([null]);
});

test("webhook events › with 100 deliveries waiting, a filtered one is still accepted", async () => {
  const s = await fromGitHub(["issues"]);
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) expect(await s.event("issues", `guid-${i}`)).toBe("stored");
  expect(await s.event("issues", "guid-more")).toBe("full");
  expect(await s.event("push")).toBe("filtered");
});

test("webhook events › a burst of filtered deliveries never holds up a wanted one, and each is counted", async () => {
  const s = await fromGitHub(["issues"]);
  const burst = Array.from({ length: 100 }, (_, i) => s.event(i % 2 ? "push" : "ping"));
  expect(await s.event("issues", "guid-1")).toBe("stored");
  expect(new Set(await Promise.all(burst))).toEqual(new Set(["filtered"]));
  expect((await s.filtered()).map((f) => [f.name, f.count]).sort()).toEqual([
    ["ping", 50],
    ["push", 50],
  ]);
});

// On PostgreSQL behind a pool only: on PGlite's one connection, whoever holds the row holds every query.
test.skipIf(!onPostgres)(
  "webhook events › past the wait, filtered deliveries are accepted uncounted while the trigger's counts are held, and hold up no other trigger",
  async () => {
    const s = await fromGitHub(["issues"]);
    const other = await call(
      router.triggers.create,
      { agentId: s.trigger.agentId, name: "Other", instructions: "Read this.", config: { kind: "webhook" } },
      { context: s.context },
    );
    const { path } = await call(router.triggers.replaceUrl, { id: other.id }, { context: s.context });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let free = false;
    const holder = s.context.db.transaction(async (tx) => {
      await tx.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, s.trigger.id)).for("no key update");
      await released;
    });
    // More than the pool has connections. Were they to wait for the row, this lets go of it, for the test to end.
    const letGo = setTimeout(() => ((free = true), release()), DELIVERY_WAIT_MS + 5000);
    const burst = Promise.all(Array.from({ length: 40 }, () => s.event("push")));
    await new Promise((resolve) => setTimeout(resolve, DELIVERY_WAIT_MS + 500));
    expect((await s.send("{}", null, path.slice("/hooks/".length))).result).toBe("stored");
    expect(new Set(await burst)).toEqual(new Set(["filtered"]));
    expect(free).toBe(false);
    clearTimeout(letGo);
    release();
    await holder;
    expect(await s.filtered()).toEqual([]);
    const rows = await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"));
    expect(rows.filter((r) => (r.details as { status: string }).status === "filtered")).toHaveLength(40);
    // The row free again, they are counted again.
    expect(await s.event("push")).toBe("filtered");
    expect((await s.filtered()).map((f) => [f.name, f.count])).toEqual([["push", 1]]);
  },
);

test("webhook events › the counts keep the 50 latest names, and start again when the list changes, not with another change", async () => {
  const s = await fromGitHub(["issues"]);
  for (let i = 0; i < 51; i++) expect(await s.event(`event_${i}`)).toBe("filtered");
  const names = (await s.filtered()).map((f) => f.name);
  expect(names).toHaveLength(50);
  expect(names[0]).toBe("event_50");
  expect(names).not.toContain("event_0");
  // Renamed, or saved with the same events in another order or twice: the list is the same.
  await call(router.triggers.update, { id: s.trigger.id, name: "GitHub" }, { context: s.context });
  await s.only(["issues", "issues"]);
  expect(await s.filtered()).toHaveLength(50);
  await s.only(["issues", "push"]);
  expect(await s.filtered()).toEqual([]);
});

test("webhook events › with the hour's cap used up, a new list refuses the 100 waiting deliveries it leaves out at once, and a wanted one is accepted", async () => {
  const s = await fromGitHub();
  await call(router.triggers.update, { id: s.trigger.id, rateCap: 1 }, { context: s.context });
  expect(await s.event("issues", "guid-first")).toBe("stored");
  await s.scheduler.claim();
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) expect(await s.event("push", `guid-${i}`)).toBe("stored");
  expect(await s.event("issues", "guid-full")).toBe("full");
  await s.only(["issues"]);
  expect((await s.items()).filter((i) => i.status === "deferred")).toEqual([]);
  expect(await s.event("issues", "guid-wanted")).toBe("stored");
  // The Audit says how many, as when the scheduler refuses them.
  const skipped = await s.context.db.select().from(audit).where(eq(audit.action, "job.skipped"));
  expect(skipped.map((r) => [r.result, r.details])).toEqual([
    ["refused", expect.objectContaining({ triggerId: s.trigger.id, firing: "webhook", reason: "refused", items: MAX_WAITING_DELIVERIES })],
  ]);
});

test("webhook events › unwanted deliveries waiting ahead of a wanted one don't delay its Job once the list is set", async () => {
  const s = await fromGitHub();
  // Room for one Job at a time: the scheduler looks at one waiting delivery each tick.
  await call(router.triggers.update, { id: s.trigger.id, concurrency: "one-at-a-time" }, { context: s.context });
  for (let i = 0; i < 20; i++) expect(await s.event("push", `guid-${i}`)).toBe("stored");
  expect(await s.event("issues", "guid-wanted")).toBe("stored");
  await s.only(["issues"]);
  await s.scheduler.claim();
  expect((await s.jobs()).map((j) => (j.cause as { itemId: string }).itemId)).toEqual(["key:guid-wanted"]);
});

test("webhook events › on hold, a new list drops only the waiting deliveries it leaves out, as announced, recorded as dropped", async () => {
  const s = await fromGitHub();
  expect(await s.event("push", "guid-1")).toBe("stored");
  expect(await s.event("issues", "guid-2")).toBe("stored");
  await call(router.triggers.hold, { id: s.trigger.id }, { context: s.context });
  const config = { kind: "webhook" as const, events: ["issues"] };
  expect(await wouldDrop({ db: s.context.db, ownerId: s.context.ownerId }, s.context.workspaceId, s.trigger.id, { config })).toBe(1);
  // The same events in another order, or a list that takes them all: nothing goes.
  expect(
    await wouldDrop({ db: s.context.db, ownerId: s.context.ownerId }, s.context.workspaceId, s.trigger.id, {
      config: { ...config, events: ["push", "issues"] },
    }),
  ).toBe(0);
  await s.only(["issues"]);
  expect((await s.items()).map((i) => [i.itemId, i.status]).sort()).toEqual([
    ["key:guid-1", "refused"],
    ["key:guid-2", "deferred"],
  ]);
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(inArray(audit.action, ["trigger.dropped", "job.skipped"]));
  expect(rows.map((r) => [r.action, r.details])).toEqual([["trigger.dropped", expect.objectContaining({ items: 1 })]]);
});

test("webhook events › the scheduler refuses a waiting delivery the list leaves out", async () => {
  const s = await fromGitHub();
  expect(await s.event("push", "guid-1")).toBe("stored");
  // Written past the procedure, which would refuse it itself.
  await s.context.db
    .update(triggers)
    .set({ config: { kind: "webhook", events: ["issues"] } })
    .where(eq(triggers.id, s.trigger.id));
  await s.scheduler.claim();
  expect(await s.jobs()).toEqual([]);
  expect((await s.items()).map((i) => i.status)).toEqual(["refused"]);
});

test("webhook events › a delivery already waiting starts no Job once the list leaves its event out", async () => {
  const s = await fromGitHub();
  expect(await s.event("push", "guid-1")).toBe("stored");
  expect(await s.event("issues", "guid-2")).toBe("stored");
  await s.only(["issues"]);
  await s.scheduler.claim();
  expect((await s.jobs()).map((j) => (j.cause as { itemId: string }).itemId)).toEqual(["key:guid-2"]);
  expect((await s.items()).map((i) => [i.itemId, i.status]).sort()).toEqual([
    ["key:guid-1", "refused"],
    ["key:guid-2", "started"],
  ]);
});

test("webhook events › while the install refuses its organization, a filtered delivery is refused, uncounted and unaudited", async () => {
  const s = await fromGitHub(["issues"]);
  refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "https://example.com/billing" });
  expect(await s.event("ping")).toBe("refused");
  const [row] = await s.context.db.select().from(triggers).where(eq(triggers.id, s.trigger.id));
  expect(row!.webhookFiltered).toEqual({});
  expect(await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"))).toEqual([]);
});

test("webhook events › a filtered delivery is in the Audit and telemetry, never its event's name", async () => {
  const s = await fromGitHub(["issues"]);
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  expect(await s.event("canary_event", "guid-1", '{"a":1}')).toBe("filtered");
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "webhook.received"));
  expect(rows.map((r) => r.details)).toEqual([{ triggerId: s.trigger.id, agentId: s.trigger.agentId, status: "filtered", bytes: 7 }]);
  expect(JSON.stringify(await s.context.db.select().from(audit))).not.toContain("canary_event");
  expect(telemetry.spans().find((sp) => sp.name === "webhook.receive")!.attributes).toMatchObject({ "dispand.result": "filtered" });
  expect(await telemetry.metrics()).toContainEqual({ name: "dispand.webhook.deliveries", attributes: { "dispand.result": "filtered" } });
  expect(await telemetry.all()).not.toContain("canary_event");
});
