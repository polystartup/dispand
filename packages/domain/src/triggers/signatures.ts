import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookSignature } from "../db/schema.ts";
import { secretAad } from "../secrets.ts";
import { EVENT_NAME, standardKey } from "./model.ts";

// A webhook trigger's optional signature check, one preset per service whose docs we read. Each is an HMAC-SHA256 over
// the body's raw bytes, as sent, with the signing secret the person typed. Anything missing or malformed fails.

/**
 * The headers a preset reads, as the request gave them. `githubEvent` (`X-GitHub-Event`) names the event: no signature covers it.
 * The `standard` ones are Standard Webhooks' `webhook-signature`, `webhook-id` and `webhook-timestamp`, or all three
 * under Svix's names (`svix-…`): its signature covers the last two.
 */
export type SignatureHeaders = Record<"github" | "githubEvent" | "stripe" | "hmac" | "standard" | "standardId" | "standardTimestamp", string | null>;

/** How far a signature's time may be from now, in seconds: the default of Stripe's and of the Standard Webhooks libraries. */
export const TOLERANCE_SECONDS = 300;

/** What a signing secret is sealed with: its trigger's row, so it opens nowhere else. */
export const signingSecretAad = (triggerId: string) => secretAad("triggers", triggerId, "signing_secret");

const hmac = (secret: string | Uint8Array, ...parts: (string | Buffer)[]) => {
  const h = createHmac("sha256", secret);
  for (const part of parts) h.update(part);
  return h.digest();
};

/** Whether `hex` (64 hex digits) is `expected`, in constant time; anything else shaped is no match. */
const matches = (hex: string | undefined, expected: Buffer) => !!hex && /^[0-9a-f]{64}$/i.test(hex) && timingSafeEqual(Buffer.from(hex, "hex"), expected);

/** `sha256=<hex>` of the body: GitHub's `X-Hub-Signature-256`, and the generic `X-Signature`. */
const prefixed = (header: string | null, secret: string, raw: Buffer) => {
  const [scheme, hex] = header?.trim().split("=", 2) ?? [];
  return scheme === "sha256" && matches(hex, hmac(secret, raw));
};

/** Whether `seconds` (Unix time, digits) is within the tolerance of now. */
const recent = (seconds: string, now: Date) => /^\d{1,12}$/.test(seconds) && Math.abs(now.getTime() / 1000 - Number(seconds)) <= TOLERANCE_SECONDS;

/** Stripe's `t=<seconds>,v1=<hex>[,v1=<hex>…]`: any `v1` of `<t>.<body>`, other schemes ignored, `t` within the tolerance. */
function stripe(header: string | null, secret: string, raw: Buffer, now: Date): boolean {
  if (!header) return false;
  const pairs = header.split(",").map((part) => part.trim().split("=", 2) as [string, string | undefined]);
  const times = pairs.filter(([k]) => k === "t");
  const t = times[0]?.[1] ?? "";
  if (times.length !== 1 || !recent(t, now)) return false;
  const expected = hmac(secret, `${t}.`, raw);
  return pairs.some(([k, v]) => k === "v1" && matches(v, expected));
}

/** Standard Webhooks' `v1,<base64>[ v1,<base64>…]`: any `v1` of `<id>.<timestamp>.<body>`, other versions ignored, the timestamp within the tolerance. */
function standard(headers: SignatureHeaders, secret: string, raw: Buffer, now: Date): boolean {
  const { standard: header, standardId: id, standardTimestamp: timestamp } = headers;
  const key = standardKey(secret);
  if (!header || !id || !timestamp || !key || !recent(timestamp, now)) return false;
  const expected = Buffer.from(`v1,${hmac(key, `${id}.${timestamp}.`, raw).toString("base64")}`);
  return header.split(" ").some((entry) => {
    const given = Buffer.from(entry);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Whether a delivery carries a valid signature for the trigger's preset. */
export function verifySignature(preset: WebhookSignature, secret: string, raw: Buffer, headers: SignatureHeaders, now: Date): boolean {
  if (preset === "github") return prefixed(headers.github, secret, raw);
  if (preset === "hmac") return prefixed(headers.hmac, secret, raw);
  if (preset === "standard") return standard(headers, secret, raw, now);
  return stripe(headers.stripe, secret, raw, now);
}

/** A top-level text of a JSON body, or null. */
function bodyText(body: string, key: string): string | null {
  try {
    const value = (JSON.parse(body) as Record<string, unknown> | null)?.[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** A Stripe event's own id (`evt_…`), the key of its repeats: read from a body whose signature was checked. */
export function stripeEventId(body: string): string | null {
  const id = bodyText(body, "id");
  return id && id.length <= 200 ? id : null;
}

/**
 * What marks the repeats of a delivery whose signature was checked: Stripe's event id, else the id its sender's headers gave
 * (`given`). Standard Webhooks' is its signed `webhook-id` (or `svix-id`) alone; past 200 characters, none.
 */
export function repeatKey(preset: WebhookSignature | null, headers: SignatureHeaders, body: string, given: string | null): string | null {
  if (preset === "standard") return headers.standardId && headers.standardId.length <= 200 ? headers.standardId : null;
  return (preset === "stripe" ? stripeEventId(body) : null) ?? given;
}

/** The event a delivery whose signature was checked names, as its preset gives it; null when it gives none, or no name (`EVENT_NAME`). */
export function eventName(preset: WebhookSignature | null, headers: SignatureHeaders, body: string): string | null {
  const name = preset === "github" ? headers.githubEvent : preset === "stripe" || preset === "standard" ? bodyText(body, "type") : null;
  return name !== null && EVENT_NAME.test(name) ? name : null;
}
