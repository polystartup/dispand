// The ranges a route to the public internet alone refuses, shared by the runner's sandbox and the server's mail connections.
import { type BlockList, isIP } from "node:net";

/**
 * What a public-only route refuses on top of the rest: IANA's special-purpose ranges (private,
 * shared, benchmarking, documentation, multicast, reserved), and every IPv6 address outside global
 * unicast (2000::/3) or in one of its ranges that carries an IPv4 address or isn't routed (Teredo, 6to4,
 * AS112, documentation). An IPv4-mapped address is checked as its IPv4 address (`refused`). Left out, as no
 * name resolves there: the unassigned rest of 0000::/8.
 */
export const PUBLIC_ONLY: readonly (readonly [string, number])[] = [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  // Everything but 2000::/3, without covering ::ffff:0:0/96, through which BlockList checks IPv4 addresses
  // too: IPv4-compatible, NAT64, discard, the rest of ::/3, then ULA (fc00::/7), site-local, multicast.
  ["::", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 8],
  ["200::", 7],
  ["400::", 6],
  ["800::", 5],
  ["1000::", 4],
  ["4000::", 2],
  ["8000::", 1],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
];

/** Whether `address` is refused, an IPv4-mapped IPv6 address (any notation) checked as the IPv4 address it is. */
export function refused(list: BlockList, address: string): boolean {
  if (isIP(address) !== 6) return list.check(address, "ipv4");
  // The URL parser writes every IPv6 notation one way: `::ffff:a9fe:a9fe` for a mapped address.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const [hi, lo] = [Number.parseInt(mapped[1]!, 16), Number.parseInt(mapped[2]!, 16)];
    return list.check([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."), "ipv4");
  }
  return list.check(address, "ipv6");
}
