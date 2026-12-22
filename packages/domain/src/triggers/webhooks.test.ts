import { call } from "@orpc/server";
import { asc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, pollItems, runs, triggers } from "../db/schema.ts";
import { NOT_TOOLS } from "../platform/tools.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, refusing, runnerWithClis } from "../runners/test-support.ts";
import { MAX_IN_LINE, MAX_WAITING_DELIVERIES, receiveDelivery } from "./webhooks.ts";
import type { SignatureHeaders } from "./signatures.ts";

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
      signatures: { github: null, stripe: null, hmac: null, ...signatures },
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
    trigger: { type: "webhook", outputs: { delivery_id: "key:guid-1", content_type: "application/json", body: '{"action":"opened"}' } },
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
        signatures: { github: null, stripe, hmac: null },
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
