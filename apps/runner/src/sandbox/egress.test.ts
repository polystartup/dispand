import { expect, onTestFinished, test, vi } from "vitest";
import {
  blockList,
  checkDestination,
  createNetwork,
  MAX_MODEL_REQUEST,
  modelForwarder,
  Narrowing,
  openEgress,
  PUBLIC_ONLY,
  refused,
  tunnelAddress,
} from "./egress.ts";

/** Names for IPv6 metadata services, and a public one: what a name resolves to is checked, not the name. */
const NAMES: Record<string, string> = {
  "oracle.metadata.test": "fd00:c1::a9fe:a9fe",
  "linode.metadata.test": "fd00:a9fe:a9fe::1",
  "public.test": "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
  "lan.test": "10.213.7.9",
  "ula.test": "fd12:3456::1",
};
// The machine's own networks are refused too (`blockList`): none here, so no test depends on where it runs.
vi.mock("node:os", async (actual) => ({ ...(await actual<typeof import("node:os")>()), networkInterfaces: () => ({}) }));
// A supervisor in a container, for `openEgress` with a fake docker.
vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  const readFile = ((...args: Parameters<typeof fs.readFile>) =>
    args[0] === "/proc/self/mountinfo"
      ? Promise.resolve(`1 0 0:1 /var/lib/docker/containers/${"a".repeat(64)}/hosts /etc/hosts`)
      : fs.readFile(...args)) as typeof fs.readFile;
  return { ...fs, readFile };
});
vi.mock("node:dns/promises", async (actual) => {
  const dns = await actual<typeof import("node:dns/promises")>();
  const lookup = ((host: string, options: object) =>
    host in NAMES ? Promise.resolve([{ address: NAMES[host]!, family: NAMES[host]!.includes(":") ? 6 : 4 }]) : dns.lookup(host, options)) as typeof dns.lookup;
  return { ...dns, lookup };
});

test("metadata, loopback and link-local are refused in every address form, a public address isn't", () => {
  const list = blockList(["198.51.100.7"]);
  for (const address of [
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "168.63.129.16",
    "100.100.100.200",
    "fd00:ec2::254",
    "fd20:ce::254",
    "fd00:c1::a9fe:a9fe",
    "fd00:a9fe:a9fe::1",
    "127.0.0.1",
    "::1",
    "0.0.0.0",
    "fe80::1",
    "198.51.100.7",
  ])
    expect(refused(list, address), address).toBe(true);
  for (const address of ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"]) expect(refused(list, address), address).toBe(false);
});

test("a name that resolves to Oracle's or Linode's IPv6 metadata service is refused, a public one isn't", async () => {
  for (const name of ["oracle.metadata.test", "linode.metadata.test"])
    await expect(
      checkDestination(new URL(`http://${name}/`), async () => []),
      name,
    ).rejects.toThrow("refused");
  await expect(checkDestination(new URL("http://public.test/"), async () => [])).resolves.toBeUndefined();
});

test("no route opens when the host's own addresses can't be read", async () => {
  await expect(openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: () => Promise.reject(new Error("no answer")) })).rejects.toThrow(
    "can't be read",
  );
});

test("a malformed DISPAND_HOST_ADDRESSES entry, or a Docker whose network isn't the machine's without one, refuses every check", async () => {
  const { hostAddressesFrom } = await import("./egress.ts");
  // Malformed: refused before the helper is ever started.
  await expect(hostAddressesFrom({ image: "w", owner: async () => "t", fixed: ["not-an-address"], docker: "/nonexistent/docker" })()).rejects.toThrow(
    "isn't an address",
  );
  // A docker client that can't start: the check is refused, the supervisor keeps running.
  await expect(hostAddressesFrom({ image: "w", owner: async () => "t", fixed: [], docker: "/nonexistent/docker" })()).rejects.toThrow();
  // Rootless Docker without the machine's addresses: refused.
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "rootless-"));
  try {
    const docker = join(dir, "docker");
    await writeFile(docker, '#!/bin/sh\n[ "$1" = info ] && echo \'["name=seccomp,profile=builtin","name=rootless"] Ubuntu\' && exit 0\nexit 1\n', {
      mode: 0o755,
    });
    await expect(hostAddressesFrom({ image: "w", owner: async () => "t", fixed: [], docker })()).rejects.toThrow("isn't the machine's");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the host's addresses are read at each check: one gained after a first check is refused at the next", async () => {
  // As a host that gets a new address while the supervisor runs: the first answer, then the second.
  const answers = [["198.51.100.7"], ["198.51.100.7", "203.0.113.9"]];
  const hosts = async () => answers.shift() ?? [];
  const url = new URL("http://203.0.113.9:9/mcp");
  await expect(checkDestination(url, hosts)).resolves.toBeUndefined();
  await expect(checkDestination(url, hosts)).rejects.toThrow("refused");
  // And when they can't be read at all, nothing passes.
  await expect(checkDestination(new URL("http://93.184.215.14/"), () => Promise.reject(new Error("no answer")))).rejects.toThrow();
});

test("a malformed request target gets a 400, and the forwarder keeps serving", async () => {
  const { createServer } = await import("node:http");
  const { connect } = await import("node:net");
  const server = createServer(modelForwarder({ anthropic: "k" }, new Set()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const raw = (line: string) =>
    new Promise<string>((done) => {
      const s = connect(port, "127.0.0.1", () => s.write(`${line}\r\nHost: x\r\nContent-Length: 0\r\n\r\n`));
      let out = "";
      s.on("data", (d) => (out += d.toString()))
        .on("end", () => done(out.split("\r\n")[0]!))
        .on("error", () => done(out));
    });
  try {
    expect(await raw("POST http://[bad/anthropic/v1/messages HTTP/1.1")).toBe("HTTP/1.1 400 Bad Request");
    expect(await raw("POST /anthropic/v1/files HTTP/1.1")).toBe("HTTP/1.1 403 Forbidden");
  } finally {
    server.close();
  }
});

test("each charged call through the forwarder is reported by its provider's counts, and none goes out once held", async () => {
  const { createServer } = await import("node:http");
  const listen = async (s: import("node:http").Server) => {
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  };
  const sse = [
    {
      type: "message_start",
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 6, cache_creation: { ephemeral_1h_input_tokens: 2 } },
      },
    },
    { type: "content_block_delta", delta: { text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  const provider = createServer((req, res) => {
    req.resume();
    if (req.url === "/v1/messages/count_tokens") return void res.end('{"input_tokens":3}');
    if (req.headers["x-moved"]) return void res.writeHead(302, { location: "http://elsewhere.invalid/" }).end();
    // Never answers: the worker gives up before any header.
    if (req.headers["x-slow"]) return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Split mid-line: a frame across two chunks is read whole.
    const body = sse.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join("");
    res.write(body.slice(0, 40));
    res.end(body.slice(40));
  });
  let held = false;
  const reports: unknown[] = [];
  const forwarder = createServer(
    modelForwarder(
      { anthropic: "k" },
      new Set(),
      { anthropic: await listen(provider) },
      { held: () => held, used: (r) => reports.push(r), keyRefused: () => {} },
    ),
  );
  const base = await listen(forwarder);
  const post = (path: string) => fetch(`${base}/anthropic${path}`, { method: "POST", body: "{}" });
  try {
    await (await post("/v1/messages")).text();
    await (await post("/v1/messages/count_tokens")).text();
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toEqual({
      type: "usage",
      login: "key",
      models: [{ model: "claude-haiku-4-5", input: 10, cacheRead: 4, cacheWrite: 6, cacheWrite1h: 2, output: 7 }],
    });
    // Cut before its provider answered: still reported, sized from the request.
    const cut = new AbortController();
    const slow = fetch(`${base}/anthropic/v1/messages`, { method: "POST", body: "x".repeat(300), headers: { "x-slow": "1" }, signal: cut.signal });
    await new Promise((r) => setTimeout(r, 100));
    cut.abort();
    await slow.catch(() => undefined);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(reports[1]).toMatchObject({ estimated: true, models: [{ model: "unknown", input: 100, output: 0 }] });
    // A redirect is never followed, and charges nothing.
    expect((await fetch(`${base}/anthropic/v1/messages`, { method: "POST", body: "{}", headers: { "x-moved": "1" } })).status).toBe(502);
    await new Promise((r) => setTimeout(r, 50));
    expect(reports).toHaveLength(2);
    held = true;
    expect((await post("/v1/messages")).status).toBe(403);
    expect(reports).toHaveLength(2);
  } finally {
    forwarder.close();
    provider.close();
  }
});

test("a provider's 401 on the runner's key is told to the session, no other refusal is", async () => {
  const { createServer } = await import("node:http");
  const listen = async (s: import("node:http").Server) => {
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  };
  const provider = createServer((req, res) => void (req.resume(), res.writeHead(Number(req.headers["x-status"])).end("{}")));
  const refusals: string[] = [];
  const forwarder = createServer(
    modelForwarder(
      { anthropic: "k" },
      new Set(),
      { anthropic: await listen(provider) },
      { held: () => false, used: () => {}, keyRefused: (name) => refusals.push(name) },
    ),
  );
  const base = await listen(forwarder);
  const post = async (status: number) =>
    (await fetch(`${base}/anthropic/v1/messages`, { method: "POST", body: "{}", headers: { "x-status": String(status) } })).status;
  try {
    for (const status of [200, 400, 403, 429, 529]) expect(await post(status)).toBe(status);
    expect(refusals).toEqual([]);
    expect(await post(401)).toBe(401);
    expect(refusals).toEqual(["anthropic"]);
  } finally {
    forwarder.close();
    provider.close();
  }
});

test("the forwarder refuses an OpenAI response asked to run in the background, which it couldn't count or stop, and a request past 32 MiB", async () => {
  const { createServer } = await import("node:http");
  const provider = createServer((_req, res) => res.end("{}"));
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const forwarder = createServer(modelForwarder({ openai: "k" }, new Set(), { openai: origin }, { held: () => false, used: () => {}, keyRefused: () => {} }));
  await new Promise<void>((r) => forwarder.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(forwarder.address() as { port: number }).port}/openai/v1/responses`;
  try {
    expect((await fetch(base, { method: "POST", body: JSON.stringify({ model: "m", background: true }) })).status).toBe(403);
    expect((await fetch(base, { method: "POST", body: JSON.stringify({ model: "m" }) })).status).toBe(200);
    // Past the providers' own request limit, it isn't read further.
    expect((await fetch(base, { method: "POST", body: Buffer.alloc(MAX_MODEL_REQUEST + 1) })).status).toBe(413);
  } finally {
    forwarder.close();
    provider.close();
  }
});

/** One address inside each range a public-only route refuses on top of the rest, and IPv4-mapped forms of private ones. */
const PRIVATE = [
  "10.1.2.3",
  "100.64.0.1",
  "172.16.0.1",
  "172.31.255.254",
  "192.0.0.8",
  "192.0.2.1",
  "192.31.196.1",
  "192.52.193.1",
  "192.88.99.1",
  "192.168.1.1",
  "192.175.48.1",
  "198.18.0.1",
  "198.19.255.1",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.251",
  "239.255.255.250",
  "240.0.0.1",
  "255.255.255.255",
  "::ffff:10.0.0.1",
  "::ffff:c0a8:101",
  "0:0:0:0:0:ffff:ac10:1",
  "64:ff9b::a00:1",
  "100::1",
  "fc00::1",
  "fd12:3456::1",
  "fec0::1",
  "ff02::1",
  "2001::1",
  "2001:db8::1",
  "2002:a00:1::1",
  "2620:4f:8000::1",
  "3fff::1",
  "::a00:1",
];

test("a public-only list refuses every private and special-purpose range, in every form, and still lets public addresses through", () => {
  const open = blockList([]);
  const publicOnly = blockList([], true);
  for (const address of PRIVATE) {
    expect(refused(publicOnly, address), address).toBe(true);
  }
  // Without the mode, private ranges stay reachable as before (sessions reach the LAN).
  for (const address of ["10.213.7.9", "192.168.213.7", "fd12:3456::1"]) expect(refused(open, address), address).toBe(false);
  for (const address of ["93.184.215.14", "1.1.1.1", "2606:2800:21f:cb07:6820:80da:af6b:8b2c", "2a00:1450:4007::64"])
    expect(refused(publicOnly, address), address).toBe(false);
  // Every range listed is refused at its first address: none is malformed or of the wrong family.
  for (const [net] of PUBLIC_ONLY) expect(refused(publicOnly, net), net).toBe(true);
  // The default list is in it too.
  expect(refused(publicOnly, "169.254.169.254")).toBe(true);
});

/** A fake `docker` for `openEgress`, in a folder removed after the test: the proxy listens on loopback. */
async function fakeDocker(): Promise<string> {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/egress-`);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(`${dir}/docker`, '#!/bin/sh\n[ "$1" = inspect ] && echo 127.0.0.1\nexit 0\n', { mode: 0o755 });
  return `${dir}/docker`;
}

/** The status line the loopback proxy answers a CONNECT to `target` with. */
async function connectStatus(target: string): Promise<string> {
  const { connect } = await import("node:net");
  return new Promise<string>((done) => {
    const s = connect(3128, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let out = "";
    s.on("data", (d) => (out += d.toString())).on("close", () => done(out.split("\r\n")[0]!));
  });
}

test("a CONNECT to a name resolving to a private address, or to a port but https's, is refused on a public-only route, not on another", async () => {
  const none = async () => [];
  for (const name of ["lan.test", "ula.test"]) {
    await expect(tunnelAddress(name, 443, none, true), name).resolves.toBe("403 Forbidden");
    await expect(tunnelAddress(name, 443, none), name).resolves.toEqual([{ address: NAMES[name], family: expect.any(Number) }]);
  }
  await expect(tunnelAddress("public.test", 443, none, true)).resolves.toEqual([{ address: NAMES["public.test"], family: expect.any(Number) }]);
  await expect(tunnelAddress("oracle.metadata.test", 443, none, true)).resolves.toBe("403 Forbidden");
  for (const port of [80, 22, 8443]) await expect(tunnelAddress("public.test", port, none, true), String(port)).resolves.toBe("403 Forbidden");
  await expect(tunnelAddress("public.test", 80, none)).resolves.toEqual([{ address: NAMES["public.test"], family: expect.any(Number) }]);
  await expect(tunnelAddress("public.test", 443, () => Promise.reject(new Error("no answer")), true)).resolves.toBe("502 Bad Gateway");
});

test("a public-only route's proxy answers 403 to a CONNECT to a private address or to a port but 443", async () => {
  // Docker's part (the network, the supervisor's address on it) faked: the proxy listens on loopback.
  const docker = await fakeDocker();
  const egress = await openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: async () => [], publicOnly: true, docker });
  try {
    expect(await connectStatus("lan.test:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(await connectStatus("public.test:80")).toBe("HTTP/1.1 403 Forbidden");
  } finally {
    await egress.close();
  }
});

test("a session's tool route opens `localhost` to its session's worker alone, and hands Playwright the proxy; another route refuses it", async () => {
  const { createServer, request } = await import("node:http");
  const docker = await fakeDocker();
  // The session's app, at the address the supervisor read for its worker.
  const app = createServer((req, res) => res.end(`app ${req.url}`));
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  onTestFinished(() => void app.close());
  const appPort = (app.address() as { port: number }).port;
  const get = (url: string, site?: string) =>
    new Promise<string>((done) => {
      const req = request({ host: "127.0.0.1", port: 3128, path: url, headers: site ? { "sec-fetch-site": site } : {} });
      req.once("response", (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString())).on("end", () => done(`${res.statusCode} ${text}`));
      });
      req.end();
    });
  const withApp = await openEgress({
    network: "n",
    owner: "t",
    keys: {},
    hostAddresses: async () => [],
    publicOnly: true,
    ownApp: async () => "127.0.0.1",
    docker,
  });
  try {
    expect(withApp.env.PLAYWRIGHT_MCP_PROXY_SERVER).toBe(withApp.origin);
    expect(withApp.env.PLAYWRIGHT_MCP_OUTPUT_MAX_SIZE).toBe(String(32 * 1024 * 1024));
    expect(await get(`http://localhost:${appPort}/page`, "none")).toBe(`200 app /page`);
    expect(await get(`http://localhost:${appPort}/page`, "cross-site")).toMatch(/^403 /);
    // Plain http elsewhere has no route still.
    expect(await get("http://public.test/", "none")).toBe("403 ");
  } finally {
    await withApp.close();
  }
  const without = await openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: async () => [], publicOnly: true, docker });
  try {
    expect(without.env.PLAYWRIGHT_MCP_PROXY_SERVER).toBeUndefined();
    expect(await get(`http://localhost:${appPort}/page`, "none")).toBe("403 ");
    // A tunnel to a loopback name is a loopback address like any other there.
    const { connect } = await import("node:net");
    const line = await new Promise<string>((done) => {
      const sock = connect(3128, "127.0.0.1", () => sock.write(`CONNECT localhost:${appPort} HTTP/1.1\r\n\r\n`));
      let out = "";
      sock.on("data", (d: Buffer) => (out += d.toString())).on("close", () => done(out.split("\r\n")[0]!));
    });
    expect(line).toBe("HTTP/1.1 403 Forbidden");
  } finally {
    await without.close();
  }
});

test("a route with no model key (a plugin's or a tool's worker) answers 403 to a model operation", async () => {
  const { createServer } = await import("node:http");
  const server = createServer(modelForwarder({}, new Set()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, { method: "POST", body: "{}" });
    expect(res.status).toBe(403);
  } finally {
    server.close();
  }
});

test("a worker's network has a small subnet of the runner's own range, another one when Docker says it is taken", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "dispand-network-"));
  try {
    // A docker client that refuses the first subnet as taken, and every network named `broken` for another reason.
    const docker = join(dir, "docker");
    const log = join(dir, "log");
    await writeFile(
      docker,
      `#!/bin/sh
echo "$*" >> ${log}
case "$*" in *broken) echo "Error response from daemon: no" >&2; exit 1 ;; esac
[ "$(wc -l < ${log})" -gt 1 ] || { echo "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space" >&2; exit 1; }
`,
      { mode: 0o755 },
    );
    await createNetwork(docker, ["--internal", "net"], { PATH: process.env.PATH });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const [, third, last] = /^network create --subnet 198\.19\.(\d+)\.(\d+)\/29 --internal net$/.exec(call)!.map(Number);
      expect(third).toBeLessThan(128);
      expect(last! % 8).toBe(0);
    }
    // Any other refusal isn't tried again.
    await expect(createNetwork(docker, ["broken"], { PATH: process.env.PATH })).rejects.toThrow("from daemon: no");
    expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Job's git route comes before the listener's other routes, a personal relay's too, and its worker's git is pointed at it", async () => {
  const docker = await fakeDocker();
  const git = (req: { url?: string }, res: { end(text: string): void }) => (req.url?.startsWith("/git/") ? (res.end("git"), true) : false);
  const egress = await openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: async () => [], relay: (_req, res) => res.end("relay"), git, docker });
  try {
    expect(egress.env.GIT_CONFIG_PARAMETERS).toContain(`'url.${egress.origin}/git/github.com/.insteadOf=https://github.com/'`);
    // The test's own listener on the loopback (a Semgrep SSRF false positive).
    // nosemgrep
    expect(await (await fetch(`${egress.origin}/git/github.com/acme/api.git/info/refs`)).text()).toBe("git");
    // The test's own listener on the loopback (a Semgrep SSRF false positive).
    // nosemgrep
    expect(await (await fetch(`${egress.origin}/v1/messages`)).text()).toBe("relay");
  } finally {
    await egress.close();
  }
  const without = await openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: async () => [], relay: (_req, res) => res.end("relay"), docker });
  try {
    expect(without.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  } finally {
    await without.close();
  }
});

test("a narrowing allows any host until it narrows, then a listed name on 443 alone, never an address, and never widens", () => {
  const n = new Narrowing();
  const told = vi.fn();
  const stop = n.onNarrow(told);
  expect(n.narrowed).toBe(false);
  expect(n.allows("example.com", 80)).toBe(true);
  n.narrow(["registry.npmjs.org", "pypi.org"]);
  expect(told).toHaveBeenCalledTimes(1);
  expect(n.narrowed).toBe(true);
  expect(n.allows("registry.npmjs.org", 443)).toBe(true);
  expect(n.allows("registry.npmjs.org", 80)).toBe(false);
  expect(n.allows("example.com", 443)).toBe(false);
  expect(n.allows("104.16.0.1", 443)).toBe(false);
  expect(n.allows("::1", 443)).toBe(false);
  // A second narrowing to other names keeps only those in both lists.
  n.narrow(["pypi.org", "example.com"]);
  expect(n.allows("pypi.org", 443)).toBe(true);
  expect(n.allows("example.com", 443)).toBe(false);
  expect(n.allows("registry.npmjs.org", 443)).toBe(false);
  stop();
  n.narrow([]);
  expect(told).toHaveBeenCalledTimes(2);
  expect(new Narrowing(["pypi.org"]).allows("example.com", 443)).toBe(false);
  expect(new Narrowing([]).narrowed).toBe(false);
});

test("a session's route looks a host up before its narrowing, and refuses it on the name after; its browser's route reaches its app alone", async () => {
  const docker = await fakeDocker();
  // `.invalid` names are never resolved: a 502 says the name was looked up, a 403 that it was refused before.
  const narrowing = new Narrowing();
  const egress = await openEgress({ network: "n", owner: "t", keys: {}, hostAddresses: async () => [], publicOnly: true, narrowing, docker });
  try {
    expect(await connectStatus("other.invalid:443")).toBe("HTTP/1.1 502 Bad Gateway");
    narrowing.narrow(["listed.invalid"]);
    expect(await connectStatus("listed.invalid:443")).toBe("HTTP/1.1 502 Bad Gateway");
    expect(await connectStatus("other.invalid:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(await connectStatus("listed.invalid:8443")).toBe("HTTP/1.1 403 Forbidden");
    expect(await connectStatus("192.0.2.1:443")).toBe("HTTP/1.1 403 Forbidden");
  } finally {
    await egress.close();
  }
  const browser = await openEgress({
    network: "n",
    owner: "t",
    keys: {},
    hostAddresses: async () => [],
    publicOnly: true,
    ownApp: async () => "127.0.0.1",
    narrowing,
    docker,
  });
  try {
    expect(await connectStatus("listed.invalid:443")).toBe("HTTP/1.1 403 Forbidden");
  } finally {
    await browser.close();
  }
});
