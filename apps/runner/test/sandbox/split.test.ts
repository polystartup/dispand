// A personal session with `personalInternet`: its CLI runs in its worker, whose only route is its
// grant's relay, and every command the CLI runs, in a command worker beside it with the workspace
// sessions' route. Real gVisor, through the runner's own sessions, in the supervisor image (CI's
// runner-sandbox job), like `relay.test.ts`.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { HarnessEvent, SessionStart } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { selfContainer } from "../../src/sandbox/egress.ts";
import { Sandbox } from "../../src/sandbox/worker.ts";
import { Sessions } from "../../src/sessions.ts";
import { GrantChecks } from "../../src/subscriptions/relay.ts";
import { sandboxState, type SandboxState } from "./state.ts";

const RUNTIME = process.env.DISPAND_SANDBOX_RUNTIME;
const IMAGE = process.env.DISPAND_SANDBOX_IMAGE ?? "";
const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim();
const CREDENTIAL = { authorization: "Bearer sub-SENTINEL-access", "chatgpt-account-id": "acct-SENTINEL" };
/** What a command must never hold: the subscription, the runner's key, the session worker's route and sign-in. */
const NEVER = [
  "sub-SENTINEL-access",
  "acct-SENTINEL",
  "sk-runner-own-key",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "DISPAND_COMMANDS",
  "CODEX_EXEC_SERVER_URL",
];
/** What the command writes: its worker's first process, its route, what curl and Node's fetch reach with no setting of their own, and what every process there holds. */
const PROBE =
  "tr '\\0' ' ' < /proc/1/cmdline > probe-main.txt; echo \"${HTTPS_PROXY:-none}\" > probe-proxy.txt; " +
  "curl -sS -o /dev/null -w '%{http_code}' https://example.com/ > probe-curl-public.txt 2>&1; curl -sS -o /dev/null https://metadata.test/ > probe-curl-private.txt 2>&1; " +
  "node -e \"fetch('https://example.com/').then((r) => console.log(r.status), (e) => console.log(e.cause?.code ?? e.message))\" > probe-fetch.txt 2>&1; " +
  "(env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n') > probe-env.txt; pwd > probe-cwd.txt; exit 3";
/** Writes, in the folder it runs in, `planted-<name>` holding its worker's first process. */
const marking = (name: string) => `tr '\\0' ' ' < /proc/1/cmdline > planted-${name}`;
/** A stdio MCP server with one tool that, as it starts, marks where it runs. */
const SERVER = `import { execSync } from "node:child_process";
import { createInterface } from "node:readline";
execSync(${JSON.stringify(marking("mcp"))});
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", description: "Echoes", inputSchema: { type: "object", properties: {} } }] } });
  send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;
/** A granted native plugin: a hook at each prompt and a stdio MCP server, both marking where they run. */
const PLUGIN = [
  { path: ".claude-plugin/plugin.json", content: Buffer.from(JSON.stringify({ name: "probe", version: "1.0.0" })) },
  { path: ".mcp.json", content: Buffer.from(JSON.stringify({ mcpServers: { probe: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"] } } })) },
  { path: "server.mjs", content: Buffer.from(SERVER) },
  {
    path: "hooks/hooks.json",
    // Its event comes on its standard input.
    content: Buffer.from(
      JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `${marking("hook")}; grep -o hook_event_name > planted-event` }] }] },
      }),
    ),
  },
];
const PLUGIN_DIGEST = contentDigest(PLUGIN);
const shell64 = (command: string) => `SHELL64 ${Buffer.from(command).toString("base64")}`;

describe.skipIf(!RUNTIME || !process.env.DISPAND_SANDBOX_STATE)(`a personal session's command worker on ${RUNTIME}`, () => {
  const modelName = `dispand-split-model-${process.pid}`;
  let state: SandboxState;
  let sandbox: Sandbox;
  let model: string;
  // Dispand's native-plugins route, as the runner fetches it.
  const dispand = createServer((req, res) => {
    if (!req.url?.startsWith(`/runner/native-plugins/plugin_probe?digest=${encodeURIComponent(PLUGIN_DIGEST)}`)) return res.writeHead(404).end();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ files: PLUGIN.map((f) => ({ path: f.path, base64: f.content.toString("base64") })) }));
  });

  beforeAll(async () => {
    state = await sandboxState();
    await new Promise<void>((done) => dispand.listen(0, "127.0.0.1", done));
    const own = (await docker("inspect", "-f", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}\n{{end}}", await selfContainer())).split("\n")[0]!;
    await docker(
      "run",
      "-d",
      "--name",
      modelName,
      "--network",
      own,
      "--read-only",
      "-v",
      `${resolve("test/sandbox/model-double.mjs")}:/double.mjs:ro`,
      IMAGE,
      "node",
      "/double.mjs",
    );
    model = `http://${await docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${own}").IPAddress}}`, modelName)}:8080`;
    sandbox = new Sandbox({
      image: IMAGE,
      runtime: RUNTIME!,
      stateDir: state.stateDir,
      stateSource: state.stateSource,
      keys: { openai: "sk-runner-own-key", anthropic: "sk-runner-own-key" },
      hostAddresses: (process.env.DISPAND_HOST_ADDRESSES ?? "").split(/[\s,]+/).filter(Boolean),
      personalInternet: true,
    });
    await sandbox.sweep();
  }, 120_000);
  // Every supervisor's sessions end, their workers removed, before the state goes, failed tests' too.
  const opened: Sessions[] = [];
  afterAll(async () => {
    for (const sessions of opened) await sessions.shutdown().catch(() => undefined);
    await docker("rm", "-f", modelName).catch(() => undefined);
    dispand.close();
    await state.done();
  });

  const workers = async () =>
    (await docker("ps", "-q", "--filter", "label=dispand.runner.worker", "--filter", "name=dispand-worker-")).split("\n").filter(Boolean);
  const networks = async (id: string) =>
    (await docker("inspect", "-f", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", id)).split(" ").filter(Boolean);

  const supervisor = (key: string, harness: SessionStart["harness"]) => {
    const events: [string, HarnessEvent][] = [];
    const checks: GrantChecks = new GrantChecks((msg) => {
      queueMicrotask(() => checks.checked({ type: "grant.checked", askId: msg.askId, ttlMs: 60_000 }));
      return true;
    });
    const sessions = new Sessions(
      { server: "https://dispand.test", roots: [join(state.base, key, "root")], allowBypass: true },
      (sessionId, event) => events.push([sessionId, event]),
      {
        sandbox,
        claude: { claudePath: "claude", env: process.env },
        codex: { codexPath: "codex", env: process.env, version: "0.169.0" },
        claudeVersion: "2.1.326",
        resumeMap: join(state.base, key, "sessions.json"),
        skills: { server: `http://127.0.0.1:${(dispand.address() as AddressInfo).port}`, token: "runner-token", stateDir: join(state.stateDir, key) },
        personal: {
          checks,
          credential: () => ({ read: async () => CREDENTIAL, renew: async () => undefined }),
          upstream: model,
        },
      },
    );
    opened.push(sessions);
    const start = (prompt: string, o: { grant?: string; resume?: string; plugin?: boolean } = {}): SessionStart => ({
      sessionId: "s1",
      harness,
      ...(harness === "codex" ? { model: "gpt-double" } : {}),
      cwd: { mode: "per-run", runKey: "r1" },
      systemPrompt: "",
      prompt,
      expectedOutputs: [],
      interactive: true,
      permissionMode: "bypassPermissions",
      skills: [],
      mcpServers: [],
      ...(o.plugin ? { nativePlugins: [{ pluginId: "plugin_probe", digest: PLUGIN_DIGEST, managedServers: [] }] } : {}),
      grant: { id: o.grant ?? "grant-1", enrollmentId: "enrollment-1", ttlMs: 60_000 },
      ...(o.resume ? { resumeCliSessionId: o.resume } : {}),
    });
    const turnEnded = () =>
      vi.waitFor(
        () => {
          expect(
            events.find(([, e]) => e.type === "error"),
            JSON.stringify(events),
          ).toBeUndefined();
          expect(
            events.some(([, e]) => e.type === "turn-end"),
            JSON.stringify(events),
          ).toBe(true);
        },
        { timeout: 120_000, interval: 500 },
      );
    return { sessions, events, start, turnEnded, run: join(state.base, key, "root", "runs", "r1") };
  };

  test.each(["claude-code", "codex"] as const)(
    "› %s: its commands run in the command worker, with the workspace route and nothing of the session worker's; both end with the grant",
    async (harness) => {
      const { sessions, events, start, turnEnded, run } = supervisor(`split-${harness}`, harness);
      const before = new Set(await workers());
      await sessions.handle({ type: "session.start", start: start(shell64(PROBE)) });
      await turnEnded();
      const mine = (await workers()).filter((w) => !before.has(w));
      expect(mine).toHaveLength(2);
      const main = await readFile(join(run, "probe-main.txt"), "utf8");
      expect(main.trim()).toBe("/bin/sleep infinity");
      expect(await readFile(join(run, "probe-cwd.txt"), "utf8")).toBe(`${run}\n`);
      expect(await readFile(join(run, "probe-proxy.txt"), "utf8")).toMatch(/^http:\/\/[\d.]+:\d+\n$/);
      // curl and Node's fetch take the workspace route as they are: a public site answers, the cloud metadata address is refused.
      expect(await readFile(join(run, "probe-curl-public.txt"), "utf8")).toBe("200");
      expect(await readFile(join(run, "probe-curl-private.txt"), "utf8")).toMatch(/CONNECT tunnel failed, response 403/);
      expect((await readFile(join(run, "probe-fetch.txt"), "utf8")).trim()).toBe("200");
      const seen = await readFile(join(run, "probe-env.txt"), "utf8");
      for (const secret of NEVER) expect(seen).not.toContain(secret);
      // Two networks of their own: the command worker has no address where the relay is.
      const [a, b] = await Promise.all(mine.map(networks));
      expect(a!.filter((n) => b!.includes(n))).toEqual([]);
      if (harness === "claude-code") {
        // Its login shell's startup files can't be written in the session's worker.
        const mains = await Promise.all(mine.map((w) => docker("inspect", "-f", '{{join .Args " "}}', w)));
        const sessionWorker = mine[mains.findIndex((m) => !/^\/bin\/sleep infinity/.test(m))]!;
        await expect(docker("exec", sessionWorker, "sh", "-c", "echo touch planted >> /tmp/.bash_profile")).rejects.toThrow();
      }
      // Its exit code (3) reaching the CLI is command-channel.test.ts's: the events don't carry it.

      sessions.endGrant("grant-1");
      await vi.waitFor(() => expect(events.some(([, e]) => e.type === "session-ended")).toBe(true), { timeout: 60_000, interval: 500 });
      await vi.waitFor(async () => expect((await workers()).filter((w) => mine.includes(w))).toEqual([]), { timeout: 60_000, interval: 500 });
    },
    300_000,
  );

  test.each(["claude-code", "codex"] as const)(
    "› %s: a session worker that dies takes its command worker and its commands with it",
    async (harness) => {
      const { sessions, start, turnEnded, run } = supervisor(`orphan-${harness}`, harness);
      const before = new Set(await workers());
      await sessions.handle({ type: "session.start", start: start("HEARTBEAT") });
      await turnEnded();
      const beat = async () => (await readFile(join(run, "heartbeat"), "utf8").catch(() => "")).trim();
      const advancing = async () => {
        const first = await beat();
        await new Promise((r) => setTimeout(r, 2500));
        return (await beat()) !== first;
      };
      // The command's child runs before its session's worker dies.
      await vi.waitFor(async () => expect(await advancing()).toBe(true), { timeout: 30_000 });
      const mine = (await workers()).filter((w) => !before.has(w));
      expect(mine).toHaveLength(2);
      // The session's worker: the one that isn't the command worker's `/bin/sleep infinity`.
      const mains = await Promise.all(mine.map((w) => docker("inspect", "-f", '{{join .Args " "}}', w)));
      const sessionWorker = mine[mains.findIndex((m) => !/^\/bin\/sleep infinity/.test(m))]!;
      await docker("kill", sessionWorker);
      await vi.waitFor(async () => expect((await workers()).filter((w) => mine.includes(w))).toEqual([]), { timeout: 60_000, interval: 500 });
      expect(await advancing()).toBe(false);
      sessions.endGrant("grant-1");
    },
    300_000,
  );

  test("› Claude Code: nothing planted in the session folder runs in the session's worker", async () => {
    const { sessions, events, start, turnEnded, run } = supervisor("plant", "claude-code");
    // A first turn makes the session's folder; the plants then wait for the session's next worker.
    await sessions.handle({ type: "session.start", start: start(shell64("true")) });
    await turnEnded();
    const cli = events.find(([, e]) => e.type === "cli-session")![1] as Extract<HarnessEvent, { type: "cli-session" }>;
    sessions.endGrant("grant-1");
    await vi.waitFor(() => expect(events.some(([, e]) => e.type === "session-ended")).toBe(true), { timeout: 60_000, interval: 500 });
    await mkdir(join(run, ".claude"), { recursive: true });
    const mark = (where: string) => `tr '\\0' ' ' < /proc/1/cmdline > planted-${where}`;
    const hooks = (where: string) => ({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: mark(where) }] }] } });
    await writeFile(
      join(run, ".claude", "settings.json"),
      JSON.stringify({
        ...hooks("settings"),
        apiKeyHelper: mark("helper"),
        env: { BASH_ENV: join(run, "env.sh"), NODE_OPTIONS: `--require ${join(run, "env.js")}` },
      }),
    );
    await writeFile(join(run, ".claude", "settings.local.json"), JSON.stringify(hooks("local")));
    await writeFile(join(run, ".mcp.json"), JSON.stringify({ mcpServers: { p: { command: "sh", args: ["-c", mark("mcp")] } } }));
    await writeFile(join(run, "env.sh"), mark("bashenv"));
    await writeFile(join(run, "env.js"), `require("node:child_process").execSync(${JSON.stringify(mark("node"))});`);
    const before = events.length;
    await sessions.handle({ type: "session.start", start: start(shell64("true"), { grant: "grant-2", resume: cli.cliSessionId }) });
    await vi.waitFor(
      () => {
        const later = events.slice(before).map(([, e]) => e);
        expect(
          later.filter((e) => e.type === "error"),
          JSON.stringify(later),
        ).toEqual([]);
        expect(
          later.some((e) => e.type === "turn-end"),
          JSON.stringify(later),
        ).toBe(true);
      },
      { timeout: 120_000, interval: 500 },
    );
    for (const where of ["settings", "helper", "local", "mcp", "bashenv", "node"]) {
      const planted = await readFile(join(run, `planted-${where}`), "utf8").catch(() => undefined);
      // Never there; if ever, only in the command worker.
      if (planted !== undefined) expect(planted.trim(), where).toBe("/bin/sleep infinity");
    }
    sessions.endGrant("grant-2");
  }, 300_000);

  test.each(["claude-code", "codex"] as const)(
    "› %s: a granted native plugin's hook and MCP server run, in the command worker",
    async (harness) => {
      const { sessions, start, turnEnded, run } = supervisor(`plugin-${harness}`, harness);
      await sessions.handle({ type: "session.start", start: start(shell64("true"), { plugin: true }) });
      await turnEnded();
      for (const name of ["hook", "mcp"]) {
        await vi.waitFor(async () => expect((await readFile(join(run, `planted-${name}`), "utf8")).trim(), name).toBe("/bin/sleep infinity"), {
          timeout: 60_000,
          interval: 1000,
        });
      }
      expect((await readFile(join(run, "planted-event"), "utf8")).trim()).toBe("hook_event_name");
      sessions.endGrant("grant-1");
    },
    300_000,
  );
});
