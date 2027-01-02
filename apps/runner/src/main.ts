import "./dispatcher.ts";
import { commandSources, discoverCommands } from "./commands.ts";
import { stagedSources } from "./native-skills.ts";
import { discoverModels } from "./models.ts";
// The runner's command line: `pair` once (install.sh runs it), then `run` (the systemd user unit), and `move` when its workspace is moved.
import { startUpdates } from "./updates.ts";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { createInterface } from "node:readline/promises";
import { canonicalEntry, contentDigest } from "@dispand/runner-protocol/digest";
import { checkPluginFiles, type FetchedPlugin, fetchPlugin, launchPluginServer } from "./plugin-servers.ts";
import { claudeEnv, codexEnv, configDir, loadConfig, PLUGIN_NAME, loadToken, machineConfigPaths, runnerStateDir, serverUrl, stateDir } from "./config.ts";
import { callTool, credentialValues, discoverTool } from "./mcp.ts";
import { PROXY_SPEC, PROXY_TOKEN, ProxySpec, runProxy } from "./mcp-proxy.ts";
import { codexDenied } from "./boundary.ts";
import { clearLeft } from "./left.ts";
import { Connection } from "./connection.ts";
import { atLeast, ID, INPUT_GAP, MIN_CLAUDE, type PluginServer } from "@dispand/runner-protocol";
import { protocolString } from "./sanitize.ts";
import { removed, Sessions, withCleanup } from "./sessions.ts";
import { claudeTokenProblem, onTerminal, tokenFromScreen, typedLine } from "./sign-in.ts";
import { codexRequired, codexStatus } from "./codex/version.ts";
import { NativePlugins } from "./plugins.ts";
import { prepareSkillshare } from "./skillshare.ts";
import { type Drain, stopOnSignals } from "./drain.ts";
import { shutdown } from "./shutdown.ts";
import { writeDurable } from "./durable.ts";
import { ENROLLMENT_CHALLENGE, pairCommand } from "./pair.ts";
import { refuseLaunch, workerImage } from "./image-gate.ts";
import { ensureClaudeCode } from "./claude-code.ts";
import { selfTest } from "./sandbox/self-test.ts";
import { detectRuntime, type Launch, Sandbox } from "./sandbox/worker.ts";
import { serveInWorker, startLocal } from "./sandbox/plugins.ts";
import { selfContainer } from "./sandbox/egress.ts";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { DAY_MS, LastUse } from "./cleanup.ts";
import { sendDiskReport } from "./disk.ts";
import {
  CODEX_STORE_CONFIG,
  markCodexSignIn,
  readEnrollment,
  signedInHere,
  subscriptionEnv,
  subscriptionsDir,
  subscriptionLogins,
  Subscriptions,
  writeClaudeLogin,
} from "./subscriptions/supervisor.ts";
import { askControl, controlSocket, serveControl } from "./subscriptions/control.ts";
import { GrantChecks, type SubscriptionHarness } from "./subscriptions/relay.ts";
import { CodexSubscription } from "./codex/personal.ts";
import { ClaudeSubscription } from "./claude-personal.ts";
import { BrowserWatches } from "./browser-watch.ts";

const USAGE = `Usage:
  [DISPAND_MODEL_KEY=<key>] dispand-runner model-key [--config <dir>] anthropic|openai
    (without DISPAND_MODEL_KEY, the key is read from stdin; an empty key removes it)
  [DISPAND_MACHINE_NAME=<name>] [DISPAND_PAIR_APPROVER=<email>] [DISPAND_PAIR_CONFIRM=1] dispand-runner pair [--config <dir>] --server <url> --root <dir> [--root <dir>...]
    (shows a link where a manager approves this machine in Dispand, waits for the approval, then shows who
    approved it and for which workspace, and saves the pairing once confirmed: on this terminal, or on stdin
    with DISPAND_PAIR_CONFIRM=1; by DISPAND_PAIR_APPROVER, the approver's email; else, with neither, when the approver may
    manage the workspace's runners)
  dispand-runner move [--config <dir>] --server <url>
    (takes this runner, as it is, to the address its workspace was moved to)
  dispand-runner run [--config <dir>]
  dispand-runner sign-in [--config <dir>] codex [-- <the CLI's login flags>]
    (Codex's own login, into the runner's supervisor-only store: run it on the machine, over SSH or its console)
  [DISPAND_CLAUDE_TOKEN=<token>] dispand-runner sign-in [--config <dir>] [--paste] claude-code
    (with stdin and stdout on a terminal, runs Claude's own sign-in, \`claude setup-token\`, and stores the token it prints in the
    supervisor-only store; with the variable, piped stdin or --paste, takes a token from \`claude setup-token\` instead.
    Both sign-ins then enroll with the challenge the pairing's approval carried, if any)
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
  return typedLine(prompt);
}

/** Where `pair` keeps what the server named at pairing: the runner image it runs, and any enrollment challenge. */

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
  // The lines logged hold only what `pair.ts` checked: a code of its pattern, our registry's image.
  await pairCommand(args, { usage: USAGE, ownImage, log: (line) => console.log(line), stop: fail }); // NOSONAR
  const { values } = parseArgs({ args, options: { config: { type: "string" } }, strict: false });
  await reloadRunner(typeof values.config === "string" ? resolve(values.config) : configDir());
}

/** Stops a command that needs this machine's pairing, when it has none. */
function requirePaired(dir: string): void {
  if (!existsSync(join(dir, "config.json"))) fail("this runner isn't paired yet: run dispand-runner pair first");
}

/** Has the running runner, if any, start over with its config as it is now: whether one was there. One that refuses stops the command, its config written. */
async function reloadRunner(dir: string): Promise<boolean> {
  const answer = await askControl(controlSocket(dir), { kind: "reload", harness: "", challenge: "" }).catch(() => null);
  if (answer && !answer.ok) fail(`the running runner didn't start over (${answer.message}). Its config is written: restart the runner for it to take effect.`);
  return answer !== null;
}

/**
 * `move`: takes this runner to `--server`, where a copy of its workspace was loaded: only the address in its config changes, so it is the
 * same runner there, with its token, its sign-ins and its state. A Dispand that doesn't know that token changes nothing.
 */
async function move(args: string[]) {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, server: { type: "string" } } });
  if (!values.server) fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  requirePaired(dir);
  let server: string;
  try {
    server = serverUrl(values.server);
  } catch (err) {
    fail((err as Error).message);
  }
  const token = loadToken(dir);
  const config = loadConfig(join(dir, "config.json"), codexEnv(claudeEnv()));
  // The runner's control channel, which needs no session protocol: 401 for a token it doesn't have, 400 for this ask, which names no build.
  // Only a Dispand that knows this token tells it from another one: whatever answers both alike isn't proof.
  const ask = (bearer: string) =>
    // the server is the Dispand address the operator gave `move`, on this machine (a Semgrep SSRF false positive)
    // nosemgrep
    fetch(new URL("/runner/update", server), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${bearer}` },
    }).catch((err: unknown) => fail(`can't reach ${server}: ${(err as Error).message}. Nothing was changed.`));
  const [own, other] = [await ask(token), await ask(randomUUID())];
  if (own.status === 401) fail(`the Dispand at ${server} doesn't know this runner: load the copy of its workspace there first. Nothing was changed.`);
  if (own.status !== 400 || other.status !== 401)
    fail(`${server} doesn't answer as a Dispand that knows this runner (HTTP ${own.status}). Nothing was changed.`);
  writeDurable(join(dir, "config.json"), `${JSON.stringify({ ...config, server }, null, 2)}\n`, 0o600);
  const running = await reloadRunner(dir);
  console.log(running ? `This runner now connects to ${server}.` : `This runner connects to ${server} once it is started.`);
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
  requirePaired(dir);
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
  requirePaired(dir);
  const config = loadConfig(path, codexEnv(claudeEnv()));
  const key = await secretInput("DISPAND_MODEL_KEY", `${provider} API key: `);
  const modelKeys = { ...config.modelKeys };
  if (key) modelKeys[provider] = key;
  else delete modelKeys[provider];
  writeDurable(path, `${JSON.stringify({ ...config, modelKeys }, null, 2)}\n`, 0o600);
  console.log(`${key ? "Set" : "Removed"} this runner's ${provider} key; restart the runner to use it.`);
}

/** Where a person gets an enrollment challenge, in Dispand. */
const ENROLL_WHERE = "in Dispand, open Harnesses, then Runners, then this runner, and choose Enroll my subscription";
const CLI_NAME = { codex: "Codex", "claude-code": "Claude Code" } as const;

/**
 * `sign-in <harness>`: into the supervisor's store for personal subscriptions (never the CLI's
 * default home, which other sessions use). Codex: its own login flow, whose link and code go from
 * the CLI straight to this terminal. Claude Code: a `claude setup-token` token, never on argv.
 */
async function signIn(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" }, paste: { type: "boolean" } }, allowPositionals: true });
  const [named, ...flags] = positionals;
  const harness = named === "claude" ? "claude-code" : named;
  if (harness !== "codex" && harness !== "claude-code") fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  if (harness === "claude-code") {
    if (flags.length) fail(USAGE);
    const token = await claudeToken(dir, values.paste === true);
    const problem = claudeTokenProblem(token);
    if (problem) fail(`Not signed in: ${problem}.`);
    writeClaudeLogin(dir, token);
    return signedIn(dir, harness);
  }
  if (values.paste) fail(USAGE);
  const env = subscriptionEnv(dir, harness);
  mkdirSync(env.CODEX_HOME!, { recursive: true, mode: 0o700 });
  writeDurable(join(env.CODEX_HOME!, "config.toml"), CODEX_STORE_CONFIG, 0o600);
  const cli = findOnPath("codex");
  if (!cli) fail("Not signed in: there is no codex on this runner's PATH.");
  const code = await new Promise<number>((done) =>
    spawn(cli, ["login", ...flags], { env, stdio: "inherit" })
      .once("exit", (c) => done(c ?? 1))
      .once("error", () => done(1)),
  );
  if (code !== 0) fail("Not signed in: Codex's sign-in didn't complete. Run `dispand-runner sign-in codex` to start again.");
  // Marked once signed in, which a renewal never does: the runner's kept Codex identity stops here (`Subscriptions.keepOver`).
  markCodexSignIn(dir);
  await signedIn(dir, harness);
}

/**
 * Claude Code's long-lived token. Given (DISPAND_CLAUDE_TOKEN, piped stdin or --paste): read as it is, never from argv.
 * Else, with stdin and stdout on a terminal: from the runner's own `claude setup-token`, whose screens show here and whose output this
 * process reads in memory, so the person copies nothing.
 */
async function claudeToken(dir: string, paste: boolean): Promise<string> {
  // Both ends on a terminal: Claude's screen shows the token, which must not go to a file or a pipe.
  if (paste || process.env.DISPAND_CLAUDE_TOKEN !== undefined || !process.stdin.isTTY || !process.stdout.isTTY)
    return secretInput("DISPAND_CLAUDE_TOKEN", "Token from `claude setup-token`: ");
  const cli = findOnPath("claude");
  if (!cli)
    fail(
      "Not signed in: Claude Code isn't installed on this runner yet (the runner installs it when it starts). Start the runner and run this again, or paste a token from `claude setup-token` with `dispand-runner sign-in claude-code --paste`.",
    );
  // A config folder of its own, removed once it ends: `setup-token` only prints the token, and nothing it keeps stays.
  mkdirSync(subscriptionsDir(dir), { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(subscriptionsDir(dir), "setup-token-"));
  const env = { ...subscriptionEnv(dir, "claude-code"), CLAUDE_CONFIG_DIR: home };
  let shown: { code: number; token?: string };
  try {
    // util-linux `script`: BSD `script`, on a Mac, takes no command with -c.
    const script = process.platform === "linux" ? findOnPath("script") : undefined;
    if (script) {
      const { code, screen } = await onTerminal(script, [cli, "setup-token"], env);
      shown = { code, token: tokenFromScreen(screen) };
      // What follows starts on a line of its own, wherever Claude left the cursor.
      process.stdout.write("\n");
    } else {
      // shortcut: without util-linux `script` nothing can read its screen, and the person pastes the token it prints.
      shown = await new Promise((done) =>
        spawn(cli, ["setup-token"], { env, stdio: "inherit" })
          .once("exit", (code) => done({ code: code ?? 1 }))
          .once("error", () => done({ code: 1 })),
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  if (shown.token) return shown.token;
  if (shown.code !== 0) fail("Not signed in: the sign-in stopped before Claude gave a token. Run `dispand-runner sign-in claude-code` to start again.");
  return typedLine("Paste the token it printed (it starts with sk-ant-oat): ");
}

/**
 * The end of a sign-in: tells the running runner, so Dispand's card moves on; then enrolls at once with the
 * challenge the pairing's approval carried, if any, else says how to enroll.
 */
async function signedIn(dir: string, harness: "codex" | "claude-code") {
  await tellRunner(dir, harness);
  const stored = existsSync(join(dir, ENROLLMENT_CHALLENGE));
  if (!stored) {
    console.log(`Signed in to ${CLI_NAME[harness]} on this runner. Next, ${ENROLL_WHERE}, then run \`dispand-runner enroll ${harness}\` here.`);
    return;
  }
  console.log(`Signed in to ${CLI_NAME[harness]} on this runner. Enrolling it with the challenge from the pairing…`);
  const problem = await confirmEnrollment(dir, harness, readFileSync(join(dir, ENROLLMENT_CHALLENGE), "utf8").trim());
  if (problem) fail(`Signed in, not enrolled: ${problem}`);
}

/** Asks the running runner to tell Dispand of the new sign-in now, so its card moves on; not running, it tells at its start. */
async function tellRunner(dir: string, harness: string) {
  await askControl(controlSocket(dir), { kind: "report", harness, challenge: "" }).catch(() => undefined);
}

/** `enroll <harness>`: confirms Dispand's enrollment challenge (from the environment or stdin, never argv) through the running runner. */
async function enroll(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: { config: { type: "string" } }, allowPositionals: true });
  const [harness, ...extra] = positionals;
  if ((harness !== "codex" && harness !== "claude-code") || extra.length) fail(USAGE);
  const dir = values.config ? resolve(values.config) : configDir();
  // The one the pairing's approval carried, if any; else typed, once signed in (the running runner checks that too).
  const stored = join(dir, ENROLLMENT_CHALLENGE);
  const given = process.env.DISPAND_ENROLLMENT_CHALLENGE !== undefined || existsSync(stored);
  const notSignedIn = `Not enrolled: ${CLI_NAME[harness]} isn't signed in on this runner yet. Run \`dispand-runner sign-in ${harness}\` first.`;
  if (!given && !signedInHere(dir, harness)) fail(notSignedIn);
  const challenge =
    process.env.DISPAND_ENROLLMENT_CHALLENGE === undefined && existsSync(stored)
      ? readFileSync(stored, "utf8").trim()
      : await secretInput("DISPAND_ENROLLMENT_CHALLENGE", "Enrollment challenge: ");
  if (!challenge && !signedInHere(dir, harness)) fail(notSignedIn);
  if (!challenge) fail(`Not enrolled: no challenge. To get one, ${ENROLL_WHERE}, then run this again and paste it.`);
  const problem = await confirmEnrollment(dir, harness, challenge);
  if (problem) fail(`Not enrolled: ${problem}`);
}

/** Has the running runner confirm `challenge` with Dispand: prints the enrollment, or returns why there is none and what to do. */
async function confirmEnrollment(dir: string, harness: "codex" | "claude-code", challenge: string): Promise<string | undefined> {
  let answer: Awaited<ReturnType<typeof askControl>>;
  try {
    answer = await askControl(controlSocket(dir), { harness, challenge });
  } catch {
    return `can't reach the running runner: start it (\`dispand-runner run\`), then run \`dispand-runner enroll ${harness}\``;
  }
  // Spent once Dispand answered it, bound or refused (expired, another person's): the next try asks for a fresh
  // one. Kept when it never reached Dispand (not signed in yet, not connected), to try again.
  if (answer.ok || answer.spent) rmSync(join(dir, ENROLLMENT_CHALLENGE), { force: true });
  if (answer.ok) {
    console.log(answer.message);
    return undefined;
  }
  return answer.spent ? `${answer.message}. For a new challenge, ${ENROLL_WHERE}, then run \`dispand-runner enroll ${harness}\`` : answer.message;
}

/** A wait before any session: Node as PID 1 has no default SIGTERM, and `docker stop` must end it. */
async function stoppable<T>(wait: () => Promise<T>): Promise<T> {
  const stop = () => process.exit(0);
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try {
    return await wait();
  } finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
  }
}

/** Removes the run folders nobody used for `keepRunsDays` days, once a day; the sweep now only dates them. `swept` after each. */
async function cleanUpDaily(sessions: Sessions, swept: () => void): Promise<never> {
  for (;;) {
    await sessions.cleanUpRuns();
    swept();
    await sleep(DAY_MS, undefined, { ref: false });
  }
}

/** Starts this process over in its place, with the config as it is now: what it is and where it connects are read once, at its start. */
const startOver = () => process.execve!(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)]);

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
    await stoppable(async () => {
      console.log(`dispand-runner: not paired yet, waiting for \`dispand-runner pair\` to write ${join(dir, "config.json")}`);
      while (!existsSync(join(dir, "config.json"))) await new Promise((r) => setTimeout(r, 1000));
    });
  }
  const config = loadConfig(join(dir, "config.json"), env);
  const token = loadToken(dir);
  // This pairing's own state (seq, backlog, resume map): a new pairing never sees another's.
  const state = stateDir(dir);
  // Read before the connection rewrites the backlog there: with no time on record, the state files' dates tell whether the clock is behind.
  const lastUse = new LastUse(join(state, "last-use.json"));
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
  const target = (tool: string | PluginServer, poll = false) => {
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
    // The machine's own servers (its config): on the machine, as its owner set them, or in a worker of its own from their image.
    return {
      key: tool,
      name: tool,
      server: () => startLocal(tool, local, sandbox, config.roots[0]!, poll),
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
    const { key, name, server } = target(tool, true);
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
  /** Set once a signal started the drain (`drain.ts`). */
  let draining: Drain | undefined;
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
      if (msg.type === "runner.hold") return draining?.holdNow();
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
      if (msg.type === "plugin.request")
        return void plugins.request(msg.operation).then((report) => conn.reply({ type: "plugin.replied", requestId: msg.requestId, report }));
      if (msg.type === "tool.discover") return discover(msg.requestId, msg.tool);
      if (msg.type === "tool.call") return call(msg.requestId, msg.tool, msg.action, msg.arguments);
      if (msg.type === "files.fetch") return void sessions.fetchFiles(msg).then((reply) => conn.reply(reply));
      if (msg.type === "session.narrow") return conn.reply(sessions.narrow(msg));
      if (msg.type === "files.send") return void sessions.handBackFile(msg).then((reply) => conn.reply(reply));
      if (msg.type === "browser.watch") return watches.watch(msg.sessionId, msg.seconds);
      if (msg.type === "check.run") return void sessions.runCheck(msg).then((reply) => conn.reply(reply));
      if (msg.type === "check.stop") return sessions.stopCheck(msg);
      // In order per session (`Sessions.handle`): one session's slow start holds up no other.
      sessions.receive(msg).catch((err: unknown) => console.error("dispand-runner:", err));
    },
    onReady: () => void sendDiskReport(config, sessions, conn),
    // Dispand has been unreachable too long: stop working rather than keep piling up events.
    onBacklogFull: () => sessions.stopAll("Dispand unreachable: the runner's backlog is full"),
    // No relayed stream stays open without Dispand, and no check pending can pass.
    // Its sessions' tool grants are confirmed again by the next connection's catch-up.
    onDisconnect: (revoked) => (grantChecks.lost(), sessions.disconnected(revoked)),
  });
  // The image's sessions each run in a gVisor worker, mounting folders of its state volume (HOME).
  // gVisor where this host runs it, else runc with only the modes verified there (`sandbox/verified.ts`).
  const runtime = image ? await stoppable(() => detectRuntime(image)) : undefined;
  /** Set once this host passed the sandbox's self-test at this start: until then, the image starts nothing. */
  let verified = false;
  const sandbox = image
    ? new Sandbox({
        image,
        runtime: runtime!,
        stateDir: homedir(),
        stateSource: process.env.DISPAND_STATE_VOLUME || "dispand-runner",
        keys: config.modelKeys ?? {},
        limits: config.workerLimits,
        personalInternet: config.personalInternet,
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
    lastUse,
    accepting: () => !conn.backlogFull,
    onGap: () => conn.reconnect(INPUT_GAP, "input gap"),
    skills: { server: config.server, token, stateDir: ownState, pluginServersDir: sharedState },
    codexCopies,
    personal: { checks: grantChecks, credential },
    planLimits: (harness, limits, enrollmentId) => conn.reply({ type: "plan.limits", harness, limits, ...(enrollmentId ? { enrollmentId } : {}) }),
  });
  // A restart with a new config aborts live CLIs without errors (within 10 s), so Dispand resumes them once the runner is back.
  let stopping = false;
  const stop = (then: () => void) => {
    if (!stopping) void shutdown(sessions, conn, 10_000).finally(then);
    stopping = true;
  };
  stopOnSignals(sessions, conn, (d) => (draining = d));
  const watches = new BrowserWatches(sessions.toolsOf.bind(sessions), conn.reply.bind(conn));
  // Printed once the handlers are in place: from this line on, a signal stops the runner cleanly.
  startUpdates(config.server, token, dir);
  // What a previous run left (killed with workers running): gone, as the runtime confirms, before
  // any session or resume is accepted, so no conversation's storage is attached to two workers.
  // Its hello says that none of their sessions is here any more: it connects only once that is so, retrying until Docker says it is.
  const sweep = async () => {
    const swept = await sandbox!.sweep();
    if (swept > 0) console.log(`dispand-runner: removed ${swept} worker(s) a previous run left`);
  };
  const checked =
    sandbox &&
    removed({ remove: sweep }, "a previous run").then(() =>
      selfTest(sandbox, config.roots[0]!, join(dir, "config.json"), (passed) => {
        verified = passed;
        sandbox.pullTools(Object.values(local), passed);
      }),
    );
  // `dispand-runner enroll` on this machine reaches Dispand through this runner's connection.
  await serveControl(controlSocket(dir), ({ kind, harness, challenge }) =>
    kind === "reload"
      ? // Once the command that asked has its answer.
        (setTimeout(() => stop(startOver), 100), Promise.resolve({ ok: true, message: "The runner starts over with its config." }))
      : personalHost()
        ? kind === "report"
          ? subscriptions.report((m) => conn.reply(m)).then(() => ({ ok: true, message: "Dispand was told." }))
          : subscriptions.enroll(harness, challenge, (m) => conn.reply(m))
        : Promise.resolve({
            ok: false,
            message: "this runner can't enroll a subscription: personal subscriptions run only in the container runner under gVisor",
          }),
  ).catch((err: unknown) => console.error(`dispand-runner: \`dispand-runner enroll\` can't reach this runner: ${(err as Error).message}`));
  // Connected once the check has settled: Dispand resumes lost sessions as soon as the runner says hello.
  await checked;
  void cleanUpDaily(sessions, () => void sendDiskReport(config, sessions, conn));
  conn.start();
  console.log(`dispand-runner ${pkg.version}: connecting to ${config.server}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") await pair(rest);
else if (command === "move") await move(rest);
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
  requirePaired(dir);
  const config = loadConfig(path, codexEnv(claudeEnv()));
  writeDurable(path, `${JSON.stringify({ ...config, pluginTargets: "managed" }, null, 2)}\n`);
  console.log("Native plugin support enabled; restart the runner to use it. Each installation requires approval in Dispand.");
} else fail(USAGE);
