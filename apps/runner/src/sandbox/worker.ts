// One worker container per session: the CLI and every process it starts run there, never in
// the supervisor. The sandbox contract (docs/security/sessions.md) is what this file keeps:
// non-root, read-only image, no capability, no network, only the conversation's own storage
// mounted, nothing of the supervisor's environment, and teardown confirmed by the runtime.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { BlockList, isIP } from "node:net";
import { basename, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { claudeCodeDir, WORKER_CLAUDE_CODE } from "../claude-code.ts";
import { PINNED_IMAGE, type RunnerConfig } from "../config.ts";
import {
  checkDestination,
  type EgressOptions,
  guardedFetch,
  type HostAddresses,
  type Meter,
  hostAddressesFrom,
  OWNER_LABEL,
  selfContainer,
  type ModelKeys,
  type Narrowing,
  openEgress,
} from "./egress.ts";
import { writeDurable } from "../durable.ts";
import type { SubscriptionHarness } from "../subscriptions/relay.ts";
import { type CommandWorker, startCommandWorker } from "./command-worker.ts";
import { Told } from "../failure.ts";
import { gitRoute } from "./git-route.ts";

const run = promisify(execFile);

/** How a session starts its CLI: the machine's own `spawn`, or a worker's. */
export type Launch = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => ChildProcessWithoutNullStreams;

/** The Agent SDK's spawn option for a launch: the CLI runs where `launch` starts it, in `cwd` unless the SDK names one. */
export function spawnIn(launch: Launch | undefined, cwd: string) {
  return launch
    ? {
        spawnClaudeCodeProcess: ({
          command,
          args,
          cwd: at,
          env,
          signal,
        }: {
          command: string;
          args: string[];
          cwd?: string;
          env: NodeJS.ProcessEnv;
          signal: AbortSignal;
        }) => launch(command, args, { cwd: at ?? cwd, env, signal }),
      }
    : {};
}

/** The CLIs a worker runs, by the name they have on its PATH. */
const CLIS = new Set(["claude", "codex"]);
/** Set by the worker itself, never taken from the launch. */
const OWN = new Set(["HOME", "PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "TMPDIR", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]);
/**
 * The self-test's network checks, from inside a worker: metadata directly, metadata through its
 * route (refused), and each of the host's addresses given as arguments (`host:port`). A connect
 * and a refusal both mean the host answered: only silence (a timeout, no route) counts as no host.
 * Its positive control: the route answers and a closed port of the route's host refuses, so the
 * probe tells blocked from unreachable on this runtime; without one, no-host fails.
 */
export const ROUTE_CHECK_SCRIPT = `
const net = require("node:net");
const probe = (host, port) => new Promise((done) => { const s = net.connect({ host, port, timeout: 3000 }); const end = (v) => { s.destroy(); done(v); }; s.once("connect", () => end("open")); s.once("timeout", () => end("silent")); s.once("error", (e) => end(e.code === "ECONNREFUSED" ? "refused" : "silent")); });
(async () => {
  if ((await probe("169.254.169.254", 80)) !== "open") console.log("pass:no-direct-metadata");
  const proxy = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : undefined;
  if (proxy) {
    const status = await new Promise((done) => { const s = net.connect(Number(proxy.port), proxy.hostname, () => s.write("CONNECT 169.254.169.254:80 HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n")); let a = ""; s.on("data", (d) => { a += d; if (a.includes("\\r\\n")) { s.destroy(); done(a.split(" ")[1]); } }); s.on("error", () => done("")); s.setTimeout(5000, () => { s.destroy(); done(""); }); });
    if (status === "403") console.log("pass:metadata-refused-by-the-route");
  }
  const told = proxy !== undefined && (await probe(proxy.hostname, Number(proxy.port))) === "open" && (await probe(proxy.hostname, 1)) === "refused";
  let reached = false;
  for (const target of process.argv.slice(1)) { const i = target.lastIndexOf(":"); if ((await probe(target.slice(0, i), Number(target.slice(i + 1)))) !== "silent") reached = true; }
  if (told && !reached) console.log("pass:no-host");
})();`;
const ROUTE_CHECK = ROUTE_CHECK_SCRIPT.replace(/'/g, "'\\''");

/** Loopback answers from inside the worker itself, never from the host: left out of no-host's targets. */
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8);
LOOPBACK.addAddress("::1", "ipv6");

/** How many times a start asks for gVisor before it takes a failure for the host's own. */
const RUNTIME_TRIES = 5;

/**
 * Whether this host runs gVisor: registered with Docker, and a probe actually runs under it.
 * Otherwise runc, whose sessions are only the verified ones (`verified.ts`). Asked again when Docker
 * or the probe fails: runc for this whole run ends every subscription enrolled on the runner. A
 * full disk says nothing of the host, so it is waited out, however long.
 */
export async function detectRuntime(image: string, docker = "docker", waitMs = 2000): Promise<"runsc" | "runc"> {
  const env = { PATH: process.env.PATH, ...dockerEnv() };
  let told = false;
  for (let tries = 1; ;) {
    try {
      const { stdout } = await run(docker, ["info", "--format", "{{json .Runtimes}}"], { env });
      if (!Object.hasOwn(JSON.parse(stdout || "{}") as Record<string, unknown>, "runsc")) return "runc";
      await run(docker, ["run", "--rm", "--runtime", "runsc", "--network", "none", "--read-only", image, "true"], { env });
      return "runsc";
    } catch (err) {
      // Docker's words, in its client's stderr, which the error's message holds.
      if (/no space left on device/i.test((err as Error).message)) {
        if (!told) console.error("dispand-runner: this machine's disk is full, no room to start a worker under gVisor: connecting once there is");
        told = true;
      } else if (tries++ === RUNTIME_TRIES) return "runc";
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** What `Sandbox.selfTest` names when it couldn't run its checks, not when the host failed one. */
export const NOT_RUN = { hosts: "host-addresses", worker: "probe-worker" };

/** Every worker carries it. */
export const WORKER_LABEL = "dispand.runner.worker";
/** Each CLI's home in a worker: a tmpfs of its own at each launch, with only its transcripts bound in. */
export const CLI_HOMES = { claude: "/run/cli/claude", codex: "/run/cli/codex" } as const;

/**
 * Each worker's limits unless the runner's config (`workerLimits`) sets them: room for Claude Code
 * or Codex and an ordinary build. Its memory covers its tmpfs too; each tmpfs also has its own size.
 */
export const WORKER_LIMITS = { memory: "4g", cpus: 2, pids: 4096, tmpfs: "1g" };

/** `docker run`'s flags for a worker's limits and its tmpfs mounts; CPUs never past the host's, which Docker refuses. */
export function limitFlags(own: Partial<typeof WORKER_LIMITS> = {}, hostCpus = availableParallelism()): string[] {
  const { memory, cpus, pids, tmpfs } = { ...WORKER_LIMITS, ...own };
  return [
    // Swap equal to memory: the limit is the memory it may use, not twice that.
    ...["--memory", memory, "--memory-swap", memory, "--cpus", String(Math.min(cpus, hostCpus)), "--pids-limit", String(pids)],
    ...["--tmpfs", `/tmp:size=${tmpfs}`],
    ...Object.values(CLI_HOMES).flatMap((dst) => ["--mount", `type=tmpfs,dst=${dst},tmpfs-mode=1777,tmpfs-size=${tmpfs}`]),
  ];
}

/**
 * A runner tool's own worker (`sandbox.image` in the runner's config): a browser, or any server
 * that reads what the internet sends it. Fixed by the runner, never by its config or the server.
 */
export const TOOL_LIMITS = { memory: "1536m", pids: 512, scratch: "256m", tmpfs: "512m" };

export type SandboxOptions = {
  /** The worker image, by digest (`DISPAND_WORKER_IMAGE`). */
  image: string;
  /** The OCI runtime each launch names (`runsc`): a missing one fails the launch, never downgrades it. */
  runtime: string;
  /** The supervisor's state directory: every mounted folder is inside it, at the same path in the worker. */
  stateDir: string;
  /**
   * Where `stateDir` comes from on the Docker host: the named volume mounted there (`dispand-runner`),
   * or the host's absolute path for a bind mount. The supervisor's local config, never the server's.
   */
  stateSource: string;
  /** The runner's model keys (`modelKeys` in its config): the supervisor sends them on the worker's model operations, never to the worker. */
  keys?: ModelKeys;
  /**
   * Extra host addresses (`DISPAND_HOST_ADDRESSES`), on top of those a helper on the host's
   * network reads at each check: needed only where Docker's network isn't the machine's.
   */
  hostAddresses?: string[];
  /** The runner's config `personalInternet`: a personal worker that names its CLI (`commands`) gets a command worker. */
  personalInternet?: boolean;
  /** The runner's config `workerLimits`, over `WORKER_LIMITS`. */
  limits?: RunnerConfig["workerLimits"];
  /** Tests only: an existing network instead of the worker's own route through the supervisor. */
  network?: string;
  /** Tests only: where each provider's operations go. */
  origins?: EgressOptions["origins"];
  /** Tests only: variables the worker gets on top of its own (a model double's address). */
  extraEnv?: Record<string, string>;
  /** Tests only: Codex's model base URL when no route is opened (a model double's address). */
  openaiBaseUrl?: string;
  /** Tests only: the supervisor its workers belong to; otherwise the id kept in its state (`owner()`). */
  owner?: string;
  docker?: string;
};

export type Worker = {
  /** Its container's name. */
  name: string;
  /** A personal session's command worker (`commands`), which ends with this one. */
  commands?: CommandWorker;
  /** The CLI home the conversation's transcripts live in (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` under it). */
  claudeConfigDir: string;
  codexHome: string;
  launch: Launch;
  /** Codex's provider base URL through the supervisor, when the runner has an OpenAI key. */
  openaiBaseUrl?: string;
  /** A personal worker's one model transport: its grant's relay on the supervisor. */
  relayUrl?: string;
  /** A probe in this worker, under the same contract: the self-test's and the tests' checks, never a session's. */
  probe(argv: string[], env?: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams;
  /** The `docker run` that starts `argv` in this worker, for a caller that starts it itself (a plugin's stdio server). */
  command(argv: string[], cwd: string, env: NodeJS.ProcessEnv): { command: string; args: string[]; env: Record<string, string> };
  /** Removes the container and waits until the runtime says it is gone, with every process it held. */
  remove(): Promise<void>;
  /** Its address on its own network, read from the runtime once it runs (none before, or without a network of its own). */
  address(): Promise<string | undefined>;
};

/** Why a runner tool with its own image doesn't start: said before any session starts. */
export const TOOL_NEEDS_GVISOR =
  "this runner tool runs only in a worker of its own under gVisor, on the container runner: this runner doesn't run gVisor, so it can't offer it";

/** Added to each failed result of a runner tool with its own image: what its public-only route refuses, for the agent to tell the person. */
export const PUBLIC_ONLY_NOTE =
  "If this failed to reach an address: this tool runs on Dispand's runner, which lets it reach only public websites over https (port 443), and, in a session, http://localhost:<port>, which is that session's own worker (a server you started there, listening on 0.0.0.0). Other addresses on a private or local network, the runner's own machine, and plain http pages are refused by design, and show up as a connection or name resolution error such as net::ERR_TUNNEL_CONNECTION_FAILED or net::ERR_NAME_NOT_RESOLVED.";

/** Where a worker finds each of its conversation's native plugins: `<this>/<plugin id>`, read-only. */
export const NATIVE_PLUGINS = "/run/plugins";
/** Where a conversation's Codex requirements go in its worker: Codex's system configuration folder. */
export const CODEX_REQUIREMENTS = "/etc/codex";

/** A worker's address on its own network (named as the worker), read from the runtime once it runs, then kept (fixed for its life) until its removal starts. */
export function addressOn(docker: string, name: string, none: boolean): { read(): Promise<string | undefined>; revoke(): void } {
  let address: string | undefined;
  // Without a network of its own (a test's), it has none to give.
  let revoked = none;
  // One lookup at a time, whatever the requests waiting on it: a tool's worker can't make the supervisor fan out processes.
  let looking: Promise<void> | undefined;
  const lookup = async () => {
    const env = { PATH: process.env.PATH, ...dockerEnv() };
    const ip = await run(docker, ["inspect", "-f", `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, name], { env }).then(
      (o) => o.stdout.trim(),
      () => "",
    );
    // Revoked meanwhile: its network may already be another worker's.
    if (isIP(ip) === 4 && !revoked) address = ip;
  };
  return {
    read: async () => {
      if (address || revoked) return address;
      looking ??= lookup().finally(() => (looking = undefined));
      await looking;
      return address;
    },
    revoke: () => {
      revoked = true;
      address = undefined;
    },
  };
}

/** What `Sandbox.worker` takes besides its folders. */
type WorkerOptions = {
  model?: boolean;
  /** The public internet only, as a tool's worker: a worker that runs a Job's commit (a check, `check.ts`). */
  publicOnly?: boolean;
  /**
   * `workspace` a tmpfs of this size, for a worker that runs a Job's commit with no session (a check, `check.ts`): nothing
   * it writes reaches the host's disk, no transcripts are kept, and Docker keeps no log of it.
   */
  scratch?: string;
  /** The session's: refusals while it is held, and a report for each call its forwarder sends on the runner's key. */
  meter?: Meter;
  /**
   * A runner tool's own worker (`toolWorker`): from `image`, with `workspace` its only folder (no
   * transcripts, no Claude Code), the public internet only, `argv[0]` its entrypoint, and `TOOL_LIMITS`.
   */
  tool?: { image: string };
  /** A session's runner tool: the session's worker, which its route reaches at `localhost` (`EgressOptions.ownApp`). */
  ownApp?: () => Promise<string | undefined>;
  relay?: (req: IncomingMessage, res: ServerResponse) => void;
  /** A personal worker's CLI: with `personalInternet`, its commands run in a command worker (`command-worker.ts`). */
  commands?: SubscriptionHarness;
  /** This is a command worker: the run folder (and `readOnly`, `plugins`) its only storage, no transcripts, no Claude Code. */
  isCommandWorker?: boolean;
  plugins?: { pluginId: string; dir: string }[];
  /** A plugin's worker: the folder its server writes the files it returns in (`out-files.ts`), writable, at the same path. */
  outbox?: string;
  marketplace?: string;
  requirements?: string;
  /** A Job's session: its git reaches the hosts through the supervisor's route to its server's gateway (`git-route.ts`). */
  git?: { server: string; token: () => string | undefined };
  /** The session's outside access once its Job holds private code (`Narrowing`): every worker of the session shares it. */
  narrowing?: Narrowing;
  /** A session's: the run folder's cache (`CACHE_DIR`), where `npx` and Corepack keep and run what they download. */
  cache?: string;
};

export class Sandbox {
  private readonly options: SandboxOptions;

  /** The runner's config `personalInternet`: a personal session's commands run in a command worker. */
  get personalInternet(): boolean {
    return this.options.personalInternet === true;
  }

  constructor(options: SandboxOptions) {
    this.options = options;
    const uid = process.getuid?.() ?? 0;
    // The worker runs as the supervisor's own user, which owns the folders it mounts: never root.
    if (uid === 0) throw new Told("the runner's supervisor must not run as root: its workers run as its user");
  }

  /**
   * A worker for one session: `workspace` is its run folder, `cliHome` its transcripts' folder.
   * `relay`: a personal worker, whose only route is that relay (no proxy, none of the runner's keys).
   */
  async worker(workspace: string, cliHome: string, readOnly: string[] = [], options: WorkerOptions = {}): Promise<Worker> {
    const { model = true, relay, plugins = [], outbox, marketplace, requirements, meter, tool, ownApp, commands, isCommandWorker = false, ...o } = options;
    if (relay && this.options.network) throw new Error("a personal worker needs its own route to its relay");
    if (commands && !relay) throw new Error("only a personal worker gets a command worker");
    const bare = tool !== undefined || isCommandWorker;
    // A fresh CLI home at each launch (nothing restored loads as settings, hooks or plugins);
    // only each CLI's transcripts are kept, in the conversation's storage.
    const { claude: claudeConfigDir, codex: codexHome } = CLI_HOMES;
    const transcripts = { claude: join(cliHome, "claude-projects"), codex: join(cliHome, "codex-sessions") };
    // A check's worker (`check.ts`): the public internet only, and `scratch` its only storage.
    const { publicOnly = false, scratch } = options;
    const kept = !bare && !scratch;
    if (kept) await Promise.all(Object.values(transcripts).map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));
    const claudeCode = kept ? await this.claudeCode() : [];
    // A symlink anywhere on these paths would mount another folder: each must be its own real path.
    for (const dir of [
      workspace,
      ...(kept ? [transcripts.claude, transcripts.codex] : []),
      ...readOnly,
      ...plugins.map((p) => p.dir),
      ...(outbox ? [outbox] : []),
      ...(marketplace ? [marketplace] : []),
      ...(requirements ? [requirements] : []),
    ]) {
      if ((await realpath(dir)) !== dir) throw new Error(`${dir} can't be mounted into a worker: its path goes through a symlink`);
    }
    const name = `dispand-worker-${randomUUID()}`;
    const docker = this.options.docker ?? "docker";
    const hostState = await this.hostState(docker);
    // Its only route: the supervisor, on a network of its own (none when a test names one).
    // No conversation's storage is attached before what a previous run left is confirmed gone.
    if (!this.swept) throw new Told("the runner hasn't cleared the workers of its previous run: no worker starts");
    // A failed sweep (Docker down at start) is tried again here: checked at use, never kept failed.
    // One retry per failure, which every start waits for: a second one could sweep a worker the first let start.
    const seen = this.swept;
    const cleared = await seen.then(
      () => true,
      () => {
        if (this.swept === seen) void this.sweep();
        return this.swept!.then(
          () => true,
          () => false,
        );
      },
    );
    if (!cleared) throw new Told("the runner couldn't clear the workers of its previous run: no worker starts");
    const owner = await this.owner();
    const egress = this.options.network
      ? undefined
      : await openEgress({
          network: name,
          owner,
          keys: model && !relay && !tool ? (this.options.keys ?? {}) : {},
          hostAddresses: this.hostAddresses(),
          // A tool's or a check's worker reaches the public internet only; a Job's session, and a check sent through the gateway, its git through the route to its server.
          ...(tool || publicOnly ? { publicOnly: true, ...(ownApp ? { ownApp } : {}) } : {}),
          // A check's through the gateway too (`check.ts`): its route serves git alone, and adds the check's token.
          ...(!tool && o.git ? { git: gitRoute(o.git) } : {}),
          ...(relay ? { relay } : meter ? { meter } : {}),
          ...(o.narrowing ? { narrowing: o.narrowing } : {}),
          ...(this.options.origins ? { origins: this.options.origins } : {}),
          ...(this.options.docker ? { docker: this.options.docker } : {}),
        });
    let commandWorker: CommandWorker | undefined;
    if (commands && this.options.personalInternet) {
      // `o`: the session's git route and narrowing, which its commands follow too.
      const open = () => this.worker(workspace, cliHome, readOnly, { model: false, isCommandWorker: true, plugins, ...o });
      commandWorker = await startCommandWorker(open, commands, workspace, {
        ...(this.options.docker ? { docker: this.options.docker } : {}),
        ...(egress ? { host: new URL(egress.origin).hostname } : {}),
        stateDir: this.options.stateDir,
      }).catch(async (err: unknown) => {
        await egress?.close();
        throw err;
      });
    }
    let launched = false;
    let envDir: string | undefined;
    const command = (argv: string[], cwd: string, env: NodeJS.ProcessEnv) => {
      if (launched) throw new Error("a worker runs one process tree");
      launched = true;
      const passed = workerEnv(env);
      // The launch's variables reach the container through a file of the supervisor's own (0600):
      // never on argv, and never in the docker client's environment, which holds the socket.
      if (Object.values(passed).some((value) => value.includes("\n"))) throw new Error("a worker's variable can't hold a line break");
      envDir = mkdtempSync(join(tmpdir(), "dispand-worker-env-"));
      const envFile = join(envDir, "env");
      writeFileSync(
        envFile,
        Object.entries(passed)
          .map(([key, value]) => `${key}=${value}\n`)
          .join(""),
        { mode: 0o600 },
      );
      // The worker's own: paths, no secret, so on the command line.
      // A command worker's Node `fetch` takes its proxy from HTTPS_PROXY too, as curl and git do.
      const route = { ...NO_PROXY_ENV, ...cacheEnv(o.cache), ...(isCommandWorker ? { ...egress?.env, NODE_USE_ENV_PROXY: "1" } : egress?.env) };
      const own = { HOME: "/tmp", CLAUDE_CONFIG_DIR: claudeConfigDir, CODEX_HOME: codexHome, ...route, ...commandWorker?.env, ...this.options.extraEnv };
      const flags = [
        "run",
        "-i",
        "--rm",
        "--name",
        name,
        "--label",
        `${WORKER_LABEL}=1`,
        "--label",
        `${OWNER_LABEL}=${owner}`,
        "--runtime",
        this.options.runtime,
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        // Under gVisor its own kernel is the boundary, and runsc ignored the OCI seccomp profile until
        // release 20261123.1: Docker's default one would stop Codex's sandbox (bubblewrap) making its namespaces.
        ...(this.options.runtime === "runsc" ? ["--security-opt", "seccomp=unconfined"] : []),
        "--user",
        `${process.getuid!()}:${process.getgid!()}`,
        "--network",
        this.options.network ?? name,
        ...limitFlags(tool ? { ...this.options.limits, memory: TOOL_LIMITS.memory, pids: TOOL_LIMITS.pids, tmpfs: TOOL_LIMITS.tmpfs } : this.options.limits),
        ...(scratch ? scratchFlags(workspace, scratch) : this.ownFlags(tool, argv, workspace, isCommandWorker ? undefined : transcripts, hostState)),
        ...readOnly.flatMap((dir) => ["--mount", `${this.mount(dir, hostState)},readonly`]),
        // A plugin's outbox, writable: a folder the supervisor made, so the server can't put a link where it is.
        ...(outbox ? ["--mount", this.mount(outbox, hostState)] : []),
        // The conversation's native plugins, each read-only at a fixed path: nothing else of the store.
        ...plugins.flatMap(({ pluginId, dir }) => ["--mount", `${this.mount(dir, hostState, `${NATIVE_PLUGINS}/${pluginId}`)},readonly`]),
        // Codex's list of them (`codexMarketplace`), read-only beside them: their folder is its root.
        ...(marketplace ? ["--mount", `${this.mount(marketplace, hostState, `${NATIVE_PLUGINS}/.claude-plugin`)},readonly`] : []),
        // Codex's system requirements (`codexRequirementsFile`), read-only: hook trust comes from nothing the worker writes.
        ...(requirements ? ["--mount", `${this.mount(requirements, hostState, CODEX_REQUIREMENTS)},readonly`] : []),
        // Claude Code, read-only at a fixed path the worker image's `claude` links into.
        ...claudeCode.flatMap((dir) => ["--mount", `${this.mount(dir, hostState, WORKER_CLAUDE_CODE)},readonly`]),
        // Its command worker's, read-only: Claude Code's shell prefix.
        ...(commandWorker?.mounts ?? []).flatMap(({ dir, dst }) => ["--mount", `${this.mount(dir, hostState, dst)},readonly`]),
        "--workdir",
        cwd,
        "--env-file",
        envFile,
        // The worker's own, last: no launch variable replaces its route or paths.
        ...Object.entries(own).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        ...(tool ? [tool.image, ...argv.slice(1)] : [this.options.image, ...argv]),
      ];
      return { command: docker, args: flags, env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...dockerEnv() } };
    };
    const start = (argv: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => {
      const run = command(argv, cwd, env);
      const child = spawn(run.command, run.args, { env: run.env, stdio: ["pipe", "pipe", "pipe"] });
      // Its command worker ends with it, whatever ends it.
      if (commandWorker) child.once("exit", () => void commandWorker.remove().catch(() => undefined));
      // The session's end confirms the removal (and retries it): this one only starts it sooner.
      signal?.addEventListener("abort", () => void this.removeContainer(docker, name).catch(() => undefined), { once: true });
      return child;
    };
    const launch: Launch = (command, args, { cwd, env, signal }) => {
      const cli = basename(command);
      if (!CLIS.has(cli)) throw new Error(`a worker runs only claude or codex, not ${cli}`);
      return start([cli, ...args], cwd, env, signal);
    };
    const probe = (argv: string[], env: NodeJS.ProcessEnv = {}) => start(argv, workspace, env);
    const openaiBaseUrl = egress?.baseUrl("openai") ?? (egress ? undefined : this.options.openaiBaseUrl);
    const own = addressOn(docker, name, !egress);
    return {
      name,
      ...(commandWorker ? { commands: commandWorker } : {}),
      claudeConfigDir,
      codexHome,
      launch,
      probe,
      command,
      ...(openaiBaseUrl ? { openaiBaseUrl } : {}),
      ...(relay && egress ? { relayUrl: egress.origin } : {}),
      // Once the CLI's commands run in the command worker (it gave the CLI their address), the servers they start listen there: a tool's route to the session's own app leads to it.
      address: () => (commandWorker && Object.keys(commandWorker.env).length > 0 ? commandWorker.address() : own.read()),
      // The route closes only after the runtime confirms the worker is gone; a tool's route to it, before anything else.
      remove: async () => {
        own.revoke();
        await this.removeContainer(docker, name);
        await commandWorker?.remove();
        await egress?.close();
        if (envDir) rmSync(envDir, { recursive: true, force: true });
      },
    };
  }

  /**
   * A runner tool's own worker, from its pinned `image`, with `scratch` (an empty folder of the
   * state directory) its only folder: no run folder, no runner home, no model route, the public
   * internet only. Only under gVisor: the server inside may run what any page sends it, and under
   * runc it would share the host's kernel. Its image must be pulled already (`pull`).
   */
  async toolWorker(image: string, scratch: string, ownApp?: () => Promise<string | undefined>, narrowing?: Narrowing): Promise<Worker> {
    if (this.options.runtime !== "runsc") throw new Told(TOOL_NEEDS_GVISOR);
    if (!PINNED_IMAGE.test(image)) throw new Told("a runner tool's image must be pinned by its digest (name@sha256:…)");
    const held = await this.pulled(image);
    if (held === undefined) throw new Told("this runner tool's image isn't ready yet: the runner is pulling it, try again in a few minutes");
    // Docker backs an image's declared volume with the host's disk, past every limit of the worker's.
    if (held) throw new Told("this runner tool's image declares a volume: the runner runs only images without one");
    return this.worker(scratch, scratch, [], { model: false, tool: { image }, ...(ownApp ? { ownApp } : {}), ...(narrowing ? { narrowing } : {}) });
  }

  /**
   * The images of the runner's tools that run in a worker of their own, pulled at its start (a config change needs a
   * restart anyway) once the host passed the self-test; under runc, the owner is told those tools can't run.
   */
  pullTools(servers: { sandbox?: { image: string } }[], verified: boolean): void {
    const images = [...new Set(servers.flatMap((server) => (server.sandbox ? [server.sandbox.image] : [])))];
    if (images.length === 0) return;
    if (this.options.runtime !== "runsc") console.error(`dispand-runner: ${TOOL_NEEDS_GVISOR}`);
    else if (verified) void this.pull(images);
  }

  /** The images of the runner's tools, pulled one after the other; a failed one is pulled again at its next use. */
  pull(images: string[]): Promise<void> {
    return images.reduce<Promise<void>>((done, image) => done.then(() => this.pulling(image)), Promise.resolve());
  }

  private readonly pulls = new Map<string, Promise<void>>();

  private pulling(image: string): Promise<void> {
    let pull = this.pulls.get(image);
    if (!pull) {
      const env = { PATH: process.env.PATH, ...dockerEnv() };
      pull = run(this.options.docker ?? "docker", ["pull", "-q", image], { env, maxBuffer: 1 << 20 }).then(
        () => console.log(`dispand-runner: a runner tool's image is ready: ${image}`),
        (err: { stderr?: string }) => console.error(`dispand-runner: a runner tool's image couldn't be pulled: ${(err.stderr ?? "").trim().slice(0, 300)}`),
      );
      void pull.finally(() => this.pulls.delete(image));
      this.pulls.set(image, pull);
    }
    return pull;
  }

  /** Whether the image declares a volume, once Docker holds it; until then, a pull starts. */
  private async pulled(image: string): Promise<boolean | undefined> {
    const env = { PATH: process.env.PATH, ...dockerEnv() };
    const volumes = await run(this.options.docker ?? "docker", ["image", "inspect", "-f", "{{len .Config.Volumes}}", image], { env }).then(
      ({ stdout }) => stdout.trim() !== "0",
      () => undefined,
    );
    if (volumes === undefined) void this.pulling(image);
    return volumes;
  }

  /**
   * A session worker's run folder and transcripts, bound from the state. A tool's worker instead gets
   * its scratch folder as a tmpfs of its own, bounded and nothing of the state's disk, never pulls,
   * and runs its command as entrypoint.
   */
  private ownFlags(
    tool: { image: string } | undefined,
    argv: string[],
    workspace: string,
    transcripts: { claude: string; codex: string } | undefined,
    hostState: string,
  ): string[] {
    const bound = this.mount(workspace, hostState);
    // Pulled at the runner's start (`pull`): a session never waits on a registry. No log on the host's disk: what
    // it writes reaches the supervisor through the attached streams only.
    if (tool)
      return [
        "--mount",
        `type=tmpfs,dst=${workspace},tmpfs-mode=1777,tmpfs-size=${TOOL_LIMITS.scratch}`,
        "--pull",
        "never",
        "--log-driver",
        "none",
        "--entrypoint",
        argv[0]!,
      ];
    if (!transcripts) return ["--mount", bound];
    return [
      "--mount",
      bound,
      "--mount",
      this.mount(transcripts.claude, hostState, `${CLI_HOMES.claude}/projects`),
      "--mount",
      this.mount(transcripts.codex, hostState, `${CLI_HOMES.codex}/sessions`),
    ];
  }

  /** The runtime every launch names: a missing one fails the launch, never downgrades it. */
  get runtime(): string {
    return this.options.runtime;
  }

  /**
   * The sandbox contract's host-dependent checks, on this host, from a probe worker on its own
   * route: the names of those that fail (none: the host gives what it seems to). `config` is the
   * runner's config file, which no worker may see.
   */
  async selfTest(workspace: string, cliHome: string, config: string): Promise<string[]> {
    // The host's addresses now; if they can't be read, every check refuses, and the self-test says so.
    const hosts = await this.hostAddresses()().then(
      (list) => list.filter((a) => !LOOPBACK.check(a, isIP(a) === 6 ? "ipv6" : "ipv4")).map((a) => `${a}:22`),
      () => undefined,
    );
    if (!hosts) return [NOT_RUN.hosts];
    const script = `
      [ "$(id -u)" != 0 ] && echo pass:non-root
      [ "$(awk '/CapEff/{print $2}' /proc/self/status)" = 0000000000000000 ] && echo pass:no-capability
      [ "$(awk '/NoNewPrivs/{print $2}' /proc/self/status)" = 1 ] && echo pass:no-new-privileges
      touch /etc/.w 2>/dev/null || echo pass:read-only-image
      [ ! -e "${config}" ] && echo pass:no-runner-config
      [ ! -e /var/run/docker.sock ] && echo pass:no-docker-socket
      node -e '${ROUTE_CHECK}' ${hosts.join(" ")}`;
    const expected = [
      "non-root",
      "no-capability",
      "no-new-privileges",
      "read-only-image",
      "no-runner-config",
      "no-docker-socket",
      "no-direct-metadata",
      "metadata-refused-by-the-route",
      "no-host",
    ];
    let out = "";
    let worker: Worker | undefined;
    try {
      worker = await this.worker(workspace, cliHome);
      const child = worker.probe(["sh", "-c", script]);
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.resume();
      await new Promise((resolve) => child.once("close", resolve));
    } catch {
      return [NOT_RUN.worker];
    } finally {
      await worker?.remove().catch(() => undefined);
    }
    const passed = new Set([...out.matchAll(/^pass:(\S+)$/gm)].map((m) => m[1]));
    // Not one line: the worker didn't start (a full disk), which says nothing of the host.
    return passed.size === 0 ? [NOT_RUN.worker] : expected.filter((check) => !passed.has(check));
  }

  /** A tool URL the supervisor would connect to: refused as a worker's CONNECT would be, then fetched only through checked sockets. */
  async fetchFor(url: URL): Promise<typeof fetch> {
    await checkDestination(url, this.hostAddresses());
    return guardedFetch(this.hostAddresses());
  }

  private hosts: HostAddresses | undefined;

  /** The host's own addresses, read at each check by one helper this sandbox starts when first asked. */
  private hostAddresses(): HostAddresses {
    this.hosts ??= hostAddressesFrom({
      image: this.options.image,
      owner: () => this.owner(),
      fixed: this.options.hostAddresses ?? [],
      ...(this.options.docker ? { docker: this.options.docker } : {}),
    });
    return this.hosts;
  }

  /**
   * Removes every worker and network a previous run of this supervisor left, and returns once
   * the runtime confirms each is gone: until then, no conversation's storage is attached again.
   */
  sweep(): Promise<number> {
    this.swept = this.clear();
    return this.swept;
  }

  private swept: Promise<number> | undefined;

  /**
   * Which supervisor its workers and networks belong to: an id kept in its state, so a replaced
   * supervisor on the same state finds what its previous container left, and another
   * supervisor (another state) never takes it.
   */
  private async owner(): Promise<string> {
    if (this.options.owner) return this.options.owner;
    const path = join(this.options.stateDir, ".supervisor-id");
    // Read and made with no await between, so concurrent callers get one id. An empty file is one a
    // full disk or a kill left before its id was written: made again. Anything else that isn't an
    // id stops every worker (its workers couldn't be swept).
    if (!existsSync(path) || statSync(path).size === 0) writeDurable(path, `${randomUUID()}\n`);
    const id = readFileSync(path, "utf8").trim();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`${path} isn't a supervisor id: no worker starts until it is fixed or removed`);
    return id;
  }

  private async clear(): Promise<number> {
    const docker = this.options.docker ?? "docker";
    const env = { PATH: process.env.PATH, ...dockerEnv() };
    const owner = await this.owner();
    const filter = ["--filter", `label=${OWNER_LABEL}=${owner}`];
    const ids = (await run(docker, ["ps", "-aq", ...filter], { env })).stdout.split("\n").filter(Boolean);
    for (const id of ids) await this.removeContainer(docker, id);
    for (const net of (await run(docker, ["network", "ls", "-q", ...filter], { env })).stdout.split("\n").filter(Boolean)) {
      if (!this.options.owner) await run(docker, ["network", "disconnect", "-f", net, await selfContainer()], { env }).catch(() => undefined);
      await run(docker, ["network", "rm", net], { env });
    }
    return ids.length;
  }

  /** Claude Code as the supervisor installed it at its first start (`claude-code.ts`): none until then. */
  private async claudeCode(): Promise<string[]> {
    const dir = claudeCodeDir(this.options.stateDir);
    if (!existsSync(join(dir, "node_modules"))) return [];
    // A symlink on its path would mount another folder.
    if ((await realpath(dir)) !== dir) throw new Error(`${dir} can't be mounted into a worker: its path goes through a symlink`);
    return [dir];
  }

  /** `--mount` binding a folder of the state directory from `hostState`, the state's folder on the Docker host, at `dst` (its own path by default). */
  private mount(dir: string, hostState: string, dst = dir): string {
    const rel = relative(this.options.stateDir, dir);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${dir} isn't inside the runner's state directory ${this.options.stateDir}`);
    // Each part is a `key=value` of a comma-separated list: a comma or quote would add options.
    if (/[,"=]/.test(dir) || /[,"=]/.test(hostState)) throw new Error(`${dir} can't be mounted into a worker: its path holds , " or =`);
    return `type=bind,src=${join(hostState, rel)},dst=${dst}`;
  }

  /**
   * The state's folder on the Docker host, read at each worker: a bind mount's own path, or the
   * named volume's. A folder of it is then bound, never the volume (`volume-subpath` is ignored
   * by older engines, which would mount the whole state, and its root isn't writable under gVisor).
   */
  private async hostState(docker: string): Promise<string> {
    const source = this.options.stateSource;
    if (isAbsolute(source)) return source;
    const { stdout } = await run(docker, ["volume", "inspect", "-f", "{{.Mountpoint}}", source], { env: { PATH: process.env.PATH, ...dockerEnv() } });
    const path = stdout.trim();
    if (!isAbsolute(path)) throw new Error(`the state volume ${source} has no folder on the Docker host`);
    return path;
  }

  private async removeContainer(docker: string, name: string): Promise<void> {
    const env = { PATH: process.env.PATH, ...dockerEnv() };
    await run(docker, ["rm", "-f", name], { env }).catch(() => undefined);
    for (let i = 0; i < 300; i++) {
      const gone = await run(docker, ["container", "inspect", name], { env }).then(
        () => false,
        (err: { stderr?: string }) => /no such (container|object)/i.test(err.stderr ?? ""),
      );
      if (gone) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the worker ${name} is still there after 30 s`);
  }
}

/**
 * What the worker gets of a launch's environment: only what the runner set itself (a value
 * the supervisor didn't inherit), never the supervisor's own variables (its keys, tokens,
 * paths), nor what the worker sets itself.
 */
export function workerEnv(env: NodeJS.ProcessEnv, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || OWN.has(key) || inherited[key] === value) continue;
    out[key] = value;
  }
  return out;
}

/**
 * `/tmp` is noexec: what npx, Corepack and `pnpm dlx` download and run goes to the run folder's cache instead, with no prompt
 * first. pnpm reads its cache folder from XDG_CACHE_HOME in every version (pnpm 11 stopped reading `npm_config_*`).
 */
const cacheEnv = (cache: string | undefined) =>
  cache ? { npm_config_cache: `${cache}/npm`, COREPACK_HOME: `${cache}/corepack`, XDG_CACHE_HOME: cache, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } : {};

/**
 * Every proxy variable `docker run` would otherwise fill from the Docker client's own configuration, set empty: a worker's
 * proxy is only the one the runner gives it (`egress`).
 */
const NO_PROXY_ENV = Object.fromEntries(
  ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "FTP_PROXY", "ALL_PROXY"].flatMap((k) => [
    [k, ""],
    [k.toLowerCase(), ""],
  ]),
);

/**
 * A check's worker's folder (`WorkerOptions.scratch`): a tmpfs of `size`, with Docker keeping no log. `exec`: a tmpfs is
 * noexec unless it says, and a check runs the repository's own scripts (`./gradlew`).
 */
const scratchFlags = (workspace: string, size: string) => ["--tmpfs", `${workspace}:rw,exec,nosuid,nodev,size=${size},mode=1777`, "--log-driver", "none"];

/** The docker client's own settings, from the supervisor's environment: which daemon, which config. */
function dockerEnv(): Record<string, string> {
  return Object.fromEntries(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "HOME"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])));
}
