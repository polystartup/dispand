import { timingSafeEqual } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { type MessageKey, message } from "../messages/index.ts";
import { canonical } from "../platform/canonical.ts";
import type { SecretBox } from "../secrets.ts";

// What was shown is what is applied: an act a page makes on something it read gives back what it read, and the write checks
// it in its transaction, refusing anything changed since. Every act says how it holds to that (`PageAct.applies`).

/**
 * What a page read of one thing, opaque: keyed by the server's secret key and bound to what it is (`kind`, `id`), so page code
 * can't confirm a guess of what it isn't given, nor give one thing's token for another.
 */
export const shownToken = (secrets: SecretBox, kind: string, id: string, value: unknown): string => secrets.mac(`page ${kind} ${id}`, canonical(value));

/** Whether a token the page gave back is this one, compared in constant time: page code can't learn a token byte by byte. */
export function sameToken(token: string, given: string): boolean {
  const [a, b] = [Buffer.from(token), Buffer.from(given)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Refuses, with `moved` (a message key), unless the thing as read now (`of`) is what the page was shown as `token`. */
export function asShown(secrets: SecretBox, of: { kind: string; id: string; value: unknown }, token: string, moved: MessageKey): void {
  if (!sameToken(shownToken(secrets, of.kind, of.id, of.value), token)) throw new ORPCError("CONFLICT", message(moved));
}
