// A worker's only route out: a listener of the supervisor on a network that holds just that
// worker and the supervisor. It tunnels (CONNECT) to an address only after checking every
// address the name resolves to, and forwards a provider's model operations with the runner's
// own key, which the worker never holds. It closes, with every connection through it,
// when the worker ends.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { HarnessEvent } from "@dispand/runner-protocol";
import { Told } from "../failure.ts";
import { forwardedCall } from "../usage.ts";
import { OWN_APP_HOSTS, ownAppRoute } from "./own-app.ts";
import { gitConfigEnv } from "./git-route.ts";

const run = promisify(execFile);

export const PROXY_PORT = 3128;
/** Labels every network a worker gets, as every worker: what a previous run left behind can be found by it. */
export const NETWORK_LABEL = "dispand.runner.worker";
/** Names the supervisor a worker or network belongs to: its sweep at start takes only its own. */
export const OWNER_LABEL = "dispand.runner.supervisor";

/** The providers whose model operations the supervisor forwards, with the header their key goes in. */
export const PROVIDERS = {
  anthropic: { origin: "https://api.anthropic.com", operations: ["/v1/messages", "/v1/messages/count_tokens"], auth: (key: string) => ({ "x-api-key": key }) },
  openai: { origin: "https://api.openai.com", operations: ["/v1/responses"], auth: (key: string) => ({ authorization: `Bearer ${key}` }) },
} as const;
export type Provider = keyof typeof PROVIDERS;
export type ModelKeys = Partial<Record<Provider, string>>;

/** The largest model request the supervisor reads to forward: the providers' own request limit (32 MB). */
export const MAX_MODEL_REQUEST = 32 * 1024 * 1024;

/** Never forwarded from the worker: its own credentials, and what belongs to one hop. */
const DROPPED = new Set([
  "host",
  "connection",
  "keep-alive",
  "upgrade",
  "transfer-encoding",
  "content-length",
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "proxy-connection",
  "cookie",
]);

/**
 * Where no worker may connect, whatever name or form it uses: cloud metadata and other
 * host-only credential endpoints, loopback and link-local, the host (`hostAddresses`, which a
 * supervisor in a container can't see), and every network the supervisor itself is on (its
 * host's bridge, other containers, every other worker's network). Read at each connection.
 * `publicOnly`: the public internet only, every private and special-purpose range refused too (`PUBLIC_ONLY`).
 */
export function blockList(hostAddresses: string[] = [], publicOnly = false): BlockList {
  const list = new BlockList();
  if (publicOnly) addSubnets(list, PUBLIC_ONLY);
  for (const [net, prefix] of [
    ["0.0.0.0", 8],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["168.63.129.16", 32],
    ["100.100.100.200", 32],
  ] as const)
    list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["fe80::", 10],
    ["fd00:ec2::254", 128],
    ["fd20:ce::254", 128],
    ["fd00:c1::a9fe:a9fe", 128],
    ["fd00:a9fe:a9fe::1", 128],
  ] as const)
    list.addSubnet(net, prefix, "ipv6");
  for (const address of hostAddresses) list.addAddress(address, isIP(address) === 6 ? "ipv6" : "ipv4");
  for (const entry of Object.values(networkInterfaces()).flat()) {
    if (!entry?.cidr) continue;
    const [net, prefix] = entry.cidr.split("/");
    list.addSubnet(net!, Number(prefix), entry.family === "IPv6" ? "ipv6" : "ipv4");
  }
  return list;
}

function addSubnets(list: BlockList, subnets: readonly (readonly [string, number])[]) {
  for (const [net, prefix] of subnets) list.addSubnet(net, prefix, isIP(net) === 6 ? "ipv6" : "ipv4");
}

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
    const [hi, lo] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    return list.check([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."), "ipv4");
  }
  return list.check(address, "ipv6");
}

/**
 * How long one tool call of a session may take: above Dispand's own 5 minutes (`CALL_TIMEOUT_MS`,
 * `packages/domain/src/tools/mcp.ts`), whose answer then comes first. Without it Claude Code cuts a
 * call over HTTP at 60 s, as the MCP client does, and Codex cuts any at its own default.
 */
export const SESSION_CALL_TIMEOUT_MS = 6 * 60_000;

/** Above a call's own limit, which says how it ended: undici's default (5 minutes) would cut a call as Dispand answers it. */
const WAIT = { headersTimeout: SESSION_CALL_TIMEOUT_MS + 60_000, bodyTimeout: SESSION_CALL_TIMEOUT_MS + 60_000 };

const fetchOver = (dispatcher: Agent) =>
  ((input: Parameters<typeof fetch>[0], init?: RequestInit) => undiciFetch(input, { ...(init as object), dispatcher })) as unknown as typeof fetch;

/** A `fetch` for tool calls to Dispand itself. */
export const dispandFetch = fetchOver(new Agent(WAIT));

/**
 * A `fetch` for destinations the supervisor is sent to (a tool's URL): every address a socket
 * resolves to is checked as a worker's CONNECT is, at each connection, so a name that changes
 * after a first check reaches nothing refused. IP literals don't resolve: `checkDestination` first.
 */
export function guardedFetch(hostAddresses: HostAddresses): typeof fetch {
  const lookup: LookupFunction = (host, options, callback) => {
    const done = callback;
    dnsLookup(host, { ...options, all: true, order: "verbatim" }, (err, addresses) => {
      if (err) return done(err, []);
      // The host's addresses as they are now, at each connection.
      hostAddresses().then(
        (hosts) => {
          const list = blockList(hosts);
          if (addresses.length === 0 || addresses.some((a) => refused(list, a.address)))
            return done(new Error(`the address of ${host} is refused on this runner`), []);
          if (options.all) done(null, addresses);
          else done(null, addresses[0]!.address, addresses[0]!.family);
        },
        () => done(new Error(`the host's addresses can't be read: ${host} is refused on this runner`), []),
      );
    });
  };
  return fetchOver(new Agent({ connect: { lookup }, ...WAIT }));
}

/** The host's own addresses now; rejects when they can't be read (every check then refuses). */
export type HostAddresses = () => Promise<string[]>;

/** Prints the addresses of the network it runs in, once per line it reads; exits with its stdin. */
const HOST_HELPER =
  'const os = require("node:os"); require("node:readline").createInterface({ input: process.stdin }).on("line", () => process.stdout.write(JSON.stringify(Object.values(os.networkInterfaces()).flat().map((a) => a.address)) + "\\n")).on("close", () => process.exit(0));';

/**
 * The host's addresses as they are at each check: `fixed` (`DISPAND_HOST_ADDRESSES`, for a
 * Docker whose network isn't the machine's), and what a helper on the host's network sees. A
 * supervisor in a container can't see them itself. The helper is the supervisor's own code in
 * the worker image (runc, non-root, read-only, no capability), started once, asked one at a time,
 * and started again at the next check after it died. No answer refuses the check: nothing is remembered.
 */
export function hostAddressesFrom(o: { image: string; owner: () => Promise<string>; fixed: string[]; docker?: string }): HostAddresses {
  const docker = o.docker ?? "docker";
  // A malformed entry refuses every check: it never quietly drops out of the list.
  const malformed = o.fixed.find((a) => isIP(a) === 0);
  let helper: Promise<ChildProcessWithoutNullStreams> | undefined;
  /** Whether the running helper has answered once: its first answer may wait for the image to be pulled. */
  let answered = false;
  let waiting: ((line: string) => void) | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const start = async () => {
    const env = {
      PATH: process.env.PATH,
      ...Object.fromEntries(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "HOME"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
    };
    // Where Docker's network isn't the machine's (rootless, Docker Desktop), the helper can't see the machine's addresses: the list must give them.
    const info = (await run(docker, ["info", "--format", "{{json .SecurityOptions}} {{.OperatingSystem}}"], { env })).stdout;
    if ((/rootless/.test(info) || /Docker Desktop/.test(info)) && o.fixed.length === 0) {
      throw new Told("this Docker's network isn't the machine's: DISPAND_HOST_ADDRESSES must list the machine's addresses");
    }
    answered = false;
    const child = spawn(
      docker,
      [
        "run",
        "-i",
        "--rm",
        "--runtime",
        "runc",
        "--network",
        "host",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        `${process.getuid!()}:${process.getgid!()}`,
        "--label",
        `${OWNER_LABEL}=${await o.owner()}`,
        o.image,
        "node",
        "-e",
        HOST_HELPER,
      ],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stderr.resume();
    let buffer = "";
    child.stdout.on("data", (d: Buffer) => {
      buffer += d.toString();
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        waiting?.(line);
      }
    });
    child.stdin.on("error", () => undefined);
    // A docker client that can't start (missing, not executable) fails the check, and the next one tries again.
    const gone = () => {
      helper = undefined;
      waiting?.("");
    };
    child.once("error", gone);
    child.once("exit", gone);
    return child;
  };
  const once = async (): Promise<string[]> => {
    if (malformed !== undefined) throw new Error(`DISPAND_HOST_ADDRESSES holds ${malformed}, which isn't an address`);
    helper ??= start();
    const child = await helper.catch((err: unknown) => {
      helper = undefined;
      throw err;
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          waiting = undefined;
          child.kill();
          reject(new Error("the host's addresses didn't come"));
        },
        answered ? 10_000 : 300_000,
      );
      waiting = (line) => {
        clearTimeout(timer);
        waiting = undefined;
        answered = true;
        try {
          const seen = (JSON.parse(line) as unknown[]).filter((a): a is string => typeof a === "string" && isIP(a) !== 0);
          if (seen.length === 0) throw new Error("no address");
          resolve(seen);
        } catch {
          reject(new Error("the host's addresses can't be read"));
        }
      };
      child.stdin.write("\n");
    });
  };
  return async () => {
    const answer = queue.then(once, once);
    queue = answer.catch(() => undefined);
    return [...o.fixed, ...(await answer)];
  };
}

/** Refuses a destination the supervisor itself would be sent to (a tool's URL) as a worker's CONNECT would be. */
export async function checkDestination(url: URL, hostAddresses: HostAddresses): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, order: "verbatim" }).catch(() => []);
  const list = blockList(await hostAddresses());
  if (addresses.length === 0 || addresses.some((a) => refused(list, a.address)))
    throw new Told(`the address of the MCP server at ${url.host} is refused on this runner`);
}

/** The session's side of its forwarder: whether a limit holds it, where each call's report goes, and a provider's refusal of the runner's key (401). */
export type Meter = { held(): boolean; used(report: Extract<HarnessEvent, { type: "usage" }> | undefined): void; keyRefused(provider: Provider): void };

/**
 * Where a worker's CONNECT to `host` goes: every address the name has is checked, and the first,
 * connected to, is one of them (no second lookup, so a name that changes meanwhile reaches nothing
 * refused). The host's addresses as they are now: one it gained after start is refused too.
 * Refused, the status to answer: a 502 when the name or the host's addresses can't be read. `publicOnly`: port 443 only, and `PUBLIC_ONLY` refused too.
 */
export async function tunnelAddress(
  host: string,
  port: number,
  hostAddresses: HostAddresses,
  publicOnly = false,
): Promise<{ address: string }[] | "403 Forbidden" | "502 Bad Gateway"> {
  // A public-only route carries https (and wss) only: whatever else a worker would send has no port.
  if (publicOnly && port !== 443) return "403 Forbidden";
  let addresses: { address: string }[];
  let list: BlockList;
  try {
    addresses = await lookup(host, { all: true, order: "verbatim" });
    list = blockList(await hostAddresses(), publicOnly);
  } catch {
    return "502 Bad Gateway";
  }
  if (addresses.length === 0 || addresses.some((a) => refused(list, a.address))) return "403 Forbidden";
  return addresses;
}

/**
 * A session's outside access once its Job holds private code (`session.narrow`, protocol 65): shared by every worker of the
 * session, it only ever narrows. Narrowed, a CONNECT reaches only one of `hosts`, named as written (never an address, never
 * looked up first), on port 443, and the tunnels already open to any other host are cut.
 */
export class Narrowing {
  private allowed: ReadonlySet<string> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(hosts?: readonly string[]) {
    if (hosts?.length) this.allowed = new Set(hosts);
  }

  get narrowed(): boolean {
    return this.allowed !== null;
  }

  /** Whether a CONNECT to `host`:`port` may go: anywhere the route allows until narrowed, then only to a listed name on 443. */
  allows(host: string, port: number): boolean {
    return this.allowed === null || (port === 443 && isIP(host) === 0 && this.allowed.has(host));
  }

  /** Narrows to `hosts`, or to fewer if it already was: never wider. */
  narrow(hosts: readonly string[]): void {
    this.allowed = new Set(this.allowed ? hosts.filter((h) => this.allowed!.has(h)) : hosts);
    for (const listener of this.listeners) listener();
  }

  /** Called at each narrowing, until the returned function is. */
  onNarrow(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export type EgressOptions = {
  /** The worker's network name: created here, removed at close. */
  network: string;
  /** The supervisor it belongs to (`OWNER_LABEL`). */
  owner: string;
  keys: ModelKeys;
  /** The host's own addresses, read at each check (`hostAddressesFrom`). */
  hostAddresses: HostAddresses;
  /** The public internet over https only: port 443, private and special-purpose ranges refused too (`PUBLIC_ONLY`). */
  publicOnly?: boolean;
  /** Tests only: where each provider's operations go instead of its own origin. */
  origins?: Partial<Record<Provider, string>>;
  /**
   * A personal worker's model relay (`subscriptions/relay.ts`): served instead of the proxy and the
   * runner's model forwarder, so the worker's only transport is that relay (no CONNECT, no key).
   */
  relay?: (req: IncomingMessage, res: ServerResponse) => void;
  meter?: Meter;
  /**
   * A Job's Git (`git-route.ts`): served before the listener's other routes, the relay's too, and the worker's git
   * sends the hosts' URLs to it (`gitConfigEnv`). Its answer says whether a request was its own.
   */
  git?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /**
   * A session's runner tool (`publicOnly`): its session's worker, which `http://localhost:<port>` reaches
   * (`own-app.ts`), as the supervisor reads its address. Without it, those names are refused like any loopback.
   */
  ownApp?: () => Promise<string | undefined>;
  /**
   * The session's (`Narrowing`): checked at each CONNECT, its own app excepted, and its tunnels cut when it narrows. A route
   * with `ownApp` (the session's browser) reaches nothing but that app once narrowed, not even the listed hosts.
   */
  narrowing?: Narrowing;
  docker?: string;
};

export type Egress = {
  /** What the worker's CLIs get: the proxy, and each provider's base URL when its key is configured. */
  env: Record<string, string>;
  /** The base URL of a provider's forwarder for the worker, when its key is configured. */
  baseUrl(provider: Provider): string | undefined;
  /** Where the worker reaches the supervisor's listener: the relay's base URL for a personal worker. */
  origin: string;
  close(): Promise<void>;
};

/**
 * The worker's model route: a configured provider's model operations only, to that provider's
 * origin, with the runner's key in place of whatever the worker sent, never following a redirect.
 * Each request's abort is in `aborts` while it runs, so the route's end cuts it.
 */
export function modelForwarder(keys: ModelKeys, aborts: Set<AbortController>, origins?: Partial<Record<Provider, string>>, meter?: Meter) {
  /** Request bytes read and not yet done with, across the worker's requests. */
  let buffered = 0;
  return async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://worker");
    } catch {
      return void res.writeHead(400).end();
    }
    const [, name = "", ...rest] = url.pathname.split("/");
    const provider = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name as Provider] : undefined;
    const key = provider ? keys[name as Provider] : undefined;
    const path = `/${rest.join("/")}`;
    // Only a configured provider's model operations: nothing else is sent with its key; none while held.
    if (!provider || !key || req.method !== "POST" || !(provider.operations as readonly string[]).includes(path) || meter?.held()) {
      return void res.writeHead(403).end();
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !DROPPED.has(k)) headers[k] = v;
    const abort = new AbortController();
    aborts.add(abort);
    res.once("close", () => abort.abort());
    let size = 0;
    // Its bytes are held until the request is done with.
    res.once("close", () => {
      buffered -= size;
    });
    // Counting tokens costs nothing: every other operation is a call its provider charges.
    const counted = meter && !path.endsWith("/count_tokens") ? forwardedCall(name as Provider) : undefined;
    /** Refused by its provider, or never sent: nothing to report. */
    let uncharged = true;
    // Reported once, when it ends or is cut, its response headers come or not.
    if (counted) res.once("close", () => uncharged || meter!.used(counted.end()));
    try {
      const origin = origins?.[name as Provider] ?? provider.origin;
      // Read whole before anything is sent: a hold that came meanwhile still stops it, and its options are checked.
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        buffered += (chunk as Buffer).length;
        if (size > MAX_MODEL_REQUEST) return void res.writeHead(413).end();
        // The worker's requests together: what one worker makes the supervisor hold stays bounded.
        if (buffered > 4 * MAX_MODEL_REQUEST) return void res.writeHead(503).end();
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks, size);
      if (meter?.held() || (meter && name === "openai" && background(body))) return void res.writeHead(403).end();
      counted?.sent(body);
      uncharged = false;
      const upstream = await fetch(`${origin}${path}${url.search}`, {
        method: "POST",
        headers: { ...headers, ...provider.auth(key) },
        body,
        redirect: "manual",
        signal: abort.signal,
      });
      // Never followed: the key goes only to the provider's own origin.
      if (upstream.status >= 300 && upstream.status < 400) {
        uncharged = true;
        res.writeHead(502).end();
        return;
      }
      // The CLI would send it again for minutes: no retry changes the key.
      if (upstream.status === 401) meter?.keyRefused(name as Provider);
      const out: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (!DROPPED.has(k) && k !== "content-encoding") out[k] = v;
      });
      // A refused call (4xx, 5xx) isn't charged.
      uncharged = !upstream.ok;
      counted?.events(upstream.headers.get("content-type")?.startsWith("text/event-stream") ?? false);
      res.writeHead(upstream.status, out);
      if (upstream.body)
        Readable.fromWeb(upstream.body as never)
          .on("data", (b: Buffer) => counted?.chunk(b))
          .on("error", () => res.destroy())
          .pipe(res);
      else res.end();
    } catch {
      // Failed on its way, not cut by the worker: no call to report.
      if (!abort.signal.aborted) uncharged = true;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      aborts.delete(abort);
    }
  };
}

/**
 * An OpenAI response asked to run in the background: it goes on after its request ends, where the
 * forwarder can neither count it nor stop it at a hold. A body that isn't JSON is the provider's to refuse.
 */
function background(body: Buffer): boolean {
  try {
    return (JSON.parse(body.toString()) as { background?: unknown }).background === true;
  } catch {
    return false;
  }
}

/** The supervisor's own container, from its mounts: without it, no worker gets a route (or starts). */
export async function selfContainer(): Promise<string> {
  const mounts = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  const id = /\/containers\/([0-9a-f]{64})\//.exec(mounts)?.[1];
  if (!id) throw new Told("the runner's supervisor isn't in a container it can find: no worker starts");
  return id;
}

/**
 * Creates a network on a /29 of 198.19.0.0/17 (a range no real network uses, RFC 2544): Docker's own
 * pools hold about 30 networks. Picked at random, and again when another network has it.
 */
export async function createNetwork(docker: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  for (let tries = 1; ; tries++) {
    const start = randomInt(4096) * 8;
    try {
      await run(docker, ["network", "create", "--subnet", `198.19.${start >> 8}.${start & 255}/29`, ...args], { env });
      return;
    } catch (err) {
      if (tries === 20 || !String((err as { stderr?: string }).stderr).includes("Pool overlaps")) throw err;
    }
  }
}

export async function openEgress(o: EgressOptions): Promise<Egress> {
  const docker = o.docker ?? "docker";
  // Without the host's addresses, the host would be reachable: no route opens until they can be read.
  await o.hostAddresses().catch(() => {
    throw new Told("the host's own addresses can't be read: no worker starts");
  });
  const dockerEnv = {
    PATH: process.env.PATH,
    ...Object.fromEntries(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "HOME"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  };
  const self = await selfContainer();
  // Internal (no route out) and with no address of the host on it: only the supervisor and the worker.
  await createNetwork(
    docker,
    ["--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--label", `${NETWORK_LABEL}=1`, "--label", `${OWNER_LABEL}=${o.owner}`, o.network],
    dockerEnv,
  );
  const sockets = new Set<Socket>();
  const aborts = new Set<AbortController>();
  const forward = modelForwarder(o.keys, aborts, o.origins, o.meter);
  const ownApp = o.ownApp && ownAppRoute(o.ownApp);
  const routes = o.relay ?? ownApp?.before(forward) ?? forward;
  const git = o.git;
  const server = createServer(git ? (req, res) => void (git(req, res) || routes(req, res)) : routes);
  const removeNetwork = async () => {
    await run(docker, ["network", "disconnect", "-f", o.network, self], { env: dockerEnv }).catch(() => undefined);
    await run(docker, ["network", "rm", o.network], { env: dockerEnv }).catch(() => undefined);
  };
  let address: string;
  try {
    await run(docker, ["network", "connect", o.network, self], { env: dockerEnv });
    address = (await run(docker, ["inspect", "-f", `{{(index .NetworkSettings.Networks "${o.network}").IPAddress}}`, self], { env: dockerEnv })).stdout.trim();
    if (isIP(address) !== 4) throw new Error(`the supervisor got no address on ${o.network}`);
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(PROXY_PORT, address, resolve));
  } catch (err) {
    server.close();
    await removeNetwork();
    throw err;
  }
  server.on("connection", (s) => track(s));
  // A personal worker gets no tunnel: with no listener, a CONNECT is answered by closing its socket.
  if (!o.relay) server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => void tunnel(req, client, head));
  /** The tunnels open, by the host each was asked for: those a narrowing no longer allows are cut. */
  const tunnels = new Map<Socket, { host: string; port: number }>();
  const narrowing = o.narrowing;
  const allows = (host: string, port: number) => !narrowing || (o.ownApp ? !narrowing.narrowed : narrowing.allows(host, port));
  const stopNarrowing = narrowing?.onNarrow(() => {
    for (const [upstream, to] of tunnels) if (!allows(to.host, to.port)) upstream.destroy();
  });

  function track(s: Socket) {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  }

  async function tunnel(req: IncomingMessage, client: Socket, head: Buffer) {
    // Before any await: a worker resetting the connection mid-lookup must not throw in the supervisor.
    client.on("error", () => client.destroy());
    const deny = (status: string) => client.end(`HTTP/1.1 ${status}\r\n\r\n`);
    const target = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(req.url ?? "");
    const host = target?.[1] ?? target?.[2];
    const port = Number(target?.[3]);
    if (!host || !(port > 0 && port < 65536)) return deny("400 Bad Request");
    if (ownApp && OWN_APP_HOSTS.has(host)) return ownApp.tunnel(client, head, port, track);
    // Narrowed: refused on the name as written, before any lookup.
    if (!allows(host, port)) return deny("403 Forbidden");
    const addresses = await tunnelAddress(host, port, o.hostAddresses, o.publicOnly);
    if (typeof addresses === "string") return deny(addresses);
    // Narrowed while the name was looked up: checked again.
    if (!allows(host, port)) return deny("403 Forbidden");
    const upstream = connect({ host: addresses[0]!.address, port });
    track(upstream);
    tunnels.set(upstream, { host, port });
    upstream.once("close", () => tunnels.delete(upstream));
    const end = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.once("error", () => (upstream.readyState === "opening" ? deny("502 Bad Gateway") : end()));
    client.on("error", end);
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
  }

  const proxy = `http://${address}:${PROXY_PORT}`;
  const baseUrl = (provider: Provider) => (!o.relay && o.keys[provider] ? `${proxy}/${provider}` : undefined);
  // Yarn 2 and later read their own variable, not HTTPS_PROXY.
  const env: Record<string, string> = o.relay ? {} : { HTTPS_PROXY: proxy, https_proxy: proxy, YARN_HTTPS_PROXY: proxy, NO_PROXY: address, no_proxy: address };
  // Playwright MCP (the Browser) then gives Chromium the proxy itself, loopback names included (`<-loopback>`):
  // from the environment alone, Chromium would open `localhost` in its own worker, with no route to the session.
  // Each screenshot also leaves a file in its scratch folder, a watched browser's one a second (`browser-watch.ts`):
  // Playwright MCP removes the oldest past 32 MiB.
  // Its git reaches its hosts through the supervisor, which adds the Job's token (`git-route.ts`).
  if (o.git) Object.assign(env, gitConfigEnv(proxy));
  if (o.ownApp) Object.assign(env, { PLAYWRIGHT_MCP_PROXY_SERVER: proxy, PLAYWRIGHT_MCP_OUTPUT_MAX_SIZE: String(32 * 1024 * 1024) });
  // The CLI needs a key to send: the supervisor replaces it with the runner's.
  if (!o.relay && o.keys.anthropic) Object.assign(env, { ANTHROPIC_BASE_URL: baseUrl("anthropic")!, ANTHROPIC_API_KEY: "dispand-supervisor" });
  return {
    env,
    baseUrl,
    origin: proxy,
    async close() {
      stopNarrowing?.();
      for (const a of aborts) a.abort();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await removeNetwork();
    },
  };
}
