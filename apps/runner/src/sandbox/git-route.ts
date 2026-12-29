// A worker's Git, through its supervisor to Dispand's Git gateway (`git/gateway.ts` on the server): the worker's git
// rewrites the hosts' URLs to this route (`gitConfigEnv`), which forwards git's smart HTTP alone to
// `<server>/git/job/<host>/…` with the Job's token. The worker holds no token and no credential: the server adds the
// tool's, for the repositories the Job opened. A negotiation is read whole (16 MiB at most) and sent with its length; an
// answer streams back unread. The server sets every other limit.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** The hosts whose URLs a worker's git sends through its supervisor: those the gateway serves. */
const GIT_HOSTS = ["github.com"] as const;

/** Only git's smart HTTP, on a path of letters, digits, `.`, `-` and `_` (a name of 100, and `.git`): nothing else reaches the server. */
// No owner starts with `.`, and no name is `.` or `..`, which would take the Job's token to another of the server's paths once the
// URL resolves it; a name may start with `.`, as an organization's `.github` does.
const PATH = /^\/git\/([a-z0-9.-]+)\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,99})\/(?!\.\.?\/)([A-Za-z0-9._-]{1,104})\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
/** A path's last part, taken from this list rather than the request. */
const TAILS = ["info/refs", "git-upload-pack", "git-receive-pack"] as const;
/** What git sends that the gateway reads; anything else, cookies and authorization included, stays behind. */
const SENT = ["accept", "content-type", "content-encoding", "git-protocol", "user-agent"];
const KEPT = ["content-type", "cache-control"];
/** A negotiation's most, as the gateway takes it (`GIT_LIMITS.requestBytes`). One that comes in chunks is read whole and sent with its length. */
export const MAX_GIT_REQUEST = 16 * 1024 * 1024;
/** A push's most (the gateway's `PUSH_LIMITS.packBytes`, with its commands): git sends it with its length (`http.postBuffer`), streamed on. */
export const MAX_GIT_PUSH = 101 * 1024 * 1024;

/**
 * The environment that makes a worker's git send `https://`, `git@` and `ssh://` URLs of `hosts` to `origin`'s route: as `git -c`
 * gives them (`GIT_CONFIG_PARAMETERS`), not `GIT_CONFIG_KEY_*`, which Codex's shells drop (`*KEY*`) and leave git unable to start.
 */
export function gitConfigEnv(origin: string, hosts: readonly string[] = GIT_HOSTS): Record<string, string> {
  const entries = hosts.flatMap((host) =>
    [`https://${host}/`, `git@${host}:`, `ssh://git@${host}/`].map((from) => `url.${origin}/git/${host}/.insteadOf=${from}`),
  );
  // Up to a push's most, git sends a request with its length, which the route streams on rather than holding.
  entries.push(`http.postBuffer=${MAX_GIT_PUSH}`);
  // Quoted as git quotes them; none holds a quote.
  return { GIT_CONFIG_PARAMETERS: entries.map((e) => `'${e}'`).join(" ") };
}

/**
 * The route: answers a request under `/git/` (true), or leaves it to the listener's other routes (false). `token`: the
 * Job's, read at each request, so a session without one gets a 404 as for a path the gateway doesn't serve.
 */
export function gitRoute(o: { server: string; token: () => string | undefined }) {
  /** Negotiation bytes read and not yet sent, across the worker's requests: what it makes the supervisor hold stays bounded. */
  let buffered = 0;
  const origin = new URL(o.server).origin;
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    if (!req.url?.startsWith("/git/")) return false;
    void forward(req, res);
    return true;
  };

  async function forward(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, "http://worker");
    const m = PATH.exec(url.pathname);
    const service = url.searchParams.get("service");
    const token = o.token();
    const tail = TAILS.find((t) => t === m?.[4]);
    const discovery = tail === "info/refs";
    if (
      !m ||
      !tail ||
      !token ||
      !(GIT_HOSTS as readonly string[]).includes(m[1]!) ||
      (discovery ? req.method !== "GET" || !service || !SERVICES.has(service) : req.method !== "POST")
    )
      return void res.writeHead(404).end();
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    for (const name of SENT) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      // With its length, streamed on within its path's most; else whole, with its length: the server refuses one without (411).
      let body: Buffer | ReadableStream | undefined;
      const length = Number(req.headers["content-length"]);
      if (!discovery && req.headers["content-length"] !== undefined && Number.isSafeInteger(length)) {
        if (length > (tail === "git-receive-pack" ? MAX_GIT_PUSH : MAX_GIT_REQUEST)) return void res.writeHead(413).end();
        headers["content-length"] = String(length);
        body = Readable.toWeb(req) as ReadableStream;
      } else if (!discovery) {
        const chunks: Buffer[] = [];
        let size = 0;
        // Its bytes are held until the request is done with.
        res.once("close", () => {
          buffered -= size;
        });
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          buffered += (chunk as Buffer).length;
          if (size > MAX_GIT_REQUEST) return void res.writeHead(413).end();
          if (buffered > 2 * MAX_GIT_REQUEST) return void res.writeHead(503).end();
          chunks.push(chunk as Buffer);
        }
        body = Buffer.concat(chunks, size);
      }
      const [host, owner, name] = [m[1]!, m[2]!, m[3]!].map((part) => encodeURIComponent(part));
      // After the server's origin, fixed: nothing of the request can change where it goes.
      const target = `${origin}/git/job/${host}/${owner}/${name}/${tail}${discovery ? `?service=${encodeURIComponent(service ?? "")}` : ""}`;
      // To the runner's own server, on a path of checked names (`PATH`), each encoded: a Semgrep SSRF false positive.
      // nosemgrep
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        redirect: "manual",
        signal: abort.signal,
        ...(body ? { body, duplex: "half" as const } : {}),
      });
      // Never followed: the Job's token goes to its server alone.
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        return void res.writeHead(502).end();
      }
      const out: Record<string, string> = {};
      for (const name of KEPT) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      res.writeHead(upstream.status, out);
      if (!upstream.body) return void res.end();
      Readable.fromWeb(upstream.body as never)
        .on("error", () => res.destroy())
        .pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }
}
