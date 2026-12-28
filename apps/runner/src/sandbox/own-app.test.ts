import { createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ownAppOrigin, ownAppRoute, REFUSED_NOTE } from "./own-app.ts";

// The session's app (a dev server), and a proxy of the browser's worker routing to it.
let app: Server;
let appPort = 0;
let proxy: Server;
let proxyPort = 0;
let worker: string | undefined = "127.0.0.1";
const reached: { method: string; url: string; host: string; body: string }[] = [];

const listen = (server: Server) => new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));

beforeAll(async () => {
  app = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      reached.push({ method: req.method!, url: req.url!, host: req.headers.host!, body });
      res.writeHead(200, { "content-type": "text/plain", "x-app": "1" }).end(`app ${req.url}`);
    });
  });
  app.on("upgrade", (req, socket) => {
    reached.push({ method: "UPGRADE", url: req.url!, host: req.headers.host!, body: "" });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
  });
  appPort = await listen(app);
  const route = ownAppRoute(async () => worker);
  proxy = createServer((req, res) => void route.request(req, res, new URL(req.url!)));
  proxy.on("connect", (req, client, head) => route.tunnel(client, head, Number(req.url!.split(":").pop()), () => {}));
  proxyPort = await listen(proxy);
});
afterAll(() => {
  app.close();
  proxy.close();
});

/** A request as Chromium sends it through its proxy: the absolute address, its fetch metadata. */
const send = (path: string, headers: OutgoingHttpHeaders, method = "GET", body = "") =>
  new Promise<{ status: number; text: string; headers: IncomingHttpHeaders }>((done, fail) => {
    const req = request({
      host: "127.0.0.1",
      port: proxyPort,
      method,
      path: `http://localhost:${appPort}${path}`,
      headers: { host: `localhost:${appPort}`, ...headers },
    });
    req.once("response", (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => done({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.once("error", fail);
    req.end(body);
  });

/** A WebSocket's opening through a tunnel: the status line the browser gets back. */
const tunnel = (handshake: string) =>
  new Promise<string>((done) => {
    const s = connect(proxyPort, "127.0.0.1", () => s.write(`CONNECT localhost:${appPort} HTTP/1.1\r\nhost: localhost:${appPort}\r\n\r\n`));
    let all = "";
    let sent = false;
    s.on("data", (d: Buffer) => {
      all += d.toString();
      if (!sent && all.includes("\r\n\r\n")) {
        sent = true;
        all = "";
        s.write(handshake);
      } else if (sent && all.includes("\r\n")) {
        done(all.split("\r\n")[0]!);
        s.destroy();
      }
    });
    s.on("close", () => done(all.split("\r\n")[0]!));
  });
const ws = (origin?: string, method = "GET") =>
  `${method} /hmr HTTP/1.1\r\nhost: localhost:${appPort}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n${origin ? `origin: ${origin}\r\n` : ""}\r\n`;

test("the agent's own navigation and the app's own requests reach the app, with the Host the browser sent", async () => {
  reached.length = 0;
  const typed = await send("/typed?q=1", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" });
  expect(typed).toMatchObject({ status: 200, text: "app /typed?q=1", headers: { "x-app": "1" } });
  expect((await send("/api", { "sec-fetch-site": "same-origin" }, "POST", "a=1")).status).toBe(200);
  // Another port of the same app (its API beside its pages) is the same site.
  expect((await send("/other", { "sec-fetch-site": "same-site" })).status).toBe(200);
  expect(reached).toEqual([
    { method: "GET", url: "/typed?q=1", host: `localhost:${appPort}`, body: "" },
    { method: "POST", url: "/api", host: `localhost:${appPort}`, body: "a=1" },
    { method: "GET", url: "/other", host: `localhost:${appPort}`, body: "" },
  ]);
});

test("a request from another site, or saying nothing of where it comes from, never reaches the app", async () => {
  reached.length = 0;
  for (const headers of [{ "sec-fetch-site": "cross-site" }, {}, { "sec-fetch-site": "" }, { "sec-fetch-site": ["none", "none"] }]) {
    const answer = await send("/secret", headers);
    expect(answer).toMatchObject({ status: 403, text: REFUSED_NOTE });
  }
  // An upgrade comes through a tunnel only, where its Origin is checked.
  expect((await send("/hmr", { "sec-fetch-site": "none", upgrade: "websocket", connection: "Upgrade" })).status).toBe(403);
  expect(reached).toEqual([]);
});

test("without the session's worker, or with nothing listening, the agent is told how to start its server", async () => {
  worker = undefined;
  const none = await send("/", { "sec-fetch-site": "none" });
  worker = "127.0.0.1";
  expect(none.status).toBe(502);
  expect(none.text).toContain("listening on 0.0.0.0");
  const closed = createServer();
  const port = await listen(closed);
  closed.close();
  const answer = await new Promise<number>((done) => {
    const req = request({ host: "127.0.0.1", port: proxyPort, path: `http://localhost:${port}/`, headers: { "sec-fetch-site": "none" } });
    req.once("response", (res) => done(res.statusCode!));
    req.end();
  });
  expect(answer).toBe(502);
});

test("a WebSocket reaches the app only from the app's own origin", async () => {
  reached.length = 0;
  expect(await tunnel(ws(`http://localhost:${appPort}`))).toBe("HTTP/1.1 101 Switching Protocols");
  expect(await tunnel(ws("http://127.0.0.1:5173"))).toBe("HTTP/1.1 101 Switching Protocols");
  expect(reached.map((r) => r.method)).toEqual(["UPGRADE", "UPGRADE"]);
  reached.length = 0;
  for (const handshake of [
    ws("https://public.test"),
    ws(),
    ws("null"),
    ws(`http://localhost:${appPort}`, "POST"),
    ws(`http://localhost:${appPort}`).replace("upgrade: websocket\r\n", ""),
    ws(`http://localhost:${appPort}`).replace("\r\n\r\n", "\r\norigin: https://public.test\r\n\r\n"),
    // TLS (https://localhost) says nothing the route can read.
    "\u0016\u0003\u0001\u0002\u0000\u0001\u0000\u0001\u00fc\u0003\u0003\r\n\r\n",
  ])
    expect(await tunnel(handshake)).toBe("HTTP/1.1 403 Forbidden");
  // Past 16 KiB of handshake, even sent whole.
  expect(await tunnel(ws(`http://localhost:${appPort}`).replace("\r\n\r\n", `\r\nx-pad: ${"a".repeat(17_000)}\r\n\r\n`))).toBe(
    "HTTP/1.1 431 Request Header Fields Too Large",
  );
  expect(reached).toEqual([]);
});

test("the app's own origin is an http origin at one of its names, written as a browser writes it", () => {
  expect(ownAppOrigin(["http://localhost:3000"])).toBe(true);
  expect(ownAppOrigin(["http://127.0.0.1"])).toBe(true);
  for (const origin of [
    "https://localhost:3000",
    "http://localhost.evil.test",
    "http://a.localhost",
    "http://localhost:3000/",
    "http://[::1]:3000",
    "null",
    "",
  ])
    expect(ownAppOrigin([origin]), origin).toBe(false);
  expect(ownAppOrigin([])).toBe(false);
  expect(ownAppOrigin(["http://localhost:3000", "http://localhost:3000"])).toBe(false);
});

test("an answer the browser can't be given, or one cut midway, fails that request alone", async () => {
  // An app speaking broken HTTP: a status Node reads but won't send, then a body cut short.
  let answer = "";
  const raw = createTcpServer((s) => s.once("data", () => (answer.endsWith("cut") ? (s.write(answer.slice(0, -3)), s.destroy()) : s.end(answer))));
  const port = await new Promise<number>((done) => raw.listen(0, "127.0.0.1", () => done((raw.address() as { port: number }).port)));
  try {
    const get = () =>
      new Promise<string>((done) => {
        const req = request({ host: "127.0.0.1", port: proxyPort, path: `http://localhost:${port}/`, headers: { "sec-fetch-site": "none" } });
        req.once("response", (res) => {
          let text = "";
          res.on("data", (d: Buffer) => (text += d.toString()));
          res.once("end", () => done(`${res.statusCode} ended`));
          res.once("error", () => done(`${res.statusCode} cut`));
          res.once("aborted", () => done(`${res.statusCode} cut`));
        });
        req.once("error", () => done("cut"));
        req.end();
      });
    answer = "HTTP/1.1 042 Odd\r\ncontent-length: 0\r\n\r\n";
    expect(await get()).toBe("502 ended");
    // An event stream's headers reach the browser before any event.
    answer = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\nopencut";
    const opened = await new Promise<number>((done) => {
      const req = request({ host: "127.0.0.1", port: proxyPort, path: `http://localhost:${port}/events`, headers: { "sec-fetch-site": "same-origin" } });
      req.once("response", (res) => (done(res.statusCode!), res.resume()));
      req.once("error", () => done(0));
      req.end();
    });
    expect(opened).toBe(200);
    answer = "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhellocut";
    expect(await get()).toMatch(/cut$/);
    // The proxy still serves.
    expect((await send("/after", { "sec-fetch-site": "none" })).status).toBe(200);
  } finally {
    raw.close();
  }
});

test("a tunnel is refused without the session's worker or with nothing listening, and takes a handshake however it arrives", async () => {
  worker = undefined;
  expect(await tunnel(ws(`http://localhost:${appPort}`))).toBe("HTTP/1.1 502 Bad Gateway");
  worker = "127.0.0.1";
  // The handshake sent with the CONNECT, then in two pieces.
  const raw = (pieces: string[]) =>
    new Promise<string>((done) => {
      const s = connect(proxyPort, "127.0.0.1", () => {
        for (const [i, piece] of pieces.entries()) setTimeout(() => s.write(piece), i * 50);
      });
      let all = "";
      s.on("data", (d: Buffer) => (all += d.toString()));
      s.on("close", () => done(all.split("\r\n\r\n").slice(1).join("\r\n\r\n").split("\r\n")[0]!));
      setTimeout(() => s.destroy(), 1500);
    });
  const connectLine = `CONNECT localhost:${appPort} HTTP/1.1\r\nhost: localhost:${appPort}\r\n\r\n`;
  const handshake = ws(`http://localhost:${appPort}`);
  expect(await raw([connectLine + handshake])).toBe("HTTP/1.1 101 Switching Protocols");
  expect(await raw([connectLine, handshake.slice(0, 40), handshake.slice(40)])).toBe("HTTP/1.1 101 Switching Protocols");
  // Past 16 KiB with no end in sight.
  expect(await raw([connectLine, `GET /hmr HTTP/1.1\r\nx-pad: ${"a".repeat(17_000)}`])).toBe("HTTP/1.1 431 Request Header Fields Too Large");
  // Nothing listening on that port.
  const closed = createServer();
  const port = await listen(closed);
  closed.close();
  const line = await new Promise<string>((done) => {
    const s = connect(proxyPort, "127.0.0.1", () =>
      s.write(`CONNECT localhost:${port} HTTP/1.1\r\n\r\n${ws(`http://localhost:${port}`).replace(`localhost:${appPort}`, `localhost:${port}`)}`),
    );
    let all = "";
    s.on("data", (d: Buffer) => (all += d.toString()));
    s.on("close", () => done(all.split("\r\n\r\n")[1]!.split("\r\n")[0]!));
  });
  expect(line).toBe("HTTP/1.1 502 Bad Gateway");
});

test("a request or a tunnel gone while the worker's address is read opens nothing", async () => {
  let answer: (host: string) => void = () => {};
  const route = ownAppRoute(() => new Promise<string>((done) => (answer = done)));
  const slow = createServer((req, res) => void route.request(req, res, new URL(req.url!)));
  const tunnels: import("node:stream").Duplex[] = [];
  slow.on("connect", (req, client, head) => (tunnels.push(client), route.tunnel(client, head, appPort, () => {})));
  const port = await listen(slow);
  reached.length = 0;
  try {
    const req = request({ host: "127.0.0.1", port, path: `http://localhost:${appPort}/gone`, headers: { "sec-fetch-site": "none" } });
    req.on("error", () => {});
    req.end();
    await new Promise((r) => setTimeout(r, 200));
    req.destroy();
    await new Promise((r) => setTimeout(r, 200));
    answer("127.0.0.1");
    const s = connect(port, "127.0.0.1", () => s.write(`CONNECT localhost:${appPort} HTTP/1.1\r\n\r\n${ws(`http://localhost:${appPort}`)}`));
    s.on("error", () => {});
    await new Promise((r) => setTimeout(r, 200));
    s.destroy();
    await new Promise((r) => setTimeout(r, 200));
    answer("127.0.0.1");
    await new Promise((r) => setTimeout(r, 300));
    expect(reached).toEqual([]);
    // Its proxy side is closed too, not left half open.
    expect(tunnels.map((t) => t.destroyed)).toEqual([true]);
  } finally {
    slow.close();
  }
});
