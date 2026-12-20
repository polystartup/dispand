import { commandSources, discoverCommands } from "./commands.ts";
import { stagedSources } from "./native-skills.ts";
import { discoverModels } from "./models.ts";
// The runner's command line: `pair` once (install.sh runs it), then `run` (the systemd user unit).
import { startUpdates } from "./updates.ts";
import { execFile, spawn } from "node:child_process";
import { arch, homedir, hostname, platform, release } from "node:os";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { createInterface } from "node:readline/promises";
import { canonicalEntry, contentDigest } from "@dispand/runner-protocol/digest";
import { checkPluginFiles, type FetchedPlugin, fetchPlugin, launchPluginServer } from "./plugin-servers.ts";
import {
  claudeEnv,
  codexEnv,
  configDir,
  loadConfig,
  PLUGIN_NAME,
  loadToken,
  machineConfigPaths,
  preparePairing,
  type RunnerConfig,
  runnerStateDir,
  serverUrl,
  stateDir,
} from "./config.ts";
import { callTool, credentialValues, discoverTool } from "./mcp.ts";
import { PROXY_SPEC, PROXY_TOKEN, ProxySpec, runProxy } from "./mcp-proxy.ts";
import { codexDenied } from "./boundary.ts";
import { clearLeft } from "./left.ts";
import { Connection } from "./connection.ts";
import { atLeast, ID, INPUT_GAP, MIN_CLAUDE, type PluginServer } from "@dispand/runner-protocol";
import { protocolString } from "./sanitize.ts";
import { Sessions, withCleanup } from "./sessions.ts";
import { codexRequired, codexStatus } from "./codex/version.ts";
import { NativePlugins } from "./plugins.ts";
import { prepareSkillshare } from "./skillshare.ts";
import { shutdown } from "./shutdown.ts";
import { writeDurable } from "./durable.ts";
import { refuseLaunch, workerImage } from "./image-gate.ts";
import { ensureClaudeCode } from "./claude-code.ts";
import { detectRuntime, type Launch, Sandbox } from "./sandbox/worker.ts";
import { serveInWorker } from "./sandbox/plugins.ts";
import { selfContainer } from "./sandbox/egress.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import {
  CODEX_STORE_CONFIG,
  markCodexSignIn,
  readEnrollment,
  subscriptionEnv,
  subscriptionLogins,
  Subscriptions,
  writeClaudeLogin,
} from "./subscriptions/supervisor.ts";
import { askControl, controlSocket, serveControl } from "./subscriptions/control.ts";
import { GrantChecks, type SubscriptionHarness } from "./subscriptions/relay.ts";
import { CodexSubscription } from "./codex/personal.ts";
import { ClaudeSubscription } from "./claude-personal.ts";

const USAGE = `Usage:
  [DISPAND_MODEL_KEY=<key>] dispand-runner model-key [--config <dir>] anthropic|openai
    (without DISPAND_MODEL_KEY, the key is read from stdin; an empty key removes it)
  [DISPAND_MACHINE_NAME=<name>] dispand-runner pair [--config <dir>] --server <url> --root <dir> [--root <dir>...]
    (shows a link where a manager approves this machine in Dispand, then waits for the approval)
  dispand-runner run [--config <dir>]
  dispand-runner sign-in [--config <dir>] codex [-- <the CLI's login flags>]
    (Codex's own login, into the runner's supervisor-only store: run it on the machine, over SSH or its console)
  [DISPAND_CLAUDE_TOKEN=<token>] dispand-runner sign-in [--config <dir>] claude-code
    (stores the token \`claude setup-token\` printed in the supervisor-only store; without the variable, read from stdin)
  [DISPAND_ENROLLMENT_CHALLENGE=<challenge>] dispand-runner enroll [--config <dir>] codex|claude-code
    (confirms Dispand's enrollment challenge on the running runner; without the variable, the one the
    pairing's approval carried, else read from stdin)
  dispand-runner native-plugins [--config <dir>]
  dispand-runner allow-plugin [--config <dir>] <tool id> <name>@<digest>`;

function fail(message: string): never {
  console.error(`dispand-runner: ${message}`);
  process.exit(1);
}

function findOnPath(name: string): string | undefined {
  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    try {
      const path = resolve(dir, name);
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

/**
 * A secret from the environment variable `name`, else (unset) typed on stdin after `prompt`,
 * trimmed: never from argv, which another local user could read in `ps`. The variable leaves the
 * environment first, so nothing this process starts inherits it. Set but empty, it is empty.
 */
async function secretInput(name: string, prompt: string): Promise<string> {
  const given = process.env[name];
  delete process.env[name];
  if (given !== undefined) return given.trim();
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const typed = await rl.question(prompt).catch(() => "");
  rl.close();
  return typed.trim();
}

/** Where `pair` keeps what the server named at pairing: the runner image it runs, and any enrollment challenge. */
const SERVER_IMAGE = "image";
const ENROLLMENT_CHALLENGE = "enrollment-challenge";

/** The image this runner's own container runs, or undefined (not in a container, or no Docker). */
async function ownImage(): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("docker", ["inspect", "--format", "{{.Config.Image}}", await selfContainer()]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * `pair`: asks the server to pair this machine, holding a secret it never shows, and prints the link
 * where a manager approves it; then waits, collecting with the secret, until it is approved (the
 * token is written), refused or expired.
 */
async function pair(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" }, server: { type: "string" }, root: { type: "string", multiple: true } },
  });
  if (!values.server || !values.root?.length) fail(USAGE);
  let server: string;
  try {
    server = serverUrl(values.server);
  } catch (err) {
    fail((err as Error).message);
  }
  const roots = values.root.map((root) => resolve(root));
  const dir = values.config ? resolve(values.config) : configDir();
  // A re-pair keeps what the machine's owner set by hand.
  let kept: Pick<RunnerConfig, "allowBypass" | "mcpServers" | "pluginTargets" | "allowedPlugins" | "modelKeys"> = { allowBypass: false };
  try {
    const { allowBypass, mcpServers, pluginTargets, allowedPlugins, modelKeys } = loadConfig(join(dir, "config.json"));
    kept = {
      allowBypass,
      ...(pluginTargets ? { pluginTargets } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(allowedPlugins ? { allowedPlugins } : {}),
      ...(modelKeys ? { modelKeys } : {}),
    };
  } catch {
    // First pairing.
  }
  // Every local check first: an approval is collected once, so nothing else may fail after it.
  let pairing: ReturnType<typeof preparePairing>;
  try {
    pairing = preparePairing(dir, { server, roots, ...kept });
  } catch (err) {
    fail((err as Error).message);
  }
  const secret = randomBytes(32).toString("base64url");
  const post = async (path: string, body: unknown) => {
    try {
      // the server is the Dispand address the operator gave `pair`, on this machine (a Semgrep SSRF false positive)
      // nosemgrep
      return await fetch(new URL(path, server), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      pairing.abort();
      fail(`can't reach ${server}: ${(err as Error).message}`);
    }
  };
  const machine = {
    name: (process.env.DISPAND_MACHINE_NAME || hostname()).slice(0, 100),
    os: `${platform()} ${release()}`.slice(0, 100),
    arch: arch(),
    version: pkg.version,
  };
  const asked = await post("/runner/pair", { secret, machine });
  if (asked.status === 426) fail("this Dispand is newer than this runner: update the runner image, then pair again");
  if (!asked.ok) fail(`pairing failed: HTTP ${asked.status}`);
  const { code, url } = (await asked.json()) as { code: string; url: string };
  // The code and link only find the request: showing them gives nobody the runner's token.
  console.log(
    `To pair this runner, open ${url}\nand approve it as a manager of the workspace. Check that it shows ${code}. The code expires in 10 minutes.\nWaiting for approval…`,
  );
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await post("/runner/pair-collect", { secret });
    if (res.status === 202) continue;
    if (!res.ok) pairing.abort();
    if (res.status === 403) fail("the pairing was refused in Dispand");
    if (res.status === 401) fail("the pairing request expired: run the pair command again");
    if (!res.ok) fail(`pairing failed: HTTP ${res.status}`);
    const paired = (await res.json()) as { runnerId: string; token: string; image: string; enrollmentChallenge?: string };
    pairing.commit(paired.token, paired.runnerId);
    console.log(`Paired as runner ${paired.runnerId}. Config: ${join(dir, "config.json")}`); // NOSONAR: `commit` refused any id but [A-Za-z0-9_-]+
    // Only our registry's runner images, as the runner images workflow tags them, are kept or named.
    if (/^ghcr\.io\/polystartup\/dispand-runner:(sha-[0-9a-f]{7,40}|latest)$/.test(paired.image)) {
      writeDurable(join(dir, SERVER_IMAGE), `${paired.image}\n`);
      const own = await ownImage();
      if (own && own !== paired.image)
        console.log(
          `This Dispand names the runner image ${paired.image}; this container runs ${own}. If Dispand shows the runner as outdated, update it as its card says.`,
        );
    }
    if (paired.enrollmentChallenge) {
      writeDurable(join(dir, ENROLLMENT_CHALLENGE), paired.enrollmentChallenge, 0o600);
      console.log(
        "Your subscription enrolls once you sign in here: dispand-runner sign-in codex (or claude-code), then dispand-runner enroll codex (or claude-code), within 10 minutes.",
      );
    }
    return;
  }
}

/**
 * `allow-plugin <tool id> <name>@<digest>`: fetches the tool's plugin from the server itself,
 * refuses another name or a digest other than the one typed, shows the launch entry and writes
 * the record (`allowedPlugins`, replacing that name's) only after a typed yes. Runs nothing.
 */
async function allowPlugin(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" } }, allowPositionals: true });
  const [toolId, spec, ...extra] = positionals;
  const at = spec?.lastIndexOf("@") ?? -1;
  const name = spec?.slice(0, at) ?? "";
  const typed = spec?.slice(at + 1) ?? "";
  if (!toolId || toolId.length > ID || extra.length || name.length > 64 || !PLUGIN_NAME.test(name) || !/^sha256:[0-9a-f]{64}$/.test(typed)) fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  const path = join(dir, "config.json");
  // The token first: an older runner's separate token file moves into config.json, which this command then rewrites.
  const token = loadToken(dir);
  const config = loadConfig(path, codexEnv(claudeEnv()));
  let parsed: FetchedPlugin;
  try {
    parsed = await fetchPlugin(config.server, token, toolId);
  } catch (err) {
    fail((err as Error).message);
  }
  if (parsed.name !== name) fail(`tool ${toolId} runs the plugin ${parsed.name}, not ${name}: nothing was written`);
  const { files } = parsed;
  // The runner would refuse to launch these files whatever the record: write none for them.
  try {
    checkPluginFiles(name, files);
  } catch (err) {
    fail(`${(err as Error).message} Nothing was written.`);
  }
  const digest = contentDigest(files);
  if (digest !== typed) fail(`the files Dispand sent for ${name} have the digest ${digest}, not ${typed}: nothing was written`);
  const command = parsed.entry.command;
  console.log(`The plugin ${name} (${digest}) starts its server with this launch entry:\n${JSON.stringify(JSON.parse(canonicalEntry(parsed.entry)), null, 2)}`);
  if (!(command.startsWith("./") && files.some((f) => f.path === command.slice(2)))) {
    console.log(`Its command ${command} isn't a file of the plugin: this record covers the command line, not what it downloads.`);
  }
  const record = { name, digest, entry: parsed.entry };
  const allowedPlugins = [...(config.allowedPlugins ?? []).filter((r) => r.name !== name), record];
  if (allowedPlugins.length > 100) fail("this runner already allows 100 plugins: remove one from allowedPlugins in its config first");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("Allow it on this runner? Type yes to write the record: ").catch(() => "");
  rl.close();
  if (answer.trim() !== "yes") fail("nothing was written");
  writeDurable(path, `${JSON.stringify({ ...config, allowedPlugins }, null, 2)}\n`, 0o600);
  console.log(`The plugin ${name} is allowed on this runner with the digest ${digest}; restart the runner to use it.`);
}

/** `modelKeys`: the providers whose key the image's supervisor holds for its workers (names only); `sandboxed`: the image's. */
async function detectClis(env: NodeJS.ProcessEnv, modelKeys: ("anthropic" | "openai")[] = [], sandboxed = false) {
  // The image's Claude Code install, waited for briefly (tried again here until it is there):
  // a slow one shows up at the next refresh.
  if (sandboxed) await ensureClaudeCode(homedir(), 20_000);
  const claudePath = findOnPath("claude");
  if (!claudePath) console.error("dispand-runner: no claude on PATH, Claude Code sessions will fail");
  const claude = claudePath
    ? await promisify(execFile)(claudePath, ["--version"], { env, timeout: 5000 }).then(
        ({ stdout }) => protocolString(stdout.trim().split(/\s+/)[0] ?? "", ID),
        () => undefined,
      )
    : undefined;

  if (claudePath && !atLeast(claude, MIN_CLAUDE)) {
    console.error(`dispand-runner: Claude Code ${claude ?? "?"} found, ≥ ${MIN_CLAUDE} required: sessions will be refused`);
  }
  // Codex: its version and whether it is signed in, never the account itself (`hello.clis.codex`).
  const codexPath = findOnPath("codex");
  const codex = codexPath ? await codexStatus(codexPath, env) : undefined;
  if (codexPath && !codex) console.error("dispand-runner: codex on PATH doesn't run, Codex sessions will fail");
  if (codex) {
    const problem = codexRequired(codex.version);
    if (problem) console.error(`dispand-runner: ${problem}`);
    else if (!codex.signedIn) console.error(`dispand-runner: Codex ${codex.version} isn't signed in: run \`codex login\``);
    else console.log(`dispand-runner: Codex ${codex.version}, signed in`);
  }
  return {
    claudePath,
    codexPath,
    clis: { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), ...(modelKeys.length ? { modelKeys } : {}), ...(sandboxed ? { sandboxed } : {}) },
  };
}

/**
 * `model-key <provider>`: the key the container image's supervisor sends on its workers' model
 * operations (from DISPAND_MODEL_KEY or stdin, never argv), written into this runner's config.
 */
async function modelKey(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" } }, allowPositionals: true });
  const [provider, ...extra] = positionals;
  if ((provider !== "anthropic" && provider !== "openai") || extra.length) fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  const path = join(dir, "config.json");
  // Paired first: a config written before pairing would end the image's wait without a token.
  const config = loadConfig(path, codexEnv(claudeEnv()));
  const key = await secretInput("DISPAND_MODEL_KEY", `${provider} API key: `);
  const modelKeys = { ...config.modelKeys };
  if (key) modelKeys[provider] = key;
  else delete modelKeys[provider];
  writeDurable(path, `${JSON.stringify({ ...config, modelKeys }, null, 2)}\n`, 0o600);
  console.log(`${key ? "Set" : "Removed"} this runner's ${provider} key; restart the runner to use it.`);
}

/**
 * `sign-in <harness>`: into the supervisor's store for personal subscriptions (never the CLI's
 * default home, which other sessions use). Codex: its own login flow, whose link and code go from
 * the CLI straight to this terminal. Claude Code: a `claude setup-token` token, never on argv.
 */
async function signIn(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" } }, allowPositionals: true });
  const [named, ...flags] = positionals;
  const harness = named === "claude" ? "claude-code" : named;
  if (harness !== "codex" && harness !== "claude-code") fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  // Claude Code: a long-lived token from `claude setup-token`, from the environment or stdin (never argv), kept by the supervisor only.
  if (harness === "claude-code") {
    if (flags.length) fail(USAGE);
    const token = await secretInput("DISPAND_CLAUDE_TOKEN", "Token from `claude setup-token`: ");
    if (!token || /\s/.test(token)) fail("that isn't a token from `claude setup-token`");
    writeClaudeLogin(dir, token);
    console.log("Signed in. Start enrollment in Dispand, then confirm it here with `dispand-runner enroll claude-code`.");
    return;
  }
  const env = subscriptionEnv(dir, harness);
  mkdirSync((harness === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR)!, { recursive: true, mode: 0o700 });
  if (harness === "codex") writeDurable(join(env.CODEX_HOME!, "config.toml"), CODEX_STORE_CONFIG, 0o600);
  const cli = findOnPath(harness === "codex" ? "codex" : "claude");
  if (!cli) fail(`no ${harness === "codex" ? "codex" : "claude"} on PATH`);
  const argv = harness === "codex" ? ["login", ...flags] : ["auth", "login", ...flags];
  const code = await new Promise<number>((done) =>
    spawn(cli, argv, { env, stdio: "inherit" })
      .once("exit", (c) => done(c ?? 1))
      .once("error", () => done(1)),
  );
  if (code !== 0) fail("the sign-in didn't complete");
  // Marked once signed in, which a renewal never does: the runner's kept Codex identity stops here (`Subscriptions.keepOver`).
  if (harness === "codex") markCodexSignIn(dir);
  console.log("Signed in. Start enrollment in Dispand, then confirm it here with `dispand-runner enroll codex`.");
}

/** `enroll <harness>`: confirms Dispand's enrollment challenge (from the environment or stdin, never argv) through the running runner. */
async function enroll(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" } }, allowPositionals: true });
  const [harness, ...extra] = positionals;
  if ((harness !== "codex" && harness !== "claude-code") || extra.length) fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  // The one the pairing's approval carried, if any; else typed.
  const stored = join(dir, ENROLLMENT_CHALLENGE);
  const challenge =
    process.env.DISPAND_ENROLLMENT_CHALLENGE === undefined && existsSync(stored)
      ? readFileSync(stored, "utf8").trim()
      : await secretInput("DISPAND_ENROLLMENT_CHALLENGE", "Enrollment challenge: ");
  if (!challenge) fail(USAGE);
  let answer: Awaited<ReturnType<typeof askControl>>;
  try {
    answer = await askControl(controlSocket(dir), { harness, challenge });
  } catch {
    fail("can't reach the running runner: start it (`dispand-runner run`) and try again");
  }
  // Spent once Dispand answered it, bound or refused (expired, another person's): the next try asks for a fresh
  // one. Kept when it never reached Dispand (not signed in yet, not connected), to try again.
  if (answer.ok || answer.spent) rmSync(stored, { force: true });
  if (!answer.ok) fail(answer.message);
  console.log(answer.message);
}

async function run(args: string[]) {
  const { values } = parseArgs({ args, options: { config: { type: "string" } } });
  const dir = values.config ? resolve(values.config) : configDir();
  // One CLAUDE_CONFIG_DIR and one CODEX_HOME, absolute, for the CLIs and every check.
  let env: NodeJS.ProcessEnv;
  let image: string | undefined;
  try {
    env = codexEnv(claudeEnv());
    // The image holds no Claude Code: its install starts now, while it may wait to be paired.
    if ((image = workerImage())) void ensureClaudeCode(homedir());
  } catch (err) {
    fail((err as Error).message);
  }
  // The image starts unpaired: it waits for `pair` (run in the container) to write the config.
  if (image && !existsSync(join(dir, "config.json"))) {
    // Node as PID 1 has no default SIGTERM: `docker stop` must end the wait. Set before the line that says it waits.
    const stop = () => process.exit(0);
    process.once("SIGTERM", stop).once("SIGINT", stop);
    console.log(`dispand-runner: not paired yet, waiting for \`dispand-runner pair\` to write ${join(dir, "config.json")}`);
    while (!existsSync(join(dir, "config.json"))) await new Promise((r) => setTimeout(r, 1000));
    process.off("SIGTERM", stop).off("SIGINT", stop);
  }
  const config = loadConfig(join(dir, "config.json"), env);
  const token = loadToken(dir);
  // This pairing's own state (seq, backlog, resume map): a new pairing never sees another's.
  const state = stateDir(dir);
  // The image's workers use the runner's keys (its CLIs aren't signed in there); the bare install, its CLIs' own logins.
  const keyNames = image ? (Object.keys(config.modelKeys ?? {}) as ("anthropic" | "openai")[]) : [];
  let detected = await detectClis(env, keyNames, !!image);
  let refreshing: Promise<{ clis: typeof detected.clis }> | undefined;
  // The personal subscriptions signed in on this supervisor: read at each report, never kept.
  const subscriptions = new Subscriptions({ configDir: dir, codexPath: () => detected.codexPath, env });
  // Only the container runner under gVisor reports or enrolls one; the bare install and runc keep serving with the machine's own logins.
  const personalHost = () => runtime === "runsc";
  const withSubscriptions = async (clis: typeof detected.clis) => {
    if (!personalHost()) return clis;
    const signedIn = await subscriptions.status();
    return { ...clis, ...(signedIn.length ? { subscriptions: signedIn } : {}) };
  };
  // Dispand's word on each personal grant, asked before every request its relay sends.
  const grantChecks = new GrantChecks((msg) => conn.reply(msg));
  /** One credential source per harness and enrolled identity; each app-server on a login store waits its turn there (`Subscriptions.codexStore`). */
  const credentials = new Map<string, CodexSubscription | ClaudeSubscription>();
  const credential = (harness: SubscriptionHarness, enrollmentId: string) => {
    const enrollment = readEnrollment(dir, harness);
    if (enrollment?.enrollmentId !== enrollmentId) return undefined;
    const key = `${harness}:${enrollment.identity}`;
    let source = credentials.get(key);
    if (!source) {
      // Dispand hears of each change at once, both ways: the subscriber's card follows the login.
      const told = {
        onSignInNeeded: () => void subscriptions.signInNeeded(harness, (m) => conn.reply(m)),
        onServesAgain: () => void subscriptions.report((m) => conn.reply(m)),
      };
      source =
        harness === "codex"
          ? new CodexSubscription({ subscriptions, configDir: dir, codexPath: () => detected.codexPath, env, identity: enrollment.identity, ...told })
          : new ClaudeSubscription({ subscriptions, configDir: dir, identity: enrollment.identity, ...told });
      credentials.set(key, source);
    }
    return source;
  };

  const sharedState = runnerStateDir(env);
  const { ownState, codexCopies } = await clearLeft(sharedState, dir);

  // The machine's own MCP servers (runner tools): the only commands started for a session's tools.
  const local = config.mcpServers ?? {};
  /**
   * What a tool message names: one of the machine's own servers, or a plugin's stdio server,
   * launched only as this machine's record allows (`plugin-servers.ts`). Its key, the name its
   * errors give, and how to start it (or why not, in the runner's words).
   */
  const target = (tool: string | PluginServer) => {
    if (typeof tool !== "string") {
      // A plugin's code (from Dispand): in the image, in a worker of its own, gone after the call.
      const server = async () => {
        const launch = await launchPluginServer(config, sharedState, tool, (id) => fetchPlugin(config.server, token, id));
        if (!sandbox) return { s: launch, done: async () => {} };
        const served = await serveInWorker(sandbox, launch, config.roots[0]!);
        return { s: served.launch, done: () => served.remove().catch(() => undefined) };
      };
      return { key: `plugin:${tool.tool}`, name: tool.plugin, server };
    }
    // The machine's own servers (its config): on the machine, as its owner set them.
    const server = Object.hasOwn(local, tool) ? local[tool] : undefined;
    return {
      key: tool,
      name: tool,
      server: async () => (server ? { s: server, done: async () => {} } : Promise.reject(new Error(`this runner has no MCP server ${tool} in its config`))),
    };
  };
  /** Tools being listed: one listing per tool at a time, so the server can't pile up processes. */
  const listing = new Set<string>();
  const discover = (requestId: string, tool: string | PluginServer) => {
    const { key, name, server } = target(tool);
    if (listing.has(key)) return conn.reply({ type: "tool.discovered", requestId, error: `the MCP server ${name} is already being listed` });
    listing.add(key);
    void server()
      .then(({ s, done }) => withCleanup(discoverTool(name, s), done))
      .then(
        (actions) => conn.reply({ type: "tool.discovered", requestId, actions }),
        (err: unknown) => conn.reply({ type: "tool.discovered", requestId, error: (err as Error).message }),
      )
      .finally(() => listing.delete(key));
  };

  /** Tools being called for a poll: one call per tool at a time. */
  const calling = new Set<string>();
  const call = (requestId: string, tool: string | PluginServer, action: string, args: Record<string, unknown>) => {
    const { key, name, server } = target(tool);
    if (calling.has(key)) return conn.reply({ type: "tool.called", requestId, error: `the MCP server ${name} is already being called` });
    calling.add(key);
    // The machine's config and every link out of it, and the credentials' values, read now.
    const machine = machineConfigPaths(dir, env);
    const claudeDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const credentials = [
      join(dir, "config.json"),
      join(claudeDir, ".credentials.json"),
      join(claudeDir, "settings.json"),
      join(env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"),
      ...subscriptionLogins(dir),
    ];
    const guard = { forbidden: codexDenied([...machine, ...credentials]), secrets: [token, ...credentialValues(credentials)] };
    void server()
      .then(({ s, done }) => withCleanup(callTool(name, s, action, args, guard), done))
      .then(
        ({ content, isError, hasMore }) => conn.reply({ type: "tool.called", requestId, content, isError, ...(hasMore ? { hasMore } : {}) }),
        (err: unknown) => conn.reply({ type: "tool.called", requestId, error: (err as Error).message }),
      )
      .finally(() => calling.delete(key));
  };

  const native = prepareSkillshare(dir, config.pluginTargets, env);
  const plugins = new NativePlugins(native.targets, native.env);
  const conn: Connection = new Connection({
    server: config.server,
    token,
    container: !!image,
    seqPath: join(state, "state.json"),
    backlogPath: join(state, "backlog.jsonl"),
    hello: async () => {
      const clis = await withSubscriptions(detected.clis);
      return { type: "hello", runnerVersion: pkg.version, clis, tools: Object.keys(local), sessions: sessions.connected() };
    },
    onMessage: (msg) => {
      if (msg.type === "subscription.enrolled") return subscriptions.enrolled(msg);
      if (msg.type === "grant.checked") return grantChecks.checked(msg);
      if (msg.type === "grant.end") return sessions.endGrant(msg.grantId);
      // The image starts what the server asks only once this host passed its self-test, and no native plugin operation.
      const refused = image && (!verified || msg.type === "plugin.request") ? refuseLaunch(msg) : undefined;
      if (refused) return "reply" in refused ? conn.reply(refused.reply) : conn.emit(refused.sessionId, refused.event);
      if (msg.type === "clis.request") {
        // One detection and one subscription read however many ask at once.
        refreshing ??= detectClis(env, keyNames, !!image)
          .then(async (result) => ({ clis: await withSubscriptions((detected = result).clis) }))
          .finally(() => {
            refreshing = undefined;
          });
        void refreshing.then(
          ({ clis }) => conn.reply({ type: "clis.replied", requestId: msg.requestId, clis }),
          () => conn.reply({ type: "clis.replied", requestId: msg.requestId, error: "Could not refresh installed CLIs" }),
        );
        return;
      }
      if (msg.type === "commands.request") {
        const catalog = msg.sessionId
          ? sessions.commands(msg.sessionId)
          : inWorker((launch, cwd) =>
              discoverCommands(msg.harness, msg.harness === "codex" ? detected.codexPath : detected.claudePath, env, cwd ?? config.roots[0]!, launch),
            );
        void Promise.all([catalog, plugins.request({ action: "list" })])
          .then(([commands, report]) =>
            stagedSources(commandSources(commands, msg.harness, report), msg.sessionId ? sessions.stagedPackages(msg.sessionId) : []),
          )
          .then(
            (commands) => conn.reply({ type: "commands.replied", requestId: msg.requestId, commands }),
            () => conn.reply({ type: "commands.replied", requestId: msg.requestId, error: "Could not discover commands from the CLI" }),
          );
        return;
      }
      if (msg.type === "models.request") {
        void inWorker((launch, cwd) => discoverModels(msg.harness, msg.harness === "codex" ? detected.codexPath : detected.claudePath, env, launch, cwd)).then(
          (models) => conn.reply({ type: "models.replied", requestId: msg.requestId, models }),
          () => conn.reply({ type: "models.replied", requestId: msg.requestId, error: "Could not discover models from the CLI" }),
        );
        return;
      }
      if (msg.type === "plugin.request") {
        void plugins.request(msg.operation).then((report) => conn.reply({ type: "plugin.replied", requestId: msg.requestId, report }));
        return;
      }
      if (msg.type === "tool.discover") return discover(msg.requestId, msg.tool);
      if (msg.type === "tool.call") return call(msg.requestId, msg.tool, msg.action, msg.arguments);
      // In order per session (`Sessions.handle`): one session's slow start holds up no other.
      sessions.receive(msg).catch((err: unknown) => console.error("dispand-runner:", err));
    },
    // Dispand has been unreachable too long: stop working rather than keep piling up events.
    onBacklogFull: () => sessions.stopAll("Dispand unreachable: the runner's backlog is full"),
    // No relayed stream stays open without Dispand, and no check pending can pass.
    // Its sessions' tool grants are confirmed again by the next connection's catch-up.
    onDisconnect: (revoked) => (grantChecks.lost(), sessions.disconnected(revoked)),
  });
  // The image's sessions each run in a gVisor worker, mounting folders of its state volume (HOME).
  // gVisor where this host runs it, else runc with only the modes verified there (`sandbox/verified.ts`).
  const runtime = image ? await detectRuntime(image) : undefined;
  /** Set once this host passed the sandbox's self-test at this start: until then, the image starts nothing. */
  let verified = false;
  const sandbox = image
    ? new Sandbox({
        image,
        runtime: runtime!,
        stateDir: homedir(),
        stateSource: process.env.DISPAND_STATE_VOLUME || "dispand-runner",
        keys: config.modelKeys ?? {},
        hostAddresses: (process.env.DISPAND_HOST_ADDRESSES ?? "").split(/[\s,]+/).filter(Boolean),
      })
    : undefined;
  /**
   * A discovery's CLI (it can load native plugins): in the image, in a worker of its own with a
   * scratch folder, both gone after; on the bare install, on the machine as before.
   */
  const inWorker = async <T>(discover: (launch: Launch | undefined, cwd: string | undefined) => Promise<T>): Promise<T> => {
    if (!sandbox) return discover(undefined, undefined);
    const key = `discovery-${randomUUID()}`;
    const workspace = join(config.roots[0]!, "runs", key);
    const cliHome = join(config.roots[0]!, "cli", key);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    try {
      const worker = await sandbox.worker(workspace, cliHome);
      try {
        return await discover(worker.launch, workspace);
      } finally {
        await worker.remove().catch(() => undefined);
      }
    } finally {
      await Promise.all([workspace, cliHome].map((dir) => rm(dir, { recursive: true, force: true })));
    }
  };
  const sessions = new Sessions(config, (sessionId, event) => conn.emit(sessionId, event), {
    ...(sandbox ? { sandbox } : {}),
    nativePlugins: plugins,
    get claude() {
      return { claudePath: detected.claudePath, env };
    },
    get claudeVersion() {
      return detected.clis.claude;
    },
    get codex() {
      return detected.codexPath && detected.clis.codex ? { codexPath: detected.codexPath, env, version: detected.clis.codex.version } : undefined;
    },
    forbidden: machineConfigPaths(dir, env),
    resumeMap: join(state, "sessions.json"),
    accepting: () => !conn.backlogFull,
    onGap: () => conn.reconnect(INPUT_GAP, "input gap"),
    skills: { server: config.server, token, stateDir: ownState, pluginServersDir: sharedState },
    codexCopies,
    personal: { checks: grantChecks, credential },
    planLimits: (harness, limits) => conn.reply({ type: "plan.limits", harness, limits }),
  });
  // Stopping (within 10 s, well inside systemd's stop timeout): live CLIs are
  // aborted without errors, so Dispand resumes them once the runner is back.
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void shutdown(sessions, conn, 10_000).finally(() => process.exit(0));
    });
  }
  // Printed once the handlers are in place: from this line on, a signal stops the runner cleanly.
  startUpdates(config.server, token, dir);
  // What a previous run left (killed with workers running): gone, as the runtime confirms, before
  // any session or resume is accepted, so no conversation's storage is attached to two workers.
  // Started now, awaited by every worker: without Docker, the runner still pairs and connects, and starts no worker.
  const checked = sandbox
    ?.sweep()
    .then(
      (swept) => swept > 0 && console.log(`dispand-runner: removed ${swept} worker(s) a previous run left`),
      (err: unknown) => console.error(`dispand-runner: can't clear the workers of a previous run, no worker will start: ${(err as Error).message}`),
    )
    .then(async () => {
      // Does this host give what the sandbox contract needs? Checked at each start, in a probe worker.
      const key = `self-test-${randomUUID()}`;
      const workspace = join(config.roots[0]!, "runs", key);
      const cliHome = join(config.roots[0]!, "cli", key);
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      const failed = await withCleanup(sandbox.selfTest(workspace, cliHome, join(dir, "config.json")), () =>
        Promise.all([workspace, cliHome].map((d) => rm(d, { recursive: true, force: true }))),
      );
      if (failed.length > 0) console.error(`dispand-runner: this host failed the sandbox self-test (${failed.join(", ")}): every session is refused`);
      else console.log(`dispand-runner: sandbox self-test passed on ${sandbox.runtime}`);
      verified = failed.length === 0;
    })
    .catch((err: unknown) => console.error(`dispand-runner: the sandbox self-test didn't run, every session is refused: ${(err as Error).message}`));
  // `dispand-runner enroll` on this machine reaches Dispand through this runner's connection.
  await serveControl(controlSocket(dir), ({ harness, challenge }) =>
    personalHost()
      ? subscriptions.enroll(harness, challenge, (m) => conn.reply(m))
      : Promise.resolve({
          ok: false,
          message: "this runner can't enroll a subscription: personal subscriptions run only in the container runner under gVisor",
        }),
  ).catch((err: unknown) => console.error(`dispand-runner: \`dispand-runner enroll\` can't reach this runner: ${(err as Error).message}`));
  // Connected once the check has settled: Dispand resumes lost sessions as soon as the runner says hello.
  await checked;
  conn.start();
  console.log(`dispand-runner ${pkg.version}: connecting to ${config.server}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") await pair(rest);
else if (command === "run") await run(rest);
else if (command === "allow-plugin") await allowPlugin(rest);
else if (command === "model-key") await modelKey(rest);
else if (command === "sign-in") await signIn(rest);
else if (command === "enroll") await enroll(rest);
// Started by a session's CLI in place of a runner tool (`mcp.ts` `mcpConfigFor`), never by hand.
else if (command === "mcp-proxy") {
  let spec: ProxySpec;
  try {
    spec = ProxySpec.parse(JSON.parse(process.env[PROXY_SPEC] ?? ""));
  } catch {
    fail("mcp-proxy is started by a session, with its spec");
  }
  // Its server gone and every line written out, the proxy goes too, whatever the CLI still holds open.
  process.exit(await runProxy(spec, process.env[PROXY_TOKEN]));
} else if (command === "native-plugins") {
  const { values } = parseArgs({ args: rest, options: { config: { type: "string" } } });
  const dir = values.config ? resolve(values.config) : configDir();
  const path = join(dir, "config.json");
  const config = loadConfig(path, codexEnv(claudeEnv()));
  writeDurable(path, `${JSON.stringify({ ...config, pluginTargets: "managed" }, null, 2)}\n`);
  console.log("Native plugin support enabled; restart the runner to use it. Each installation requires approval in Dispand.");
} else fail(USAGE);
