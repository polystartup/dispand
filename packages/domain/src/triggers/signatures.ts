import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookSignature } from "../db/schema.ts";
import { secretAad } from "../secrets.ts";
import { EVENT_NAME } from "./model.ts";

// A webhook trigger's optional signature check, one preset per service whose docs we read. Each is an HMAC-SHA256 over
// the body's raw bytes, as sent, with the signing secret the person typed. Anything missing or malformed fails.

/** The headers a preset reads, as the request gave them. `githubEvent` (`X-GitHub-Event`) names the event: no signature covers it. */
export type SignatureHeaders = { github: string | null; githubEvent: string | null; stripe: string | null; hmac: string | null };

/** How far a Stripe signature's time may be from now, in seconds: Stripe's own libraries' default. */
export const STRIPE_TOLERANCE_SECONDS = 300;

/** What a signing secret is sealed with: its trigger's row, so it opens nowhere else. */
export const signingSecretAad = (triggerId: string) => secretAad("triggers", triggerId, "signing_secret");

const hmac = (secret: string, ...parts: (string | Buffer)[]) => {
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

/** Stripe's `t=<seconds>,v1=<hex>[,v1=<hex>…]`: any `v1` of `<t>.<body>`, other schemes ignored, `t` within the tolerance. */
function stripe(header: string | null, secret: string, raw: Buffer, now: Date): boolean {
  if (!header) return false;
  const pairs = header.split(",").map((part) => part.trim().split("=", 2) as [string, string | undefined]);
  const times = pairs.filter(([k]) => k === "t");
  if (times.length !== 1 || !/^\d{1,12}$/.test(times[0]![1] ?? "")) return false;
  const t = times[0]![1]!;
  if (Math.abs(now.getTime() / 1000 - Number(t)) > STRIPE_TOLERANCE_SECONDS) return false;
  const expected = hmac(secret, `${t}.`, raw);
  return pairs.some(([k, v]) => k === "v1" && matches(v, expected));
}

/** Whether a delivery carries a valid signature for the trigger's preset. */
export function verifySignature(preset: WebhookSignature, secret: string, raw: Buffer, headers: SignatureHeaders, now: Date): boolean {
  if (preset === "github") return prefixed(headers.github, secret, raw);
  if (preset === "hmac") return prefixed(headers.hmac, secret, raw);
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

/** The event a delivery whose signature was checked names, as its preset gives it; null when it gives none, or no name (`EVENT_NAME`). */
export function eventName(preset: WebhookSignature | null, headers: SignatureHeaders, body: string): string | null {
  const name = preset === "github" ? headers.githubEvent : preset === "stripe" ? bodyText(body, "type") : null;
  return name !== null && EVENT_NAME.test(name) ? name : null;
}
