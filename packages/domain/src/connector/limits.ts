import { BlockList, isIP } from "node:net";
import type { BetterAuthRateLimitStorage } from "better-auth";

// How often a caller without a valid connector token gets `/mcp`'s sign-in answer: a vendor's
// published egress ranges share their own budget (any of its customers calls from there), every
// other address its own limit, and nothing else: no budget shared across unrelated callers, which
// one caller holding many addresses could use up. Counted in the install's rate-limit storage,
// which an edition running several processes shares between them.

type Rule = { window: number; max: number };

/** Per minute: each vendor's ranges, and each other address (an IPv6 /64). */
export const VENDOR_LIMIT: Rule = { window: 60, max: 600 };
export const ADDRESS_LIMIT: Rule = { window: 60, max: 60 };

/** Per minute: workspace tool calls of one connection, and of one person across their connections. */
export const GRANT_CALLS: Rule = { window: 60, max: 120 };
export const PERSON_CALLS: Rule = { window: 60, max: 300 };

/** An hour: calls to the read API (`api/`) with one access token. */
export const TOKEN_CALLS: Rule = { window: 3600, max: 600 };

/**
 * Each vendor's outbound addresses, as it publishes them. Refreshed with releases.
 * Anthropic: https://platform.claude.com/docs/en/api/ip-addresses ("Outbound"), read 2026-12-21.
 */
export const VENDOR_RANGES: Record<string, string[]> = {
  anthropic: ["160.79.104.0/21", "153.61.208.0/20"],
};

const ranges = Object.entries(VENDOR_RANGES).map(([vendor, cidrs]) => {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split("/");
    list.addSubnet(address!, Number(prefix), isIP(address!) === 6 ? "ipv6" : "ipv4");
  }
  return { vendor, list };
});

/** An IPv6 address's first 64 bits, written out. */
function prefix64(address: string): string {
  const [head, tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = address.includes("::") && tail ? tail.split(":") : [];
  const groups = [...left, ...new Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** What a caller's requests count against: its vendor's ranges, or its own address (none given is one address of its own). */
export function bucketOf(realIp: string | null): { vendor: string } | { address: string } {
  const ip = realIp?.trim() ?? "";
  // An IPv4 address as IPv6 (`::ffff:192.0.2.1`) is that IPv4 address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? ip;
  const family = isIP(mapped);
  if (family === 0) return { address: "unknown" };
  const type = family === 6 ? "ipv6" : "ipv4";
  const vendor = ranges.find((r) => r.list.check(mapped, type))?.vendor;
  if (vendor) return { vendor };
  return { address: family === 6 ? prefix64(mapped) : mapped };
}

/**
 * Counts one request without a valid token from `realIp` (`X-Real-IP`): `/mcp`'s sign-in answer, or a token or revocation
 * request (`oauth`), each in buckets of their own, so a flood of either never refuses the other. The seconds to wait when it
 * is over a limit, else null.
 */
export async function signInRefused(storage: BetterAuthRateLimitStorage, realIp: string | null, endpoint: "mcp" | "oauth" = "mcp"): Promise<number | null> {
  const bucket = bucketOf(realIp);
  const prefix = endpoint === "mcp" ? "connector" : "connector:oauth";
  const counted = await storage.consume(
    "vendor" in bucket ? `${prefix}:vendor:${bucket.vendor}` : `${prefix}:address:${bucket.address}`,
    "vendor" in bucket ? VENDOR_LIMIT : ADDRESS_LIMIT,
  );
  return counted.allowed ? null : Math.max(1, counted.retryAfter ?? 1);
}

/** Counts one workspace tool call of `grant`; the seconds to wait when it or its person is over a limit, else null. */
export async function callRefused(storage: BetterAuthRateLimitStorage, grant: { grantId: string; userId: string }): Promise<number | null> {
  for (const [key, rule] of [
    [`connector:grant:${grant.grantId}`, GRANT_CALLS],
    [`connector:person:${grant.userId}`, PERSON_CALLS],
  ] as const) {
    const counted = await storage.consume(key, rule);
    if (!counted.allowed) return Math.max(1, counted.retryAfter ?? 1);
  }
  return null;
}

/** Counts one read API call of the access token `tokenId`; the seconds to wait when it is over its limit, else null. */
export async function tokenRefused(storage: BetterAuthRateLimitStorage, tokenId: string): Promise<number | null> {
  const counted = await storage.consume(`api:token:${tokenId}`, TOKEN_CALLS);
  return counted.allowed ? null : Math.max(1, counted.retryAfter ?? 1);
}

/** The rate-limit storage of a single process: counts in memory, as Better Auth's own default does. */
export function memoryRateLimits(): BetterAuthRateLimitStorage {
  const counts = new Map<string, { ends: number; count: number }>();
  let swept = Date.now();
  return {
    consume: (key, rule) => Promise.resolve(take(key, rule)),
  };
  function take(key: string, rule: Rule) {
    const now = Date.now();
    const window = rule.window * 1000;
    // Forgets, at most once a window, what is past it, so addresses seen once don't pile up.
    if (now - swept >= window) {
      swept = now;
      // Each by its own rule's window: an hour's count outlives a minute's.
      for (const [k, v] of counts) if (now >= v.ends) counts.delete(k);
    }
    const at = counts.get(key);
    if (!at || now >= at.ends) {
      counts.set(key, { ends: now + window, count: 1 });
      return { allowed: true, retryAfter: null };
    }
    if (at.count >= rule.max) return { allowed: false, retryAfter: Math.ceil((at.ends - now) / 1000) };
    at.count++;
    return { allowed: true, retryAfter: null };
  }
}
