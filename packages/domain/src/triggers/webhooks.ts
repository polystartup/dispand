import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { asc, eq, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { eachScope, inScope, SYSTEM } from "../db/scope.ts";
import { agents, heldDeliveries, pollItems, triggers, type WebhookSignature, workspaces } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { errorCode, errorKind } from "../log.ts";
import { SecretError, type SecretBox } from "../secrets.ts";
import { leavesOut, MAX_EVENTS } from "./model.ts";
import { eventName, repeatKey, type SignatureHeaders, signingSecretAad, verifySignature } from "./signatures.ts";
import { emitLog, inSpan, meter, tracer } from "../telemetry/index.ts";
import { heldRefusal, notHeld, organizationRefusal } from "../workspace/gate.ts";
import { recordedPrivate, stands } from "./access.ts";

// Webhook triggers: another service calls `/hooks/<secret>`, and the trigger's agent gets a Job told
// what was sent. A delivery is stored as one of the trigger's items (`poll_items`), and the scheduler
// starts its Job as it starts a poll's deferred items: under the trigger's rate cap, one at a time and
// budgets, claimed `FOR UPDATE SKIP LOCKED`, so a request never creates a Job and two replicas never
// start one twice. The URL's secret is kept only as its SHA-256.

/** A delivery's body, at most: a polled item's limit. Past it, refused unread. */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
/** Deliveries of one trigger waiting for their Job, at most: past it, refused, so a flood can't fill the database. */
export const MAX_WAITING_DELIVERIES = 100;
/** Items a poll on hold keeps waiting: once it has as many it stops reading, so a long hold can't fill the database. A page already read is kept whole. */
export const MAX_HELD_POLL_ITEMS = 1_000;

/**
 * How long a delivery may wait for the trigger's other deliveries, here and on other replicas, before `busy`: well
 * under the 10 seconds GitHub gives an answer, and GitHub never retries. Several events of one action arrive together.
 */
export const DELIVERY_WAIT_MS = 3000;
/** Deliveries of one trigger waiting their turn in this process, at most: past it, `busy` at once. */
export const MAX_IN_LINE = 50;

const counts = meter("triggers");

// Each trigger's deliveries in this process, in line: one at a time in the database, so the others wait here without a
// connection, and one URL never holds more than one of the pool's connections waiting for its lock.
const lines = new Map<string, { tail: Promise<void>; n: number }>();

/** Runs `work` once the trigger's earlier deliveries here are done, or the wait is up, with the deadline for its lock (0: none). */
async function inLine<T>(name: string, deadline: number, work: (deadline: number) => Promise<T>, max = MAX_IN_LINE): Promise<T> {
  const line = lines.get(name) ?? { tail: Promise.resolve(), n: 0 };
  if (line.n >= max) return work(0);
  lines.set(name, line);
  line.n++;
  const before = line.tail;
  let done!: () => void;
  line.tail = new Promise<void>((resolve) => (done = resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([before, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))))]);
    return await work(deadline);
  } finally {
    clearTimeout(timer);
    done();
    if (--line.n === 0) lines.delete(name);
  }
}

/**
 * Runs `work` in a savepoint of `tx`, waiting for its locks until `deadline` at most. False when the wait ran out
 * (`lock_timeout`): the savepoint rolls back and the transaction goes on.
 */
async function withinWait(tx: Tx, deadline: number, work: (sp: Tx) => Promise<unknown>): Promise<boolean> {
  // What is left of the wait now, after the connection and the trigger's row were had.
  const waitMs = deadline - Date.now();
  if (waitMs < 1) return false;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`select set_config('lock_timeout', ${`${Math.ceil(waitMs)}ms`}, true)`);
      await work(sp);
    });
  } catch (err) {
    if (errorCode(err) !== "55P03") throw err;
    return false;
  }
  await tx.execute(sql`select set_config('lock_timeout', '0', true)`);
  return true;
}

/**
 * Takes the trigger's lock for this transaction, waiting until `deadline` at most for another replica's delivery to
 * commit. False when the wait ran out: the transaction goes on to record it.
 */
async function lockTrigger(tx: Tx, triggerId: string, deadline: number): Promise<boolean> {
  const key = `dispand:webhook:${triggerId}`;
  if (deadline - Date.now() < 1) {
    const held = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${key})) as "held"`);
    return !!(held as unknown as { rows: { held: boolean }[] }).rows[0]?.held;
  }
  return withinWait(tx, deadline, (sp) => sp.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`));
}

/** What a delivery came to: stored for a Job, a repeat of a stored one, filtered by the trigger's event list, or refused. Only the first three are answered as accepted. */
export type DeliveryResult = "stored" | "duplicate" | "filtered" | "not-found" | "full" | "busy" | "bad-signature" | "refused";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** Counted and logged: ids, the result and the size, never the secret, the key or the body. */
export function countDelivery(result: DeliveryResult | "too-large" | "late" | "not-text" | "limited", bytes = 0, triggerId?: string) {
  counts.counter("dispand.webhook.deliveries").add(1, { "dispand.result": result });
  if (bytes) counts.histogram("dispand.webhook.bytes").record(bytes);
  emitLog("triggers", "info", "webhook delivery", { "dispand.result": result, ...(triggerId ? { "dispand.trigger.id": triggerId } : {}) });
}

/**
 * A new URL secret for a webhook trigger, the old one ending in the same write: returned once, to be shown once, and
 * kept only as its hash. The caller checks who may, and records it.
 */
export async function replaceWebhookSecret(tx: Tx, triggerId: string, now: Date): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  await tx
    .update(triggers)
    .set({ webhookSecretHash: sha256(secret), webhookUrlAt: now })
    .where(eq(triggers.id, triggerId));
  return secret;
}

/** Whether a URL secret is shaped as `replaceWebhookSecret` makes them: anything else is unknown at once. */
const webhookSecretShape = (secret: string) => /^[A-Za-z0-9_-]{43}$/.test(secret);

export type Delivery = {
  /** The secret from the URL's path. */
  secret: string;
  /** The body as sent, UTF-8, at most `MAX_WEBHOOK_BODY_BYTES`. */
  body: string;
  /** Its bytes as sent: what a signature is checked on. */
  raw: Buffer;
  /** The signature headers it came with (`triggers/signatures.ts`). */
  signatures: SignatureHeaders;
  bytes: number;
  contentType: string;
  /** The sender's id of the event (`X-GitHub-Delivery`, `Idempotency-Key`), if it gave one. */
  key: string | null;
};

/**
 * Stores a delivery for the trigger its URL names, once. The trigger is found under SYSTEM by the secret's hash, then
 * written in its workspace's scope. An unknown secret, or a trigger that is off, not a webhook any more or stopped (`stands`), is
 * `not-found`, and nothing is stored. Only the sender's id says "the same event": a repeat of it stores nothing
 * (`duplicate`). Without one, each delivery is a new event under a random key, since a sender that always sends the
 * same body (a deploy hook, a ping) must start a Job each time. A trigger with a signature check (`signatures.ts`) refuses an
 * unsigned or wrongly signed delivery (`bad-signature`), answered as an unknown URL. Past `MAX_WAITING_DELIVERIES` waiting, those kept while its workspace was held included, `full`. Deliveries of one
 * trigger sent together wait their turn up to `DELIVERY_WAIT_MS`, then `busy`. While the install refuses the trigger's organization
 * (`workspace/gate.ts`), a delivery it would take is `refused` before anything is stored, for the sender to retry later. While its
 * workspace is held, it is kept apart and answered the same (`held_deliveries`), or `refused` past the same count. One whose event the
 * trigger's list leaves out is `filtered`: counted by name (unless the wait ran out), never stored, apart from the deliveries that wait and their limits. Every result but `not-found`
 * and `refused` has its Audit row, one kept apart once it is replayed (`replayDeliveries`).
 */
export function receiveDelivery(db: Db, secrets: SecretBox, delivery: Delivery, now = new Date()): Promise<{ result: DeliveryResult; triggerId?: string }> {
  // The route as a template: the path holds the secret, and no span records it (`telemetry-requests.mjs` ignores `/hooks/`).
  return inSpan(tracer("triggers"), "webhook.receive", { "http.route": "/hooks/:secret" }, errorKind, async (span) => {
    const received = await store(db, secrets, delivery, now);
    span.setAttribute("dispand.result", received.result);
    if (received.triggerId) span.setAttribute("dispand.trigger.id", received.triggerId);
    if (received.result === "not-found") countDelivery("not-found", delivery.bytes);
    return received;
  });
}

async function store(db: Db, secrets: SecretBox, delivery: Delivery, now: Date): Promise<{ result: DeliveryResult; triggerId?: string }> {
  if (!webhookSecretShape(delivery.secret)) return { result: "not-found" };
  const hash = sha256(delivery.secret);
  const [found] = await inScope(SYSTEM, () =>
    db
      .select({
        id: triggers.id,
        hash: triggers.webhookSecretHash,
        workspaceId: agents.workspaceId,
        organizationId: workspaces.organizationId,
        heldAt: workspaces.heldAt,
      })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
      .where(eq(triggers.webhookSecretHash, hash)),
  );
  // The lookup is by hash; the comparison itself takes the same time whatever the stored value.
  if (!found?.hash || !timingSafeEqual(Buffer.from(found.hash), Buffer.from(hash))) return { result: "not-found" };
  const scope = { organizationId: found.organizationId, workspaceId: found.workspaceId };
  const gated = () => !!organizationRefusal(db, found.organizationId, "request");
  /** What the trigger does with the delivery, as it is now, before anything is counted or stored; null: it takes it. */
  const refusalOf = async (tx: Db | Tx, trigger: Row | undefined): Promise<"not-found" | "refused" | "bad-signature" | "filtered" | null> => {
    if (!trigger || !trigger.enabled || trigger.kind !== "webhook" || trigger.webhookSecretHash !== hash || !(await stands(tx, trigger))) return "not-found";
    // A trigger that checks signatures receives only signed deliveries: a forged one is refused before it is counted.
    const forged =
      !!trigger.webhookSignature &&
      !signed(secrets, { id: trigger.id, preset: trigger.webhookSignature, sealed: trigger.webhookSigningSecretSealed }, delivery, now);
    if (forged) return "bad-signature";
    // The organization gate, as for its Jobs: only a delivery the trigger would take hears so.
    if (gated()) return "refused";
    return leavesOut(trigger.config, eventName(trigger.webhookSignature, delivery.signatures, delivery.body)) ? "filtered" : null;
  };
  const record = (tx: Tx, trigger: Row, status: Recorded) => recordDelivery(tx, found.workspaceId, trigger, status, delivery.bytes);
  const filter = async (tx: Tx, trigger: Row, until: number) => {
    // Past the wait, only its Audit row: a flood would else hold every connection of the pool on the trigger's row.
    await withinWait(tx, until, (sp) => countFiltered(sp, trigger.id, eventName(trigger.webhookSignature, delivery.signatures, delivery.body), now));
    return record(tx, trigger, "filtered");
  };
  const deadline = Date.now() + DELIVERY_WAIT_MS;
  const result = await inScope(scope, async (): Promise<DeliveryResult> => {
    const [seen] = await db.select().from(triggers).where(eq(triggers.id, found.id));
    const early = await refusalOf(db, seen);
    if (early === "not-found" || early === "refused") return early;
    // Filtered apart from the deliveries to store, so it never makes one wait. In a line of its own: each writes the trigger's
    // row, and a burst of them would else hold every connection of the pool on it. A held workspace takes no write: only answered.
    if (early === "filtered")
      return found.heldAt
        ? "filtered"
        : inLine(`filtered:${found.id}`, deadline, (until) => db.transaction((tx) => filter(tx, seen!, until)), Infinity).catch((err: unknown) => {
            if (heldRefusal(err)) return "filtered" as const;
            throw err;
          });
    /** `held`: its workspace takes no write, so the delivery is kept apart (`held_deliveries`), and has its Audit row once it is replayed. */
    const receive = (until: number, held: boolean) =>
      db.transaction(async (tx): Promise<DeliveryResult> => {
        // Read again under its lock: turned off, replaced or changed since, it receives nothing.
        const [trigger] = await tx.select().from(triggers).where(eq(triggers.id, found.id)).for("key share");
        const refusal = await refusalOf(tx, trigger);
        // While the organization is refused, nothing is stored or audited.
        if (!trigger || refusal === "not-found" || refusal === "refused" || (refusal && gated())) return refusal ?? "not-found";
        if (refusal === "filtered") return held ? "filtered" : filter(tx, trigger, until);
        if (refusal) return held ? refusal : record(tx, trigger, refusal);
        // Counted and written under one lock per trigger, waited for briefly, so deliveries sent together are all stored.
        if (!(await lockTrigger(tx, trigger.id, until))) return held ? "busy" : record(tx, trigger, "busy");
        // Read only once the signature is checked.
        const key = repeatKey(trigger.webhookSignature, delivery.signatures, delivery.body, delivery.key);
        const itemId = key ? `key:${key}` : `new:${randomBytes(16).toString("base64url")}`;
        const event = eventName(trigger.webhookSignature, delivery.signatures, delivery.body);
        const content = JSON.stringify({ contentType: delivery.contentType, event, body: delivery.body });
        const item = { itemId, content, bytes: delivery.bytes, at: now };
        if (!held) return deliver(tx, found.workspaceId, trigger, item);
        // Apart from the workspace, once by its key, as the trigger would have. Past the count, for its sender to send again.
        const { waiting, known, kept } = await alreadyThere(tx, trigger.id, itemId);
        if (known || kept) return "duplicate";
        if (waiting >= MAX_WAITING_DELIVERIES) return "refused";
        await tx.insert(heldDeliveries).values({ id: newId("item"), triggerId: trigger.id, itemId, content, bytes: delivery.bytes, receivedAt: now });
        return "stored";
      });
    return inLine(found.id, deadline, (until) =>
      receive(until, found.heldAt !== null).catch((err: unknown) => {
        // Held since it was found.
        if (heldRefusal(err)) return receive(until, true);
        throw err;
      }),
    );
  });
  countDelivery(result, delivery.bytes, found.id);
  return { result, triggerId: found.id };
}

/**
 * What the trigger has already, read in one statement, as `replayDeliveries` moves one from `held_deliveries` to its items
 * meanwhile: how many deliveries wait, those kept while its workspace was held included until they are its items too, and whether
 * `itemId` is one of its items (`known`) or of those kept.
 */
async function alreadyThere(tx: Tx, triggerId: string, itemId: string): Promise<{ waiting: number; known: boolean; kept: boolean }> {
  const items = sql`from ${pollItems} where ${eq(pollItems.triggerId, triggerId)}`;
  const kept = sql`from ${heldDeliveries} where ${eq(heldDeliveries.triggerId, triggerId)}`;
  const found = await tx.execute(sql`select
    ((select count(*) ${items} and ${eq(pollItems.status, "deferred")}) + (select count(*) ${kept}))::int as "waiting",
    exists (select 1 ${items} and ${eq(pollItems.itemId, itemId)}) as "known",
    exists (select 1 ${kept} and ${eq(heldDeliveries.itemId, itemId)}) as "kept"`);
  return (found as unknown as { rows: { waiting: number; known: boolean; kept: boolean }[] }).rows[0]!;
}

type Row = typeof triggers.$inferSelect;
type Recorded = Exclude<DeliveryResult, "not-found" | "refused">;

/** A delivery's Audit row, private as its trigger is (`recordedPrivate`): ids, the result and the size. */
const recordDelivery = (tx: Tx, workspaceId: string, trigger: Row, status: Recorded, bytes: number) =>
  recordAudit(tx, {
    workspaceId,
    ownerId: trigger.ownerId,
    actor: { type: "agent", agentId: trigger.agentId },
    action: "webhook.received",
    resource: { type: "trigger", id: trigger.id },
    result: status === "stored" || status === "duplicate" || status === "filtered" ? "ok" : "refused",
    details: { triggerId: trigger.id, agentId: trigger.agentId, status, bytes, ...recordedPrivate(trigger) },
  }).then(() => status);

/**
 * Makes a delivery one of the trigger's items, with its Audit row: as it comes, and once replayed after its workspace's hold
 * (`replayHeld`), so both meet the same rules. Within the count of those that wait, once by its key. `trigger` is read under its
 * lock: `for key share` with `lockTrigger`, or `for update`.
 */
async function deliver(tx: Tx, workspaceId: string, trigger: Row, item: { itemId: string; content: string; bytes: number; at: Date }): Promise<Recorded> {
  const { waiting, kept } = await alreadyThere(tx, trigger.id, item.itemId);
  if (kept) return recordDelivery(tx, workspaceId, trigger, "duplicate", item.bytes);
  if (waiting >= MAX_WAITING_DELIVERIES) return recordDelivery(tx, workspaceId, trigger, "full", item.bytes);
  const stored = await tx
    .insert(pollItems)
    .values({
      id: newId("item"),
      ownerId: trigger.ownerId,
      triggerId: trigger.id,
      itemId: item.itemId,
      content: item.content,
      firstSeen: item.at,
      status: "deferred",
    })
    .onConflictDoNothing({ target: [pollItems.triggerId, pollItems.itemId] })
    .returning({ id: pollItems.id });
  return recordDelivery(tx, workspaceId, trigger, stored.length ? "stored" : "duplicate", item.bytes);
}

/**
 * Hands the trigger's deliveries kept while its workspace was held (those `which` names, all by default) to `deliver`, in the order
 * they came, and gives how many. `trigger` is read under its lock, as `deliver` needs: so a change of its access or owner
 * (`leavePrivatePeriod`, which hands them over first) comes wholly before or after.
 */
export async function replayHeld(tx: Tx, workspaceId: string, trigger: Row, which = eq(heldDeliveries.triggerId, trigger.id)): Promise<number> {
  const taken = await tx.delete(heldDeliveries).where(which).returning();
  taken.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.id.localeCompare(b.id));
  for (const { itemId, content, bytes, receivedAt } of taken) await deliver(tx, workspaceId, trigger, { itemId, content, bytes, at: receivedAt });
  return taken.length;
}

/**
 * Hands the deliveries that came while a workspace was held to their triggers, once it is held no more: here, after a move
 * was cancelled, or where the workspace was moved to, its file holding them. Each becomes the item it would have been, in the
 * order they came, as one that comes now (`replayHeld`); the scheduler starts their Jobs as any other's. From its tick.
 */
export async function replayDeliveries(db: Db): Promise<void> {
  const scopes = () =>
    inScope(SYSTEM, () =>
      db
        .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
        .from(heldDeliveries)
        .innerJoin(triggers, eq(triggers.id, heldDeliveries.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
        .where(isNull(workspaces.heldAt)),
    );
  if ((await scopes()).length === 0) return;
  await eachScope(db, scopes, async () => {
    const waiting = await db
      .select({ id: heldDeliveries.id, triggerId: heldDeliveries.triggerId, workspaceId: agents.workspaceId })
      .from(heldDeliveries)
      .innerJoin(triggers, eq(triggers.id, heldDeliveries.triggerId))
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(notHeld(agents.workspaceId))
      .orderBy(asc(heldDeliveries.receivedAt), asc(heldDeliveries.id));
    let replayed = 0;
    for (const { id, triggerId, workspaceId } of waiting)
      replayed += await db.transaction(async (tx) => {
        // Locked as a delivery that comes now: one the trigger's lock doesn't give in time waits for the next tick.
        const [trigger] = await tx.select().from(triggers).where(eq(triggers.id, triggerId)).for("key share");
        if (!trigger || !(await lockTrigger(tx, trigger.id, Date.now() + DELIVERY_WAIT_MS))) return 0;
        return replayHeld(tx, workspaceId, trigger, eq(heldDeliveries.id, id));
      });
    counts.counter("dispand.webhook.replayed", { description: "Deliveries kept while their workspace was held, handed to their triggers" }).add(replayed);
  });
}

/**
 * One more filtered delivery of this event (null: no name, kept under ""), and when, in one statement, so two replicas lose
 * none. The latest `MAX_EVENTS` names are kept.
 */
async function countFiltered(tx: Tx, triggerId: string, event: string | null, now: Date): Promise<void> {
  const name = event ?? "";
  const was = triggers.webhookFiltered;
  await tx
    .update(triggers)
    .set({
      webhookFiltered: sql`(
        select jsonb_object_agg(kept.key, kept.value) from (
          select key, value from jsonb_each(${was} || jsonb_build_object(${name}::text, jsonb_build_object(
            'count', coalesce((${was} -> ${name}::text ->> 'count')::bigint, 0) + 1, 'at', ${now.toISOString()}::text)))
          order by value ->> 'at' desc, key = ${name}::text desc limit ${MAX_EVENTS}
        ) kept)`,
    })
    .where(eq(triggers.id, triggerId));
}

/** Whether a delivery is signed for its trigger's preset. A secret missing or that won't open (another key) fails closed. */
function signed(
  secrets: SecretBox,
  { id, preset, sealed }: { id: string; preset: WebhookSignature; sealed: string | null },
  delivery: Delivery,
  now: Date,
): boolean {
  if (!sealed) return false;
  let secret: string;
  try {
    secret = secrets.open(sealed, signingSecretAad(id));
  } catch (error) {
    if (error instanceof SecretError) return false;
    throw error;
  }
  return verifySignature(preset, secret, delivery.raw, delivery.signatures, now);
}
