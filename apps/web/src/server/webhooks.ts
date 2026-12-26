import { addressKey, countDelivery, type Db, MAX_WEBHOOK_BODY_BYTES, receiveDelivery, type SecretBox } from "@dispand/domain";
import { LateBody, readLimitedBytes } from "./pair.ts";

/** Requests from one client address (`addressKey`) in a minute, any URL: past it, 429 before the body is read. */
export const MAX_REQUESTS_PER_ADDRESS = 120;
const WINDOW_MS = 60_000;
/** How long a body may take to arrive: GitHub drops a delivery not answered within 10 s, so no real sender is slower. */
export const BODY_DEADLINE_MS = 10_000;
/** An event id header, at most: longer is no id the services we know send. */
const MAX_KEY = 200;

// shortcut: counted in this process only, so N replicas let N times as many through; the per-trigger
// limits (`receiveDelivery`) hold across them. Move it to the database if one address's share matters.
const recent = new Map<string, { since: number; n: number }>();

/** Whether one more request from `address` fits its minute; counts it. */
export function admitAddress(address: string | null, now = Date.now()): boolean {
  if (address === null) return true;
  const key = addressKey(address);
  const seen = recent.get(key);
  if (!seen || now - seen.since >= WINDOW_MS) {
    // Expired windows go as new ones come, so the map never outgrows a minute's addresses.
    if (recent.size > 10_000) for (const [k, v] of recent) if (now - v.since >= WINDOW_MS) recent.delete(k);
    recent.set(key, { since: now, n: 1 });
    return true;
  }
  seen.n += 1;
  return seen.n <= MAX_REQUESTS_PER_ADDRESS;
}

/** The bytes as UTF-8 text, or null when they aren't. */
function utf8(raw: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return null;
  }
}

/** Every answer but 202, 429 and 503 carries nothing a caller could tell one refusal from another by. */
const answer = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });

/**
 * `POST /hooks/<secret>`: a delivery to a webhook trigger. Public by design: the secret in the path is the key. Limited
 * per address before anything is read, the body capped in size and in time before it is parsed, then stored for the scheduler to start its
 * Job (`receiveDelivery`). 202 once stored, already stored or filtered by the trigger's event list; an unknown, wrong or disabled URL, or a missing or wrong
 * signature, is 404, all alike; 503 while the install refuses the trigger's organization, for the sender to retry.
 */
export async function handleWebhook(request: Request, db: Db, secrets: SecretBox, secret: string): Promise<Response> {
  // The address the reverse proxy saw, the only client address this app reads.
  if (!admitAddress(request.headers.get("x-real-ip")?.slice(0, 64) ?? null)) {
    countDelivery("limited");
    return answer(429, { "retry-after": "60" });
  }
  let raw: Buffer | null;
  try {
    raw = await readLimitedBytes(request, MAX_WEBHOOK_BODY_BYTES, BODY_DEADLINE_MS);
  } catch (err) {
    if (!(err instanceof LateBody)) throw err;
    countDelivery("late");
    // Its socket is already closed: no sender reads this.
    return answer(408);
  }
  if (raw === null) {
    countDelivery("too-large");
    return answer(413);
  }
  const bytes = raw.length;
  // Text only: what isn't UTF-8 (or holds a NUL, which PostgreSQL can't store) isn't something an agent reads. A
  // leading BOM is kept, so the text is the bytes that were signed.
  const text = utf8(raw);
  if (text === null || text.includes("\u0000")) {
    countDelivery("not-text", bytes);
    return answer(415);
  }
  const key = request.headers.get("x-github-delivery") ?? request.headers.get("idempotency-key");
  // Standard Webhooks' headers, or the names Svix gives the same three: one set, never a mix of both.
  const standard = ["webhook-signature", "webhook-id", "webhook-timestamp"].some((name) => request.headers.has(name)) ? "webhook" : "svix";
  const { result } = await receiveDelivery(db, secrets, {
    secret,
    body: text,
    raw,
    signatures: {
      github: request.headers.get("x-hub-signature-256"),
      githubEvent: request.headers.get("x-github-event"),
      stripe: request.headers.get("stripe-signature"),
      hmac: request.headers.get("x-signature"),
      standard: request.headers.get(`${standard}-signature`),
      standardId: request.headers.get(`${standard}-id`),
      standardTimestamp: request.headers.get(`${standard}-timestamp`),
    },
    bytes,
    contentType: (request.headers.get("content-type") ?? "").slice(0, 200),
    key: key && key.length <= MAX_KEY ? key : null,
  });
  if (result === "stored" || result === "duplicate" || result === "filtered") return answer(202);
  if (result === "full" || result === "busy") return answer(429, { "retry-after": "60" });
  if (result === "refused") return answer(503, { "retry-after": "3600" });
  return answer(404);
}
