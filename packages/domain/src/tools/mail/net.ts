import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type Socket } from "node:net";
import { ToolError } from "../errors.ts";

/** One connection per call, closed after it, within this deadline. */
export const MAIL_DEADLINE_MS = 30_000;

export type MailServerOptions = {
  /** The addresses a connection must never reach: `ownAddresses()` in production. */
  blocked: BlockList;
  /** Tests: the addresses a name resolves to (default: the system's resolver). */
  lookup?: (host: string) => Promise<string[]>;
  /** Tests: the port a reserved one is reached at, on the throwaway server. */
  ports?: Partial<Record<number, number>>;
  /** Tests: a certificate authority to trust besides the system's (operators use `NODE_EXTRA_CA_CERTS`). */
  ca?: string;
  /** `DISPAND_MAIL_SMTP=off`: no `send_message`, for an install whose network blocks the SMTP ports. */
  smtp?: boolean;
  /**
   * How a connection to an SMTP server is opened, for an install whose network can't reach SMTP's ports itself:
   * a plain byte stream to the checked `ip` on the server's own `port` (465 or 587). It carries bytes only: TLS,
   * the certificate check against `host` and the sign-in stay Dispand's, end to end. By default a direct TCP connection.
   */
  openSmtp?: (to: { host: string; ip: string; port: number }, signal: AbortSignal) => Promise<Socket>;
};

/** The private networks (RFC 1918, shared CGNAT space, IPv6 unique local, NAT64): reached only by a mailbox someone who may set up tools chose. */
const PRIVATE_NETWORK = new BlockList();
for (const [net, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
] as const)
  PRIVATE_NETWORK.addSubnet(net, prefix, "ipv4");
PRIVATE_NETWORK.addSubnet("fc00::", 7, "ipv6");
// NAT64 prefixes, through which a translator may reach any IPv4 address, private ones included.
PRIVATE_NETWORK.addSubnet("64:ff9b::", 96, "ipv6");
PRIVATE_NETWORK.addSubnet("64:ff9b:1::", 48, "ipv6");

const systemLookup = async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address);
const blockedIp = (blocked: BlockList, ip: string) => blocked.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/**
 * The host's address to connect to: resolved once, every address it has checked against `blocked`
 * (a name that also resolves to one of Dispand's own addresses is refused whole), and the socket
 * then connects to the checked IP, so a second answer can't send it elsewhere. `publicOnly` (`ToolTarget.publicOnly`) refuses the
 * private networks too.
 */
export async function checkedAddress(host: string, options: Pick<MailServerOptions, "blocked" | "lookup">, publicOnly = false): Promise<string> {
  let addresses: string[];
  try {
    addresses = await (options.lookup ?? systemLookup)(host);
  } catch {
    throw new ToolError("tools.fail.unreachable", { host });
  }
  if (addresses.length === 0) throw new ToolError("tools.fail.unreachable", { host });
  if (addresses.some((ip) => blockedIp(options.blocked, ip))) throw new ToolError("tools.fail.ownAddress", { host });
  if (publicOnly && addresses.some((ip) => blockedIp(PRIVATE_NETWORK, ip))) throw new ToolError("tools.fail.mailPrivateNetwork");
  return addresses[0]!;
}

/** A failure as Dispand says it: never the server's own words (a banner, a NO or BAD reply). */
export function mailReason(error: unknown, host: string): ToolError {
  if (error instanceof ToolError) return error;
  const e = (error ?? {}) as { authenticationFailed?: boolean; tlsFailed?: boolean; code?: string; cause?: unknown };
  if (e.authenticationFailed) return new ToolError("tools.fail.mailSignIn", { host });
  if (e.tlsFailed) return new ToolError("tools.fail.mailNoTls", { host });
  const code = String(e.code ?? (e.cause as { code?: string } | undefined)?.code ?? "");
  if (/CERT|SELF_SIGNED|SIGNATURE|ALTNAME|ISSUER/.test(code)) return new ToolError("tools.fail.mailCertificate", { host });
  if (/TIMEOUT|ETIMEDOUT/.test(code)) return new ToolError("tools.fail.timeout", { host });
  return new ToolError("tools.fail.unreachable", { host });
}
