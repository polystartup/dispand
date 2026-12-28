// A session's browser may open the app its agent runs in the session's own worker (a dev server):
// `http://localhost:<port>` in the browser's worker goes, through the supervisor, to that port of
// the session's worker, and to nothing else. Only the agent's own navigation and the app itself get
// there: Chromium says where each request comes from (fetch metadata), which a page's script can't
// change, and a request from any other site, or saying nothing, is refused.
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { type Duplex, pipeline } from "node:stream";

/** The names the browser opens its session's app at: what a dev server prints. Chromium sends fetch metadata to these alone. */
export const OWN_APP_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** Typed or opened by the agent (`none`), or asked by the app itself. A missing header is no answer: refused. */
const SITES: ReadonlySet<string> = new Set(["none", "same-origin", "same-site"]);

export const ownAppAllowed = (headers: IncomingHttpHeaders): boolean => {
  const site = headers["sec-fetch-site"];
  return typeof site === "string" && SITES.has(site);
};

/** A WebSocket's handshake carries no fetch metadata: its one `Origin` must be the app's own. */
export const ownAppOrigin = (origins: string[]): boolean => {
  if (origins.length !== 1) return false;
  try {
    const url = new URL(origins[0]!);
    return url.protocol === "http:" && OWN_APP_HOSTS.has(url.hostname) && url.origin === origins[0];
  } catch {
    return false;
  }
};

/** What the agent reads in its browser when the route refuses: why, and what to do. */
export const REFUSED_NOTE =
  "Refused by Dispand's runner: this session's own app opens only from the agent's own navigation (a typed address) or from the app itself, never from another site.";
const unanswered = (port: number) =>
  `Nothing answers on port ${port} in this session's worker. Start the server there listening on 0.0.0.0 (not 127.0.0.1 or localhost), then open http://localhost:${port}.`;

/** The largest WebSocket handshake read before it is checked. */
const MAX_HANDSHAKE = 16 * 1024;

/** Never sent on to the app: what belongs to the hop to the proxy. */
const HOP = new Set(["proxy-connection", "proxy-authorization"]);

/**
 * The route to the session's app. `address`: the session's worker on its own network, as the
 * supervisor read it (never from the request); none while it has no worker.
 */
export function ownAppRoute(address: () => Promise<string | undefined>) {
  const refuse = (res: ServerResponse, status: number, text: string) => void res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text);
  const route = {
    /** The proxy's handler: a plain http request to one of `OWN_APP_HOSTS` goes to the app, any other to `next`. */
    before(next: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
      return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const target = /^http:\/\//i.test(req.url ?? "") ? URL.parse(req.url!) : null;
        return target && OWN_APP_HOSTS.has(target.hostname) ? route.request(req, res, target) : next(req, res);
      };
    },
    /** A plain http request through the proxy (absolute form), to `target`, one of `OWN_APP_HOSTS`. */
    async request(req: IncomingMessage, res: ServerResponse, target: URL): Promise<void> {
      // An upgrade comes through a tunnel (`tunnel`), where its Origin is checked.
      if (!ownAppAllowed(req.headers) || req.headers.upgrade) return refuse(res, 403, REFUSED_NOTE);
      const port = Number(target.port || 80);
      const host = await address();
      // Gone while the address was read: nothing is opened for it.
      if (res.destroyed) return;
      if (!host) return refuse(res, 502, unanswered(port));
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
      // The app sees the Host the browser sent (`localhost:<port>`), which dev servers check.
      // Its own connection (`agent: false`): straight to the worker, never through a proxy of the runner's environment.
      const upstream = request({ host, port, method: req.method, path: `${target.pathname}${target.search}`, headers, setHost: false, agent: false });
      upstream.once("response", (answer) => {
        try {
          res.writeHead(answer.statusCode!, answer.rawHeaders);
        } catch {
          // A status or header Node's parser took but won't send: the app's failure, never the supervisor's.
          answer.destroy();
          return refuse(res, 502, unanswered(port));
        }
        // Sent at once: an event stream's first event may be long to come.
        res.flushHeaders();
        // An answer cut midway ends the browser's too.
        pipeline(answer, res, () => undefined);
      });
      upstream.once("error", () => (res.headersSent ? res.destroy() : refuse(res, 502, unanswered(port))));
      res.once("close", () => upstream.destroy());
      req.pipe(upstream);
    },
    /** A tunnel (CONNECT) to one of `OWN_APP_HOSTS`: a WebSocket from the app alone, checked before anything reaches it. */
    tunnel(client: Duplex, head: Buffer, port: number, track: (s: Socket) => void): void {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let held = head;
      const deny = (status: string, text: string) =>
        client.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
      const timer = setTimeout(() => client.destroy(), 10_000);
      const read = (chunk: Buffer) => {
        held = Buffer.concat([held, chunk]);
        const end = held.indexOf("\r\n\r\n");
        if (end < 0 ? held.length > MAX_HANDSHAKE : end > MAX_HANDSHAKE) return finish(() => deny("431 Request Header Fields Too Large", REFUSED_NOTE));
        if (end < 0) return;
        finish(() => void forward(held.subarray(0, end).toString("latin1")));
      };
      const finish = (then: () => void) => {
        clearTimeout(timer);
        client.off("data", read);
        then();
      };
      const forward = async (handshake: string) => {
        const [line = "", ...fields] = handshake.split("\r\n");
        const named = (name: string) =>
          fields.filter((f) => f.slice(0, f.indexOf(":")).trim().toLowerCase() === name).map((f) => f.slice(f.indexOf(":") + 1).trim());
        if (!line.startsWith("GET ") || !named("upgrade").some((u) => u.toLowerCase() === "websocket") || !ownAppOrigin(named("origin")))
          return deny("403 Forbidden", REFUSED_NOTE);
        const host = await address();
        // Gone meanwhile (the proxy's sockets stay half open, so its end is enough): nothing is opened for it.
        if (client.destroyed || client.readableEnded) {
          client.destroy();
          return;
        }
        if (!host) return deny("502 Bad Gateway", unanswered(port));
        const upstream = connect({ host, port });
        track(upstream);
        let connected = false;
        upstream.once("error", () => (connected ? client.destroy() : deny("502 Bad Gateway", unanswered(port))));
        upstream.once("connect", () => {
          connected = true;
          upstream.write(held);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        client.once("close", () => upstream.destroy());
        upstream.once("close", () => client.destroy());
      };
      client.on("data", read);
      if (head.length) read(Buffer.alloc(0));
    },
  };
  return route;
}
