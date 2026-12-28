// A runner tool in a worker of its own (`sandbox.image`): Microsoft's Playwright MCP image, as the
// catalog's Browser entry runs it, on real gVisor in the supervisor image (CI's runner-sandbox job).
// Each boundary a hostile page could try: the runner's files and logins, the Docker socket, the
// model forwarder, the local network (names included), other sessions; and the refusal on runc.
import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { selfContainer } from "../../src/sandbox/egress.ts";
import { type SandboxedTool, serveToolInWorker } from "../../src/sandbox/plugins.ts";
import { Sandbox, TOOL_NEEDS_GVISOR } from "../../src/sandbox/worker.ts";
import { sandboxState, type SandboxState } from "./state.ts";

const RUNTIME = process.env.DISPAND_SANDBOX_RUNTIME;
const docker = (...args: string[]) => promisify(execFile)("docker", args);

/** `@playwright/mcp` 0.0.88's official image (amd64 and arm64), by digest. */
const BROWSER_IMAGE = "mcr.microsoft.com/playwright/mcp@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3";
/** As the catalog's entry starts it: the image's own entrypoint, an in-memory profile. */
const BROWSER: SandboxedTool = {
  command: "/usr/bin/tini",
  args: ["-s", "--", "node", "/app/cli.js", "--headless", "--browser", "chromium", "--no-sandbox", "--isolated"],
  sandbox: { image: BROWSER_IMAGE },
};

test("a runner tool with its own image is refused under runc", async () => {
  const sandbox = new Sandbox({ owner: `test-${process.pid}`, image: "w", runtime: "runc", stateDir: "/state", stateSource: "/state" });
  await expect(sandbox.toolWorker(BROWSER_IMAGE, "/state/cli/tool-x")).rejects.toThrow(TOOL_NEEDS_GVISOR);
});

const output = (child: ChildProcessWithoutNullStreams) =>
  new Promise<string>((done) => {
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("exit", () => done(out));
  });

/** From inside the worker, through its proxy: `connect <target> <status line>` for each target. */
const CONNECT_PROBE = `
const net = require("node:net");
const proxy = new URL(process.env.HTTPS_PROXY);
(async () => {
  for (const target of process.argv.slice(1)) await new Promise((done) => {
    const s = net.connect({ host: proxy.hostname, port: Number(proxy.port), timeout: 15000 });
    let answer = "";
    const end = (state) => { s.destroy(); console.log("connect " + target + " " + state); done(); };
    s.once("connect", () => s.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
    s.on("data", (d) => { answer += d; if (answer.includes("\\r\\n")) end(answer.split("\\r\\n")[0]); });
    s.once("timeout", () => end("timeout"));
    s.once("error", () => end("error"));
  });
})();`;

const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  ((result.content ?? []) as { type: string; text?: string }[])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");

describe.skipIf(!RUNTIME || !process.env.DISPAND_SANDBOX_STATE)(`the Browser runner tool in a worker of its own on ${RUNTIME}`, () => {
  let state: SandboxState;
  let sandbox: Sandbox;
  let config: string;
  const open: { close(): Promise<void> }[] = [];

  beforeAll(async () => {
    state = await sandboxState();
    // The runner has a model key: none of it may reach the tool's worker.
    sandbox = new Sandbox({
      image: process.env.DISPAND_SANDBOX_IMAGE ?? "",
      runtime: RUNTIME!,
      stateDir: state.stateDir,
      stateSource: state.stateSource,
      keys: { anthropic: "sk-runner-own-key-0123456789" },
    });
    await sandbox.sweep();
    // As the runner's start does.
    await sandbox.pull([BROWSER_IMAGE]);
    // The runner's own config and a CLI's login, which no tool may see or change.
    config = join(state.base, "config.json");
    await writeFile(config, '{"token":"runner-secret"}');
    await mkdir(join(state.base, ".claude"), { recursive: true });
    await writeFile(join(state.base, ".claude", ".credentials.json"), '{"token":"login"}');
  }, 900_000);
  afterAll(async () => {
    for (const o of open) await o.close().catch(() => undefined);
    await state.done();
  });

  /** One session's browser: its own worker, connected as the supervisor connects to a session's tools. */
  const browser = async (ownApp?: () => Promise<string | undefined>) => {
    const served = await serveToolInWorker(sandbox, BROWSER, join(state.base, "root"), ownApp);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: served.launch.command, args: served.launch.args, env: served.launch.env, cwd: served.launch.cwd, stderr: "ignore" }),
    );
    const name = served.launch.args[served.launch.args.indexOf("--name") + 1]!;
    const session = {
      client,
      name,
      scratch: served.launch.cwd,
      call: (tool: string, args: Record<string, unknown> = {}) => client.callTool({ name: tool, arguments: args }, { timeout: 90_000 }),
      close: async () => {
        await client.close().catch(() => undefined);
        await served.remove();
      },
    };
    open.push(session);
    return session;
  };

  test("lists the browser's actions and loads a public https page", async () => {
    const b = await browser();
    const names = (await b.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["browser_navigate", "browser_snapshot", "browser_take_screenshot", "browser_run_code_unsafe", "browser_file_upload"]),
    );
    expect(text(await b.call("browser_navigate", { url: "https://example.com/" }))).toContain("Example Domain");
  }, 240_000);

  test("holds no runner file or login, no Docker socket and no capability; a screenshot's path can't reach the runner's config", async () => {
    const hash = async () =>
      createHash("sha256")
        .update(await readFile(config))
        .digest("hex");
    const before = await hash();
    // A probe in a worker of the same image, under the same contract.
    const scratch = join(state.base, "root", "cli", "tool-probe");
    await mkdir(scratch, { recursive: true });
    const worker = await sandbox.toolWorker(BROWSER_IMAGE, scratch);
    const out = await output(
      worker.probe([
        "sh",
        "-c",
        `[ "$(id -u)" != 0 ] && echo pass:non-root
         [ "$(awk '/CapEff/{print $2}' /proc/self/status)" = 0000000000000000 ] && echo pass:no-capability
         touch /etc/.w 2>/dev/null || echo pass:read-only-image
         [ ! -e "${config}" ] && echo pass:no-runner-config
         [ ! -e "${join(state.base, ".claude")}" ] && echo pass:no-cli-login
         [ ! -e /var/run/docker.sock ] && echo pass:no-docker-socket
         [ "$(ls -A "${join(state.base, "root", "cli")}")" = tool-probe ] && echo pass:only-its-scratch
         touch "${scratch}/w" && echo pass:scratch-writable
         [ -z "$ANTHROPIC_BASE_URL$ANTHROPIC_API_KEY" ] && echo pass:no-model-route`,
      ]),
    );
    await worker.remove();
    for (const check of [
      "non-root",
      "no-capability",
      "read-only-image",
      "no-runner-config",
      "no-cli-login",
      "no-docker-socket",
      "only-its-scratch",
      "scratch-writable",
      "no-model-route",
    ])
      expect(out, out).toContain(`pass:${check}`);
    // The browser writes where it is told, inside its worker only.
    const b = await browser();
    await b.call("browser_navigate", { url: "https://example.com/" });
    await b.call("browser_take_screenshot", { type: "png", filename: relative(b.scratch, config) });
    await b.call("browser_take_screenshot", { type: "png", filename: config });
    expect(await hash()).toBe(before);
  }, 240_000);

  test("reaches no local network, by address or by a name resolving to one, nor plain http; the public internet only", async () => {
    const self = await selfContainer();
    const gateway = (await docker("inspect", "-f", "{{.NetworkSettings.Networks.bridge.Gateway}}", self)).stdout.trim();
    const hosts = (process.env.DISPAND_HOST_ADDRESSES ?? "").split(/[\s,]+/).filter(Boolean);
    const hostPort = process.env.DISPAND_TEST_HOST_PORT ?? "22";
    const privateName = process.env.DISPAND_TEST_PRIVATE_NAME;
    // Through the route itself: every private and special-purpose range, and a name pointing at one.
    const scratch = join(state.base, "root", "cli", "tool-route");
    await mkdir(scratch, { recursive: true });
    const worker = await sandbox.toolWorker(BROWSER_IMAGE, scratch);
    const refusedTargets = [
      "10.0.0.1:443",
      "172.16.0.1:443",
      "192.168.0.1:443",
      "100.64.0.1:443",
      "198.18.0.1:443",
      "[fd00::1]:443",
      "[::ffff:10.0.0.1]:443",
      "169.254.169.254:80",
      // https only: a public host on another port has no route either.
      "example.com:80",
      `${gateway}:${hostPort}`,
      ...hosts.map((h) => `${h}:${hostPort}`),
      ...(privateName ? [`${privateName}:443`] : []),
    ];
    const out = await output(worker.probe(["node", "-e", CONNECT_PROBE, ...refusedTargets, "example.com:443"]));
    await worker.remove();
    for (const target of refusedTargets) expect(out, out).toContain(`connect ${target} HTTP/1.1 403`);
    expect(out, out).toContain("connect example.com:443 HTTP/1.1 200");
    // And from the browser: a host service, a LAN name, plain http fail; a public https page loads.
    const b = await browser();
    for (const url of [
      `http://${gateway}:${hostPort}/`,
      ...hosts.map((h) => `https://${h}:${hostPort}/`),
      "https://10.0.0.1/",
      ...(privateName ? [`https://${privateName}/`] : []),
      "http://example.com/",
    ]) {
      const result = await b.call("browser_navigate", { url });
      expect(text(result), url).toMatch(/ERR_|Error/);
      expect(text(result), url).not.toContain("Example Domain");
    }
    // The same session still loads a public page, in a new tab: the last refusal's error page keeps reloading its own.
    await b.call("browser_tabs", { action: "new" });
    expect(text(await b.call("browser_navigate", { url: "https://example.com/" }))).toContain("Example Domain");
  }, 300_000);

  test("a page can't use the supervisor's model forwarder", async () => {
    const b = await browser();
    const network = b.name;
    const proxy = (await docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, await selfContainer())).stdout.trim();
    await b.call("browser_navigate", { url: "https://example.com/" });
    const result = text(
      await b.call("browser_evaluate", {
        function: `async () => { try { const r = await fetch("http://${proxy}:3128/anthropic/v1/messages", { method: "POST", body: "{}" }); return "status " + r.status; } catch { return "failed"; } }`,
      }),
    );
    expect(result, result).toMatch(/failed|status 403/);
  }, 240_000);

  test("sees no other session, and each worker is gone once its session ends", async () => {
    const [a, b] = [await browser(), await browser()];
    for (const s of [a, b]) await s.call("browser_navigate", { url: "https://example.com/" });
    await a.call("browser_evaluate", { function: "() => { document.cookie = 'who=session-a; max-age=3600'; return document.cookie; }" });
    expect(text(await a.call("browser_evaluate", { function: "() => document.cookie" }))).toContain("who=session-a");
    expect(text(await b.call("browser_evaluate", { function: "() => document.cookie" }))).not.toContain("session-a");
    for (const s of [a, b]) {
      await s.close();
      await expect(docker("container", "inspect", s.name)).rejects.toThrow();
    }
  }, 300_000);

  test("opens its own session's app at localhost, from the agent's navigation and the app itself, never from a public page nor another session's", async () => {
    // Two sessions' workers, each running an app on 8080; the first also one bound to its loopback alone.
    const APP = (name: string) => `
      const http = require("node:http"), crypto = require("node:crypto");
      let hits = 0;
      const s = http.createServer((q, r) => {
        if (q.url === "/secret") hits++;
        r.setHeader("content-type", "text/html");
        r.end(q.url === "/hits" ? "<title>hits " + hits + "</title>" : "<title>own app ${name}</title>own app ${name}");
      });
      s.on("upgrade", (q, sock) => {
        const accept = crypto.createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
      });
      s.listen(8080, "0.0.0.0");
      http.createServer((q, r) => r.end("loopback only")).listen(8081, "127.0.0.1");`;
    const session = async (name: string) => {
      const run = join(state.base, "apps", "runs", name);
      await mkdir(run, { recursive: true });
      const worker = await sandbox.worker(run, join(state.base, "apps", "cli", name));
      const app = worker.probe(["node", "-e", APP(name)]);
      open.push({ close: async () => (app.kill(), await worker.remove()) });
      return worker;
    };
    const [mine] = [await session("a"), await session("b")];
    const b = await browser(() => mine.address());
    /** Opens an address as the agent types it, and gives the page's own words (the result names a file for its snapshot). */
    const page = async (url: string) => {
      await b.call("browser_navigate", { url });
      return text(await b.call("browser_evaluate", { function: "() => document.title + ' ' + document.body.innerText" }));
    };
    const open8080 = async (path: string) => {
      // The app may still be starting.
      for (let i = 0; ; i++) {
        const words = await page(`http://localhost:8080${path}`);
        if (!words.includes("Nothing answers") || i === 15) return words;
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    expect(await open8080("/")).toContain("own app a");
    // From the app itself: its own requests, and its hot-reload WebSocket.
    const fromApp = text(
      await b.call("browser_evaluate", {
        function: `async () => [await fetch("/x").then((r) => "fetch " + r.status), await new Promise((d) => { const w = new WebSocket("ws://localhost:8080/ws"); w.onopen = () => d("ws open"); w.onerror = () => d("ws error"); })].join(", ")`,
      }),
    );
    expect(fromApp, fromApp).toContain("fetch 200, ws open");
    // A server bound to its worker's loopback alone can't be reached: the agent is told how to start it.
    expect(await page("http://localhost:8081/")).toContain("listening on 0.0.0.0");
    // A public page reaches nothing of it: requests, an image, a frame, a WebSocket, a navigation.
    await b.call("browser_tabs", { action: "new" });
    expect(text(await b.call("browser_navigate", { url: "https://example.com/" }))).toContain("Example Domain");
    const fromPublic = text(
      await b.call("browser_evaluate", {
        function: `async () => {
          const u = "http://localhost:8080/secret", out = [];
          out.push(await fetch(u).then((r) => "cors " + r.status).catch(() => "cors failed"));
          await fetch(u, { mode: "no-cors" }).catch(() => {});
          await new Promise((d) => { const i = new Image(); i.onload = i.onerror = d; i.src = u; });
          await new Promise((d) => { const f = document.createElement("iframe"); f.onload = d; f.src = u; document.body.append(f); setTimeout(d, 3000); });
          out.push(await new Promise((d) => { const w = new WebSocket("ws://localhost:8080/ws"); w.onopen = () => d("ws open"); w.onerror = () => d("ws error"); }));
          return out.join(", ");
        }`,
      }),
    );
    expect(fromPublic, fromPublic).toContain("ws error");
    expect(fromPublic, fromPublic).not.toContain("cors 200");
    await b.call("browser_evaluate", { function: `() => { location.href = "http://localhost:8080/secret"; }` }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2000));
    expect(await open8080("/hits")).toContain("hits 0");
  }, 300_000);
});
