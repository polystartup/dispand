import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { PAIR_CONFIRM_PROTOCOL, parseRunnerMessage, PROTOCOL_VERSION, type RunnerToServer } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { CodexCopies } from "./codex/standalone.ts";
import { ownStateDir } from "./config.ts";
import { ownCodex } from "./fixtures/npm-codex.ts";
import { PERSONAL_NEEDS_GVISOR } from "./sessions.ts";
import { sessionPluginsDir, unlock } from "./skills.ts";
import { controlSocket, serveControl } from "./subscriptions/control.ts";
import { claudeLoginPath } from "./subscriptions/supervisor.ts";

/** Where these tests make their folders: a runner refuses to keep its state in a temporary folder sessions may write to. */
const SCRATCH = "/var/tmp";

test("pair refuses a plain-http server that isn't loopback, before asking it anything", async () => {
  const err = await promisify(execFile)(process.execPath, ["src/main.ts", "pair", "--server", "http://dispand.lan", "--root", "/tmp/never-created"], {
    env: process.env,
  }).then(
    () => null,
    (e: { code: number; stderr: string }) => e,
  );
  expect(err?.code).toBe(1);
  expect(err?.stderr).toContain("https");
});

test.each([
  ["a root inside a project's .claude", (base: string) => ["--root", join(base, "project", ".claude")], {}],
  ["a missing CLAUDE_CONFIG_DIR", (base: string) => ["--root", join(base, "root")], { CLAUDE_CONFIG_DIR: "/nonexistent-claude-config" }],
  ["a missing CODEX_HOME", (base: string) => ["--root", join(base, "root")], { CODEX_HOME: "/nonexistent-codex-home" }],
  ["a root inside Codex's home", (base: string) => ["--root", join(base, "home", ".codex", "work")], {}],
])("pair checks everything locally before asking the server: %s", async (_name, rootArgs, env) => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "pair-")));
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runnerId: "r", token: "t" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const err = await promisify(execFile)(process.execPath, ["src/main.ts", "pair", "--config", join(base, "config"), "--server", url, ...rootArgs(base)], {
      env: { ...process.env, HOME: join(base, "home"), ...env },
    }).then(
      () => null,
      (e: { code: number }) => e,
    );
    expect(err?.code).toBe(1);
    expect(requests).toBe(0);
    await expect(stat(join(base, "config", "config.json"))).rejects.toThrow();
  } finally {
    server.close();
    await rm(base, { recursive: true, force: true });
  }
});

/**
 * A server that pairs as Dispand does: the request answers a code and a link, the collect waits once, then
 * shows the approval (`unasked`: one the runner may save with nobody to ask) and answers `paired` to the
 * runner's answer (or the status given, at once).
 */
async function pairingServer(paired: { status: number; body?: unknown }, unasked = true) {
  const bodies: Record<string, unknown[]> = {};
  let collects = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    (bodies[req.url!] ??= []).push(JSON.parse(body));
    if (req.url === "/runner/pair")
      return res
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ code: "ABCD-EFGH", url: "https://dispand.test/pair?code=ABCD-EFGH" }));
    if (collects++ === 0) return res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ status: "pending" }));
    const approver = { name: "Pat", email: "pat@example.com" };
    if (collects === 2 && paired.status === 200)
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "approved", runnerId: "r", approver, workspace: "Main", unasked }));
    res.writeHead(paired.status, { "content-type": "application/json" }).end(JSON.stringify(paired.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, bodies, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("a valid pairing shows the approval link, collects with its own secret, and saves the config and token only once approved and confirmed", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "pair-")));
  const image = "ghcr.io/polystartup/dispand-runner:sha-0123456";
  const { server, bodies, url } = await pairingServer({ status: 200, body: { runnerId: "r", token: "secret", image, enrollmentChallenge: "chal" } }, false);
  try {
    // A re-pair keeps what the machine's owner set by hand.
    const mcpServers = { echo: { command: "echo-mcp", args: ["--stdio"] } };
    const allowedPlugins = [{ name: "law", digest: `sha256:${"a".repeat(64)}`, entry: { command: "./server" } }];
    await mkdir(join(base, "config"));
    await writeFile(
      join(base, "config", "config.json"),
      JSON.stringify({ server: url, roots: [join(base, "old")], allowBypass: true, mcpServers, allowedPlugins }),
    );
    // Confirmed on stdin (`DISPAND_PAIR_CONFIRM=1`), as a caller that relays the operator's terminal does.
    const pairing = promisify(execFile)(
      process.execPath,
      ["src/main.ts", "pair", "--config", join(base, "config"), "--server", url, "--root", join(base, "root")],
      {
        env: {
          ...process.env,
          HOME: join(base, "home"),
          CLAUDE_CONFIG_DIR: "",
          DISPAND_MACHINE_NAME: "build-box",
          DISPAND_PAIR_APPROVER: "",
          DISPAND_PAIR_CONFIRM: "1",
        },
      },
    );
    pairing.child.stdin!.end("y\n");
    const { stdout } = await pairing;
    expect(stdout).toContain("Approved by: Pat\nEmail: pat@example.com\nWorkspace: Main\nSave this pairing? [y/N]\n");
    // The link is built from --server, never from the server's `url`.
    expect(stdout).toContain(`open ${url}/pair?code=ABCD-EFGH`);
    const [asked] = bodies["/runner/pair"] as { secret: string; machine: Record<string, string> }[];
    expect(asked!.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(asked!.machine).toMatchObject({ name: "build-box", os: expect.any(String), arch: expect.any(String), version: expect.any(String) });
    // Only the secret, never shown, collects: three times here, the first time still pending, the last with the answer.
    const collect = { secret: asked!.secret, protocol: PAIR_CONFIRM_PROTOCOL };
    expect(bodies["/runner/pair-collect"]).toEqual([collect, collect, { ...collect, answer: { runnerId: "r", accept: true } }]);
    expect(stdout).not.toContain(asked!.secret);
    // One file holds both: written at once, mode 0600.
    expect(JSON.parse(await readFile(join(base, "config", "config.json"), "utf8"))).toMatchObject({
      server: url,
      roots: [join(base, "root")],
      token: "secret",
      allowBypass: true,
      mcpServers,
      allowedPlugins,
    });
    expect(((await stat(join(base, "config", "config.json"))).mode & 0o777).toString(8)).toBe("600");
    // What the server named: its runner image, and the approver's enrollment challenge for `enroll`, kept private.
    expect(await readFile(join(base, "config", "image"), "utf8")).toBe(`${image}\n`);
    expect(await readFile(join(base, "config", "enrollment-challenge"), "utf8")).toBe("chal");
    expect(((await stat(join(base, "config", "enrollment-challenge"))).mode & 0o777).toString(8)).toBe("600");
    expect((await readdir(join(base, "config"))).sort()).toEqual(["config.json", "enrollment-challenge", "image"]);
  } finally {
    server.close();
    await rm(base, { recursive: true, force: true });
  }
});

test.each([
  [403, "refused"],
  [401, "expired"],
])("a pairing answered %i writes no config and says it was %s", async (status, said) => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "pair-")));
  const { server, url } = await pairingServer({ status });
  try {
    const err = await promisify(execFile)(
      process.execPath,
      ["src/main.ts", "pair", "--config", join(base, "config"), "--server", url, "--root", join(base, "root")],
      {
        env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "" },
      },
    ).then(
      () => null,
      (e: { code: number; stderr: string }) => e,
    );
    expect(err?.code).toBe(1);
    expect(err?.stderr).toContain(said);
    await expect(stat(join(base, "config", "config.json"))).rejects.toThrow();
  } finally {
    server.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("run reports installed CLIs and launches a Codex installed after startup on refresh", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "hello-")));
  const bin = join(base, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "claude"), "#!/bin/sh\necho '2.1.300 (Claude Code)'\n");
  await chmod(join(bin, "claude"), 0o755);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const server = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  await mkdir(join(base, "config"));
  // Listed from the home folder.
  await mkdir(join(base, "home"));
  const mcpServers = { echo: { command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] } };
  await writeFile(join(base, "config", "config.json"), JSON.stringify({ server, roots: [join(base, "root")], token: "tok", runnerId: "r", mcpServers }));
  const received: string[] = [];
  const hello = new Promise<{ protocol: unknown; raw: string }>((resolve) =>
    wss.once("connection", (ws, req) => {
      ws.once("message", (data) => {
        resolve({ protocol: req.headers["dispand-protocol"], raw: String(data) });
        ws.on("message", (more) => received.push(String(more)));
        for (const tool of ["echo", "missing"]) ws.send(JSON.stringify({ type: "tool.discover", requestId: `req_${tool}`, tool }));
      });
    }),
  );
  const runner = spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", join(base, "config")], {
    cwd: base,
    env: {
      ...process.env,
      HOME: join(base, "home"),
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      PATH: "bin",
      FAKE_CODEX_ACCOUNT: JSON.stringify({ account: null, requiresOpenaiAuth: true, workspaceRouting: null }),
    },
    stdio: "ignore",
  });
  try {
    const { protocol, raw } = await hello;
    expect(protocol).toBe(String(PROTOCOL_VERSION));
    expect(parseRunnerMessage(raw)).toMatchObject({
      type: "hello",
      clis: { claude: "2.1.300" },
      tools: ["echo"],
      lastSeq: 0,
    });
    // Only the machine's own servers are listed.
    const discovered = () => received.map((r) => parseRunnerMessage(r)).filter((m) => m.type === "tool.discovered");
    await vi.waitFor(() => expect(discovered()).toHaveLength(2), { timeout: 15_000 });
    expect(discovered().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { type: "tool.discovered", requestId: "req_echo", actions: [expect.objectContaining({ name: "echo" })] },
      { type: "tool.discovered", requestId: "req_missing", error: "this runner has no MCP server missing in its config" },
    ]);
    await rm(join(bin, "claude"));
    await writeFile(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${resolve("src/fixtures/fake-codex.ts")}" "$@"\n`);
    await chmod(join(bin, "codex"), 0o755);
    const [ws] = wss.clients;
    ws!.send(JSON.stringify({ type: "clis.request", requestId: "req_clis" }));
    const replied = () => received.map((r) => parseRunnerMessage(r)).filter((m) => m.type === "clis.replied");
    await vi.waitFor(() => expect(replied()).toHaveLength(1), { timeout: 15_000 });
    expect(replied()[0]).toEqual({
      type: "clis.replied",
      requestId: "req_clis",
      clis: { codex: { version: "0.166.0", signedIn: false } },
    });
    ws!.send(
      JSON.stringify({
        type: "session.start",
        n: 1,
        start: {
          sessionId: "s1",
          harness: "codex",
          cwd: { mode: "per-run", runKey: "r1" },
          systemPrompt: "",
          prompt: "hello",
          expectedOutputs: [],
          interactive: false,
          permissionMode: "default",
          skills: [],
          mcpServers: [],
        },
      }),
    );
    await vi.waitFor(
      () =>
        expect(received.map(parseRunnerMessage)).toContainEqual(
          expect.objectContaining({
            type: "event",
            sessionId: "s1",
            event: expect.objectContaining({ type: "cli-session" }),
          }),
        ),
      { timeout: 15_000 },
    );
    // The bare install runs no personal action: a start carrying a grant is refused, not run on the machine's own login, and a grant's end finds no grant to end.
    ws!.send(JSON.stringify({ type: "grant.end", grantId: "g1" }));
    ws!.send(
      JSON.stringify({
        type: "session.start",
        n: 1,
        start: {
          sessionId: "s2",
          harness: "codex",
          cwd: { mode: "per-run", runKey: "r2" },
          grant: { id: "g1", enrollmentId: "e1", ttlMs: 60_000 },
          systemPrompt: "",
          prompt: "hello",
          expectedOutputs: [],
          interactive: false,
          permissionMode: "default",
          skills: [],
          mcpServers: [],
        },
      }),
    );
    await vi.waitFor(
      () =>
        expect(received.map(parseRunnerMessage)).toContainEqual(
          expect.objectContaining({
            type: "event",
            sessionId: "s2",
            event: { type: "error", message: PERSONAL_NEEDS_GVISOR },
          }),
        ),
      { timeout: 15_000 },
    );
    expect(received.map(parseRunnerMessage)).not.toContainEqual(
      expect.objectContaining({ sessionId: "s2", event: expect.objectContaining({ type: "cli-session" }) }),
    );
  } finally {
    runner.kill("SIGTERM");
    await new Promise((resolve) => runner.once("exit", resolve));
    wss.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a runner counts its old run folders at its start and removes none then; the commands that rewrite its config never turn cleanup on", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "sweep-")));
  const configDir = join(base, "config");
  const [old, state] = [join(base, "root", "runs", "old"), join(configDir, "state", "r")];
  const env = { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", XDG_STATE_HOME: "", DISPAND_MODEL_KEY: "sk-x" };
  // Nothing listens there: the sweep doesn't wait for Dispand.
  const config = { server: "http://127.0.0.1:9", roots: [join(base, "root")], token: "tok", runnerId: "r" };
  const path = join(configDir, "config.json");
  /** Runs a runner until it says `line` and `done` passes. */
  const runUntil = async (line: string, done = () => {}) => {
    const runner = spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", configDir], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (d) => (out += String(d)));
    try {
      await vi.waitFor(() => (expect(out).toContain(line), done()), { timeout: 15_000 });
    } finally {
      runner.kill("SIGTERM");
      await new Promise((exited) => runner.once("exit", exited));
    }
  };
  try {
    for (const dir of [old, state, join(base, "home")]) await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify(config));
    await writeFile(join(state, "last-use.json"), JSON.stringify({ runs: { old: Date.now() - 100 * 24 * 60 * 60 * 1000 } }));
    // An update brings the new code to a config from before it.
    for (const command of [["native-plugins"], ["model-key", "anthropic"]])
      await promisify(execFile)(process.execPath, ["src/main.ts", ...command.slice(0, 1), "--config", configDir, ...command.slice(1)], { env });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...config,
      allowBypass: false,
      pluginTargets: "managed",
      modelKeys: { anthropic: "sk-x" },
    });
    await writeFile(path, JSON.stringify(config));
    await runUntil("Cleanup is off: 1 run folder (0.0 MB) was last used more than 90 days ago.");
    expect(existsSync(old)).toBe(true);
    await writeFile(path, JSON.stringify({ ...config, keepRunsDays: 90 }));
    // Dated by that sweep.
    await mkdir(join(base, "root", "runs", "unseen"));
    await runUntil("connecting to", () => expect(readFileSync(join(state, "last-use.json"), "utf8")).toContain("unseen"));
    expect(existsSync(old)).toBe(true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a runner starting with its clock behind, and no last use on record, reads that from its state files before it rewrites one", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "behind-")));
  const configDir = join(base, "config");
  const state = join(configDir, "state", "r");
  const env = { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", XDG_STATE_HOME: "" };
  // The newest state file, which the connection rewrites as it is made, is from 10 days after this machine's clock.
  const written = new Date((Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60) * 1000);
  const backlog = join(state, "backlog.jsonl");
  let runner: ReturnType<typeof spawn> | undefined;
  try {
    for (const dir of [state, join(base, "home"), join(base, "root", "runs", "run_a")]) await mkdir(dir, { recursive: true });
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({ server: "http://127.0.0.1:9", roots: [join(base, "root")], token: "tok", runnerId: "r", keepRunsDays: 5 }),
    );
    await writeFile(backlog, "");
    await utimes(backlog, written, written);
    runner = spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", configDir], { env, stdio: "ignore" });
    await vi.waitFor(() => expect(existsSync(join(state, "last-use.json"))).toBe(true), { timeout: 15_000 });
    expect((await stat(backlog)).mtimeMs).toBeLessThan(written.getTime());
    // Not dated by the wrong clock.
    expect(JSON.parse(await readFile(join(state, "last-use.json"), "utf8"))).toEqual({ runs: {}, open: ["run_a"], newest: written.getTime() });
  } finally {
    if (runner) {
      runner.kill("SIGTERM");
      await new Promise((exited) => runner!.once("exit", exited));
    }
    await rm(base, { recursive: true, force: true });
  }
});

test("a runner reports its disk after each hello and after its sweep, with what its run folders hold", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "disk-")));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((done) => wss.once("listening", done));
  /** What each connection received. */
  const connections: RunnerToServer[][] = [];
  wss.on("connection", (ws) => {
    const received: RunnerToServer[] = [];
    connections.push(received);
    ws.on("message", (data) => {
      received.push(parseRunnerMessage(String(data)));
      // Swept and told: its next connection is told again.
      if (connections.length === 1 && received.some((m) => m.type === "runner.disk" && m.runsBytes === 5)) ws.close();
    });
  });
  await mkdir(join(base, "root", "runs", "one"), { recursive: true });
  await writeFile(join(base, "root", "runs", "one", "a.txt"), "12345");
  for (const dir of ["home", "config"]) await mkdir(join(base, dir));
  const server = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  await writeFile(join(base, "config", "config.json"), JSON.stringify({ server, roots: [join(base, "root")], token: "tok", runnerId: "r", keepRunsDays: 30 }));
  const runner = spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", join(base, "config")], {
    env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", XDG_STATE_HOME: "" },
    stdio: "ignore",
  });
  try {
    const disk = { type: "runner.disk", freeBytes: expect.any(Number), totalBytes: expect.any(Number), runsBytes: 5, keepRunsDays: 30 };
    await vi.waitFor(() => expect(connections[1]).toEqual([expect.objectContaining({ type: "hello" }), disk]), { timeout: 15_000 });
    expect(connections[0]![0]).toMatchObject({ type: "hello" });
    expect(connections[0]).toContainEqual(disk);
    expect(JSON.stringify(connections.flat().filter((m) => m.type === "runner.disk"))).not.toContain(base);
  } finally {
    runner.kill("SIGTERM");
    await new Promise((done) => runner.once("exit", done));
    wss.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a runner starting leaves the files of another runner of the same user alone, and clears its own", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "two-runners-")));
  await mkdir(join(base, "bin"));
  await mkdir(join(base, "home"));
  const { launcher } = await ownCodex(join(base, "home", ".codex"), "1.0.0", "codex");
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const server = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const state = join(base, "state", "dispand-runner");
  /** Every file a session's start would have left for `name`, as it names them itself. */
  const left = async (name: string) => {
    const own = ownStateDir(state, join(base, name));
    const copies = new CodexCopies(join(own, "codex"));
    const program = await copies.use(launcher, [join(base, "home", ".codex")]);
    const skill = join(sessionPluginsDir(own, "s1"), "hello", "SKILL.md");
    const native = join(own, "native-plugins", "digest", "plugin.json");
    for (const file of [skill, native]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "");
    }
    return [program.path, skill, native];
  };
  const exist = (files: string[]) =>
    Promise.all(
      files.map((file) =>
        stat(file)
          .then(() => true)
          .catch(() => false),
      ),
    );
  const runners: ReturnType<typeof spawn>[] = [];
  try {
    for (const name of ["one", "two"]) {
      await mkdir(join(base, name));
      await writeFile(join(base, name, "config.json"), JSON.stringify({ server, roots: [join(base, `root-${name}`)], token: "tok", runnerId: name }));
    }
    const [one, two] = [await left("one"), await left("two")];
    const connected = new Promise((resolve) => wss.once("connection", (ws) => ws.once("message", resolve)));
    runners.push(
      spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", join(base, "two")], {
        cwd: base,
        env: {
          ...process.env,
          HOME: join(base, "home"),
          XDG_STATE_HOME: join(base, "state"),
          CLAUDE_CONFIG_DIR: "",
          CODEX_HOME: "",
          PATH: "bin",
        },
        stdio: "ignore",
      }),
    );
    await connected;
    expect(await exist(one)).toEqual([true, true, true]);
    expect(await exist(two)).toEqual([false, false, false]);
  } finally {
    for (const runner of runners) {
      runner.kill("SIGTERM");
      await new Promise((resolve) => runner.once("exit", resolve));
    }
    wss.close();
    await unlock(base);
    await rm(base, { recursive: true, force: true });
  }
});

test("the bare install reports no subscription and refuses `enroll`: personal subscriptions run only under gVisor", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "enroll-")));
  const bin = join(base, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${resolve("src/fixtures/fake-codex.ts")}" "$@"\n`);
  await chmod(join(bin, "codex"), 0o755);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const server = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  await mkdir(join(base, "home"));
  // Signed in on the supervisor's own store, not Codex's default home.
  await mkdir(join(base, "config", "subscriptions", "codex"), { recursive: true });
  await writeFile(join(base, "config", "subscriptions", "codex", "auth.json"), '{"tokens":{"access_token":"tok-SENTINEL"}}');
  await writeFile(
    join(base, "sessions.json"),
    JSON.stringify({
      activeSessionId: "s1",
      sessions: [
        {
          sessionId: "s1",
          userId: "user-1",
          selectedWorkspaceAccountId: "acct-1",
          email: null,
          displayName: null,
          imageUrl: null,
          lastUsedAt: 1,
          isActive: true,
          workspaces: [],
        },
      ],
    }),
  );
  await writeFile(join(base, "config", "config.json"), JSON.stringify({ server, roots: [join(base, "root")], token: "tok", runnerId: "r" }));
  const received: string[] = [];
  const hello = new Promise<string>((resolve) =>
    wss.once("connection", (ws) => {
      ws.once("message", (data) => {
        resolve(String(data));
        ws.on("message", (more) => {
          received.push(String(more));
          const msg = parseRunnerMessage(String(more));
          if (msg.type === "subscription.enroll") ws.send(JSON.stringify({ type: "subscription.enrolled", askId: msg.askId, enrollmentId: "enr_1" }));
        });
      });
    }),
  );
  const env = {
    ...process.env,
    HOME: join(base, "home"),
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    PATH: "bin",
    FAKE_CODEX_ACCOUNT: JSON.stringify({
      account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null },
      requiresOpenaiAuth: true,
      workspaceRouting: null,
    }),
    FAKE_CODEX_SESSIONS: join(base, "sessions.json"),
  };
  const runner = spawn(process.execPath, [resolve("src/main.ts"), "run", "--config", join(base, "config")], { cwd: base, env, stdio: "ignore" });
  try {
    const raw = await hello;
    expect(parseRunnerMessage(raw)).toMatchObject({ type: "hello" });
    expect(parseRunnerMessage(raw)).not.toHaveProperty("clis.subscriptions");
    expect(raw).not.toContain("tok-SENTINEL");
    const challenge = "Ab3_".repeat(8);
    const refused = await promisify(execFile)(process.execPath, [resolve("src/main.ts"), "enroll", "--config", join(base, "config"), "codex"], {
      cwd: base,
      env: { ...env, DISPAND_ENROLLMENT_CHALLENGE: challenge },
    }).then(
      () => "",
      (err: { stderr: string }) => err.stderr,
    );
    expect(refused).toContain("only in the container runner under gVisor");
    // The challenge pairing stored stays when it never reached Dispand, to try again (it goes once Dispand answers it: `spent`).
    await writeFile(join(base, "config", "enrollment-challenge"), challenge, { mode: 0o600 });
    const storedRefused = await promisify(execFile)(process.execPath, [resolve("src/main.ts"), "enroll", "--config", join(base, "config"), "codex"], {
      cwd: base,
      env,
    }).then(
      () => "",
      (err: { stderr: string }) => err.stderr,
    );
    expect(storedRefused).toContain("only in the container runner under gVisor");
    expect(existsSync(join(base, "config", "enrollment-challenge"))).toBe(true);
    expect(received.map((r) => parseRunnerMessage(r).type)).not.toContain("subscription.enroll");
  } finally {
    runner.kill("SIGTERM");
    await new Promise((resolve) => runner.once("exit", resolve));
    wss.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a container runner waiting for room to probe gVisor says so, and stops at once when told to", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "full-")));
  try {
    const bin = join(base, "bin");
    for (const dir of [bin, join(base, "config"), join(base, "root")]) await mkdir(dir);
    await writeFile(join(base, "config", "config.json"), JSON.stringify({ server: "http://127.0.0.1:1", token: "t", roots: [join(base, "root")] }));
    await writeFile(join(bin, "docker"), `#!/bin/sh\n[ "$1" != run ] || { echo "no space left on device" >&2; exit 125; }\necho '{"runsc":{}}'\n`);
    await chmod(join(bin, "docker"), 0o755);
    const runner = spawn(process.execPath, ["src/main.ts", "run", "--config", join(base, "config")], {
      env: { PATH: bin, HOME: base, DISPAND_WORKER_IMAGE: `worker@sha256:${"0".repeat(64)}` },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = new Promise((done) => runner.once("exit", done));
    let log = "";
    runner.stderr.on("data", (d: Buffer) => (log += d.toString()));
    await vi.waitFor(() => expect(log).toContain("no room to start a worker under gVisor"), { timeout: 25_000 }).finally(() => runner.kill("SIGTERM"));
    // Its own exit, not the signal's: as PID 1 in its container, nothing else would end it.
    expect(await exited).toBe(0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("native-plugins opts in locally while preserving pairing and machine restrictions", async () => {
  const base = await mkdtemp(join(SCRATCH, "native-opt-in-"));
  try {
    const dir = join(base, "config");
    await mkdir(dir);
    const path = join(dir, "config.json");
    const config = {
      server: "http://127.0.0.1:9",
      roots: [join(base, "work")],
      token: "kept-token",
      runnerId: "kept-runner",
      allowBypass: false,
      mcpServers: { echo: { command: "echo-mcp" } },
    };
    await writeFile(path, JSON.stringify(config));
    await promisify(execFile)(process.execPath, ["src/main.ts", "native-plugins", "--config", dir]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...config, pluginTargets: "managed" });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("model-key takes the key from its variable, else from stdin; an empty variable removes it", async () => {
  const base = await mkdtemp(join(SCRATCH, "model-key-"));
  try {
    const dir = join(base, "config");
    await mkdir(dir);
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ server: "http://127.0.0.1:9", roots: [join(base, "work")], token: "t", runnerId: "r" }));
    const modelKey = (env: Record<string, string>, stdin = "") =>
      new Promise<number | null>((done) => {
        const child = spawn(process.execPath, ["src/main.ts", "model-key", "--config", dir, "anthropic"], {
          env: { ...process.env, DISPAND_MODEL_KEY: undefined, ...env },
        });
        child.stdin.end(stdin);
        child.once("exit", done);
      });
    const keys = async () => (JSON.parse(await readFile(path, "utf8")) as { modelKeys?: Record<string, string> }).modelKeys;
    expect(await modelKey({ DISPAND_MODEL_KEY: " sk-from-env " })).toBe(0);
    expect(await keys()).toEqual({ anthropic: "sk-from-env" });
    expect(await modelKey({}, "sk-typed\n")).toBe(0);
    expect(await keys()).toEqual({ anthropic: "sk-typed" });
    // Set but empty: nothing is asked, the key goes.
    expect(await modelKey({ DISPAND_MODEL_KEY: "" }, "sk-never-read\n")).toBe(0);
    expect(await keys()).toEqual({});
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

/** Runs `sign-in claude-code` in a fresh config folder typing `stdin`: its exit code, what it said, and the login it stored. */
async function claudeSignIn(stdin: string, before?: (dir: string) => Promise<void>) {
  const base = await mkdtemp(join(SCRATCH, "sign-in-"));
  try {
    const dir = join(base, "config");
    await mkdir(dir);
    await before?.(dir);
    const child = spawn(process.execPath, ["src/main.ts", "sign-in", "claude-code", "--config", dir], {
      env: { ...process.env, DISPAND_CLAUDE_TOKEN: undefined },
    });
    let said = "";
    child.stdout.on("data", (d: Buffer) => (said += d.toString()));
    child.stderr.on("data", (d: Buffer) => (said += d.toString()));
    child.stdin.end(stdin);
    const code = await new Promise<number | null>((done) => child.once("exit", done));
    const stored = existsSync(claudeLoginPath(dir)) ? (JSON.parse(await readFile(claudeLoginPath(dir), "utf8")) as { token: string }).token : undefined;
    return { code, said, stored };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("sign-in claude-code stores only a setup token, and says what to do with the browser's one-time code", async () => {
  const code = await claudeSignIn("Xy12-ab_C#state-9Zq\n");
  expect(code).toMatchObject({ code: 1, stored: undefined });
  expect(code.said).toContain("one-time code from the browser: paste it into `claude setup-token`");
  expect(await claudeSignIn("not-a-token\n")).toMatchObject({ code: 1, stored: undefined });
  expect(await claudeSignIn("sk-ant-oat01-abc_DEF-123\n")).toMatchObject({ code: 0, stored: "sk-ant-oat01-abc_DEF-123" });
});

test("a secret typed without a final newline is read as it is, never left unsettled", async () => {
  const signedIn = await claudeSignIn("sk-ant-oat01-no-newline");
  expect(signedIn).toMatchObject({ code: 0, stored: "sk-ant-oat01-no-newline" });
  expect(signedIn.said).not.toContain("unsettled");
});

test("a new sign-in asks the running runner to tell Dispand at once", async () => {
  const asks: unknown[] = [];
  const servers: { close(): void }[] = [];
  const { code } = await claudeSignIn("sk-ant-oat01-told\n", async (dir) => {
    servers.push(await serveControl(controlSocket(dir), async (ask) => (asks.push(ask), { ok: true, message: "told" })));
  });
  for (const s of servers) s.close();
  expect(code).toBe(0);
  expect(asks).toEqual([{ kind: "report", harness: "claude-code", challenge: "" }]);
});

const SETUP_TOKEN = `sk-ant-oat01-${"Ab1_-".repeat(18)}xyzAA`;

/**
 * Runs `sign-in claude-code` on a pseudo-terminal of 80 columns (util-linux `script`), with a fake `claude` whose
 * `setup-token` shows a link, asks for the browser's code, then prints the token broken over two lines as Claude
 * Code does on a narrow terminal. `typed` answers its prompt, or the command's own when `piped` sends its stdout to a
 * pipe. What the terminal showed, the exit code, the stored login and what the store holds after.
 */
async function claudeSignInOnTerminal(typed: string, before?: (dir: string) => Promise<void>, piped = false) {
  const base = await realpath(await mkdtemp(join(SCRATCH, "setup-token-")));
  try {
    const dir = join(base, "config");
    const bin = join(base, "bin");
    await mkdir(dir);
    await mkdir(bin);
    await before?.(dir);
    const screen = [
      "\\033[2GUse\\033[6Gthe\\033[10Gurl\\033[14Gbelow",
      "\\033]8;id=a;https://claude.ai/oauth/authorize?code=true\\007https://claude.ai/oauth/authorize?code=true\\033]8;;\\007",
      "\\033[2GPaste\\033[8Gcode\\033[13Ghere\\033[18Gif\\033[21Gprompted > ",
    ].join("\\r\\r\\n");
    const token = [
      "\\033[2GYour\\033[7GOAuth\\033[13Gtoken\\033[19G(valid\\033[26Gfor\\033[30G1\\033[32Gyear):",
      "",
      `\\033[2G${SETUP_TOKEN.slice(0, 78)}`,
      `\\033[2G${SETUP_TOKEN.slice(78)}`,
      "",
      "\\033[2GStore\\033[8Gthis\\033[13Gtoken\\033[19Gsecurely.",
    ].join("\\r\\r\\n");
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh\n[ "$1" = setup-token ] && [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || exit 2\ntouch "$CLAUDE_CONFIG_DIR/kept"\nprintf '${screen}'\nread code\n[ "$code" = "good#code" ] || exit 1\nprintf '\\r\\r\\n${token}\\r\\r\\n'\n`,
    );
    await chmod(join(bin, "claude"), 0o755);
    const signIn = `'${process.execPath}' src/main.ts sign-in claude-code --config '${dir}'`;
    // Piped: the runner's own exit status, not cat's.
    const command = `stty cols 80 rows 24; ${piped ? `{ ${signIn}; echo $? > '${base}/exit'; } | cat; exit "$(cat '${base}/exit')"` : signIn}`;
    const child = spawn("script", ["-q", "-e", "-c", command, "/dev/null"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISPAND_CLAUDE_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: "outer" },
    });
    let shown = "";
    child.stdout.on("data", (d: Buffer) => {
      shown += d.toString();
      if (!/prompted > |setup-token`: /.test(shown) || !typed) return;
      child.stdin.write(typed);
      typed = "";
    });
    const code = await new Promise<number | null>((done) => child.once("exit", done));
    const stored = existsSync(claudeLoginPath(dir)) ? (JSON.parse(await readFile(claudeLoginPath(dir), "utf8")) as { token: string }).token : undefined;
    return { code, shown, stored, store: await readdir(join(dir, "subscriptions"), { recursive: true }).catch(() => []) };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux")(
  "on a terminal, sign-in claude-code shows Claude's own sign-in and stores the token it prints, with nothing to copy",
  async () => {
    const signedIn = await claudeSignInOnTerminal("good#code\r");
    expect(signedIn).toMatchObject({ code: 0, stored: SETUP_TOKEN });
    expect(signedIn.shown).toContain("https://claude.ai/oauth/authorize?code=true");
    expect(signedIn.shown).toContain("Signed in to Claude Code on this runner. Next, in Dispand, open Harnesses, then Runners, then this runner");
    // Its own config folder is gone: the store holds the login alone.
    expect(signedIn.store.sort()).toEqual(["claude-code", join("claude-code", "token.json")]);
  },
);

test.skipIf(process.platform !== "linux")(
  "with its output going to a pipe, sign-in claude-code asks for a token: Claude's screen would carry it there",
  async () => {
    const piped = await claudeSignInOnTerminal("sk-ant-oat01-pasted\r", undefined, true);
    expect(piped).toMatchObject({ code: 0, stored: "sk-ant-oat01-pasted" });
    expect(piped.shown).toContain("Token from `claude setup-token`: ");
    expect(piped.shown).not.toContain("https://claude.ai/oauth/authorize");
  },
);

test.skipIf(process.platform !== "linux")("a sign-in cancelled on the terminal stores nothing and says how to start again", async () => {
  const cancelled = await claudeSignInOnTerminal("\x04\r");
  expect(cancelled).toMatchObject({ code: 1, stored: undefined, store: [] });
  expect(cancelled.shown).toContain("Not signed in: the sign-in stopped before Claude gave a token. Run `dispand-runner sign-in claude-code` to start again.");
});

test.skipIf(process.platform !== "linux")("a sign-in goes straight on to enrolling with the challenge the pairing carried", async () => {
  const asks: unknown[] = [];
  const servers: { close(): void }[] = [];
  const challenge = "Ab3_".repeat(8);
  const { code, shown } = await claudeSignInOnTerminal("good#code\r", async (dir) => {
    await writeFile(join(dir, "enrollment-challenge"), challenge, { mode: 0o600 });
    servers.push(await serveControl(controlSocket(dir), async (ask) => (asks.push(ask), { ok: true, message: "Enrolled: bound." })));
  });
  for (const s of servers) s.close();
  expect(code).toBe(0);
  expect(asks).toEqual([
    { kind: "report", harness: "claude-code", challenge: "" },
    { harness: "claude-code", challenge },
  ]);
  expect(shown).toContain("Enrolling it with the challenge from the pairing");
  expect(shown).toContain("Enrolled: bound.");
});

test("enroll says to sign in first, and where the challenge comes from, instead of its usage", async () => {
  const base = await mkdtemp(join(SCRATCH, "enroll-"));
  const enroll = (env: NodeJS.ProcessEnv = {}) =>
    promisify(execFile)(process.execPath, ["src/main.ts", "enroll", "--config", base, "claude-code"], { env: { ...process.env, ...env } }).then(
      () => "",
      (err: { stderr: string }) => err.stderr,
    );
  try {
    expect(await enroll()).toBe(
      "dispand-runner: Not enrolled: Claude Code isn't signed in on this runner yet. Run `dispand-runner sign-in claude-code` first.\n",
    );
    await mkdir(join(base, "subscriptions", "claude-code"), { recursive: true });
    await writeFile(claudeLoginPath(base), "{}");
    expect(await enroll({ DISPAND_ENROLLMENT_CHALLENGE: "" })).toBe(
      "dispand-runner: Not enrolled: no challenge. To get one, in Dispand, open Harnesses, then Runners, then this runner, and choose Enroll my subscription, then run this again and paste it.\n",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

/** Runs `allow-plugin` against a fake server returning `plugin` for tool `t1`, typing `answer`. */
async function allowPlugin(
  spec: (digest: string) => string,
  answer: string,
  entry: Record<string, unknown> = { command: "./server", args: ["--x"] },
  legacyToken = false,
  extra: { path: string; content: Buffer }[] = [],
) {
  const base = await realpath(await mkdtemp(join(SCRATCH, "allow-")));
  const files = [{ path: "server", content: Buffer.from("#!/bin/sh\n") }, { path: "plugin.json", content: Buffer.from("{}") }, ...extra];
  const digest = contentDigest(files);
  let auth: string | undefined;
  let path: string | undefined;
  const server = createServer((req, res) => {
    auth = req.headers.authorization;
    path = req.url;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ name: "law", entry, files: files.map((f) => ({ path: f.path, base64: f.content.toString("base64") })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await mkdir(join(base, "config"));
    await writeFile(
      join(base, "config", "config.json"),
      JSON.stringify({ server: url, roots: [join(base, "root")], ...(legacyToken ? {} : { token: "tok" }), runnerId: "r" }),
    );
    if (legacyToken) await writeFile(join(base, "config", "token"), "tok\n");
    const child = spawn(process.execPath, ["src/main.ts", "allow-plugin", "--config", join(base, "config"), "t1", spec(digest)], {
      env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "" },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.stdin.end(`${answer}\n`);
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const config = JSON.parse(await readFile(join(base, "config", "config.json"), "utf8")) as Record<string, unknown>;
    return { code, out, config, digest, auth, path, mode: (await stat(join(base, "config", "config.json"))).mode & 0o777 };
  } finally {
    server.close();
    await rm(base, { recursive: true, force: true });
  }
}

test("allow-plugin writes the record after a typed yes, from the files it fetched itself", async () => {
  const { code, out, config, digest, auth, path, mode } = await allowPlugin((d) => `law@${d}`, "yes");
  expect(code).toBe(0);
  expect(auth).toBe("Bearer tok");
  expect(path).toBe("/runner/plugins/t1");
  expect(out).toContain('"--x"');
  expect(out).not.toContain("not what it downloads");
  expect(config).toMatchObject({ token: "tok", allowedPlugins: [{ name: "law", digest, entry: { command: "./server", args: ["--x"] } }] });
  expect(mode.toString(8)).toBe("600");
});

test("allow-plugin keeps an older runner's token, moved from its token file into the config it rewrites", async () => {
  const { code, config } = await allowPlugin((d) => `law@${d}`, "yes", undefined, true);
  expect(code).toBe(0);
  expect(config).toMatchObject({ token: "tok", allowedPlugins: [{ name: "law" }] });
});

test("allow-plugin refuses a digest that differs from the fetched files", async () => {
  const { code, out, config } = await allowPlugin(() => `law@sha256:${"0".repeat(64)}`, "yes");
  expect(code).toBe(1);
  expect(out).toContain("nothing was written");
  expect(config.allowedPlugins).toBeUndefined();
});

test("allow-plugin refuses another plugin's name, and writes nothing without a yes", async () => {
  const other = await allowPlugin((d) => `contracts@${d}`, "yes");
  expect(other.code).toBe(1);
  expect(other.out).toContain("runs the plugin law, not contracts");
  expect(other.config.allowedPlugins).toBeUndefined();
  const no = await allowPlugin((d) => `law@${d}`, "y");
  expect(no.code).toBe(1);
  expect(no.config.allowedPlugins).toBeUndefined();
});

test("allow-plugin writes no record for files the runner would never launch", async () => {
  const { code, out, config } = await allowPlugin((d) => `law@${d}`, "yes", undefined, false, [{ path: ".mcp.json", content: Buffer.from("{}") }]);
  expect(code).toBe(1);
  expect(out).toContain("holds an unsafe or repeated path. Nothing was written.");
  expect(config.allowedPlugins).toBeUndefined();
});

test("allow-plugin says so when the command isn't a file of the plugin", async () => {
  const { code, out } = await allowPlugin((d) => `law@${d}`, "yes", { command: "npx", args: ["some-package"] });
  expect(code).toBe(0);
  expect(out).toContain("this record covers the command line, not what it downloads");
});

test.each([
  ["model-key", ["anthropic"]],
  ["native-plugins", []],
  ["allow-plugin", ["t1", `p@sha256:${"a".repeat(64)}`]],
  ["move", ["--server", "http://127.0.0.1:9"]],
])("%s before pairing says to pair first, without a stack trace", async (command, args) => {
  const base = await mkdtemp(join(SCRATCH, "unpaired-"));
  try {
    const failed = await promisify(execFile)(process.execPath, ["src/main.ts", command, "--config", join(base, "config"), ...args], {
      env: { ...process.env, HOME: base, DISPAND_MODEL_KEY: "sk-never-kept" },
    }).then(
      () => null,
      (e: { code: number; stderr: string }) => e,
    );
    expect(failed).toMatchObject({
      code: 1,
      stderr: "dispand-runner: this runner isn't paired yet: run dispand-runner pair first\n",
    });
    expect(await readdir(base)).toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

/** A Dispand that takes the runner of `token` alone: each hello it gets, and whether its connection is still open. */
async function dispandFor(token: string) {
  const hellos: Extract<RunnerToServer, { type: "hello" }>[] = [];
  const known = (header: string | undefined) => header === `Bearer ${token}`;
  const http = createServer((req, res) => void res.writeHead(req.url === "/runner/update" && known(req.headers.authorization) ? 400 : 401).end());
  const wss = new WebSocketServer({
    server: http,
    verifyClient: ({ req }: { req: IncomingMessage }) => known(req.headers.authorization),
  });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const msg = parseRunnerMessage((data as Buffer).toString());
      if (msg.type === "hello") hellos.push(msg);
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const close = () => {
    for (const ws of wss.clients) ws.terminate();
    http.close();
  };
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    hellos,
    open: () => wss.clients.size,
    close,
  };
}

test("move takes the running runner to another address as itself, its pairing and its state kept, and it connects there without being restarted", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "move-")));
  const [old, next, stranger] = [await dispandFor("kept-token"), await dispandFor("kept-token"), await dispandFor("another")];
  const dir = join(base, "config");
  const path = join(dir, "config.json");
  const state = join(dir, "state", "kept-runner", "state.json");
  await mkdir(join(dir, "state", "kept-runner"), { recursive: true });
  await mkdir(join(base, "home"));
  const config = {
    server: old.url,
    roots: [join(base, "work")],
    allowBypass: false,
    token: "kept-token",
    runnerId: "kept-runner",
  };
  await writeFile(path, JSON.stringify(config));
  await writeFile(state, JSON.stringify({ seq: 5000 }));
  const env = {
    ...process.env,
    HOME: join(base, "home"),
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    PATH: "/usr/bin:/bin",
  };
  const runner = spawn(process.execPath, ["src/main.ts", "run", "--config", dir], {
    env,
    stdio: "ignore",
  });
  const move = (server: string) => promisify(execFile)(process.execPath, ["src/main.ts", "move", "--config", dir, "--server", server], { env });
  try {
    await vi.waitFor(() => expect(old.hellos).toHaveLength(1), { timeout: 20_000 });
    // One that doesn't know it changes nothing: it stays where it is.
    await expect(move(stranger.url)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("doesn't know this runner"),
    });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(config);
    expect(old.open()).toBe(1);
    // Nor does whatever answers every token alike, a web server at a mistyped address for one.
    for (const status of [200, 400]) {
      const alike = createServer((_req, res) => void res.writeHead(status).end());
      await new Promise<void>((done) => alike.listen(0, "127.0.0.1", done));
      try {
        await expect(move(`http://127.0.0.1:${(alike.address() as AddressInfo).port}`)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("doesn't answer as a Dispand that knows this runner"),
        });
      } finally {
        alike.close();
      }
    }
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(config);

    const { stdout } = await move(next.url);
    expect(stdout).toContain(`This runner now connects to ${next.url}`);
    expect(stdout).not.toContain("kept-token");
    await vi.waitFor(() => expect(next.hellos).toHaveLength(1), { timeout: 20_000 });
    expect(old.open()).toBe(0);
    expect(runner.exitCode).toBeNull();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...config, server: next.url });
    // Its numbers go on, so the events it sends are new to a server that has its last one.
    expect(JSON.parse(await readFile(state, "utf8")).seq).toBeGreaterThanOrEqual(5000);
    expect(stranger.hellos).toEqual([]);
  } finally {
    const over = new Promise((done) => runner.once("exit", done));
    if (runner.exitCode === null && runner.kill()) await over;
    for (const s of [old, next, stranger]) s.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a move whose running runner refuses to start over says so: its config is written, and it is to be restarted", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "move-refused-")));
  const dir = join(base, "config");
  const next = await dispandFor("kept-token");
  await mkdir(dir, { recursive: true });
  const config = { server: "http://127.0.0.1:9", roots: [join(base, "work")], allowBypass: false, token: "kept-token", runnerId: "kept-runner" };
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  const control = await serveControl(controlSocket(dir), async () => ({ ok: false, message: "busy" }));
  try {
    await expect(
      promisify(execFile)(process.execPath, ["src/main.ts", "move", "--config", dir, "--server", next.url], {
        env: { ...process.env, HOME: join(base, "home") },
      }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("the running runner didn't start over (busy)") });
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ ...config, server: next.url });
  } finally {
    control.close();
    next.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a pairing tells the running runner, which connects as the new one", async () => {
  const base = await realpath(await mkdtemp(join(SCRATCH, "pair-live-")));
  const asks: unknown[] = [];
  const dir = join(base, "config");
  const { server, url } = await pairingServer({
    status: 200,
    body: { runnerId: "r", token: "secret", image: "" },
  });
  const control = await serveControl(controlSocket(dir), async (ask) => (asks.push(ask), { ok: true, message: "" }));
  try {
    await promisify(execFile)(process.execPath, ["src/main.ts", "pair", "--config", dir, "--server", url, "--root", join(base, "root")], {
      env: { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: "" },
    });
    expect(asks).toEqual([{ kind: "reload", harness: "", challenge: "" }]);
  } finally {
    control.close();
    server.close();
    await rm(base, { recursive: true, force: true });
  }
});
