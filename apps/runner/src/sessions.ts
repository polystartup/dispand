import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  atLeast,
  GRANT_ENDED,
  type Answer,
  type CheckRanMessage,
  type CheckRunMessage,
  type CheckStopMessage,
  type HarnessEvent,
  JOB_FILES_PATH,
  JOB_SERVER_NAME,
  type McpServerRef,
  MAX_LIVE_SESSIONS,
  MIN_CLAUDE,
  MODEL_KEY_REFUSED,
  ReceivedInputs,
  type RunnerToServer,
  type ServerToRunner,
  type PlanLimits,
  SESSION_ALREADY_RUNNING,
  SESSION_NOT_RUNNING,
  type SessionStart,
} from "@dispand/runner-protocol";
import { BypassRefused, type ClaudeDeps, startClaudeSession } from "./claude.ts";
import { CHECK_BUSY, CHECK_NO_SANDBOX, CHECK_NOT_STARTED, CHECK_STOPPING, MAX_CHECKS, runCheck } from "./check.ts";
import { asRun } from "./native-permissions.ts";
import { realOf } from "./boundary.ts";
import { type CodexDeps, startCodexSession } from "./codex/session.ts";
import type { CodexCopies } from "./codex/standalone.ts";
import { codexRequired, RESTRICTED_CODEX } from "./codex/version.ts";
import { writeDurable } from "./durable.ts";
import type { RunnerConfig } from "./config.ts";
import { LastUse, sweepRuns } from "./cleanup.ts";
import type { DrainSession } from "./drain.ts";
import type { HarnessSession } from "./outcome.ts";
import { codexMcpServers, mcpConfigFor, redact, ToolRefused, withJobServer } from "./mcp.ts";
import { fetchPlugin, type Launch, launchPluginServer } from "./plugin-servers.ts";
import { fetchPackages, removeSkills, sessionPluginsDir, type SkillPackage, writeSkills } from "./skills.ts";
import { CACHE_DIR, resolveWorkdir } from "./workdir.ts";
import { failure, StartAgain, Told } from "./failure.ts";
import { fallbackPackages, nativeSkillAliases, resolveSkillAlias } from "./native-skills.ts";
import type { NativePlugins } from "./plugins.ts";
import { removeMemoryFiles, writeMemoryFiles } from "./memory.ts";
import { usageStore } from "./usage.ts";
import { withKeptWindows } from "./plan-limits.ts";
import { AttachmentsRefused, copyAttachments, readRunFile, uploadRunFile } from "./attachments.ts";
import { dispandFetch, type Meter, Narrowing } from "./sandbox/egress.ts";
import { NATIVE_PLUGINS, type Sandbox, TOOL_NEEDS_GVISOR, type Worker } from "./sandbox/worker.ts";
import { connectTools, type SessionTools } from "./sandbox/tools.ts";
import { type SandboxedTool, serveInWorker, serveToolInWorker } from "./sandbox/plugins.ts";
import {
  CODEX_MARKETPLACE,
  codexMarketplace,
  fetchNativePlugin,
  nativePluginFolders,
  nativePluginViews,
  codexRequirementsFile,
} from "./sandbox/native-plugins.ts";
import { unverified } from "./sandbox/verified.ts";
import { type CredentialSource, type GrantChecks, GrantRelay, SUBSCRIPTION_PROVIDERS, type SubscriptionHarness } from "./subscriptions/relay.ts";

type Emit = (sessionId: string, event: HarnessEvent) => void;

/** What `Sessions` handles of Dispand's messages: a session's. */
export const NARROWING_NEEDS_SANDBOX = "This runner can't limit this session's internet access, so it can't take private code.";

type SessionMessage = Exclude<
  ServerToRunner,
  {
    type:
      | "ack"
      | "runner.hold"
      | "clis.request"
      | "tool.discover"
      | "tool.call"
      | "files.fetch"
      | "session.narrow"
      | "browser.watch"
      | "files.send"
      | "check.run"
      | "check.stop"
      | "plugin.request"
      | "models.request"
      | "commands.request"
      | "subscription.enrolled"
      | "grant.checked"
      | "grant.end";
  }
>;
/** A message whose number, if it has one, was taken already (`Sessions.receive`). */
type Unnumbered<T> = T extends { n: number } ? Omit<T, "n"> : T;

export type SessionsOptions = {
  /** The container supervisor's sandbox: each session's CLI runs in a worker of its own. Without it, on this machine. */
  sandbox?: Sandbox;
  nativePlugins?: Pick<NativePlugins, "request">;
  claude?: Omit<ClaudeDeps, "allowBypass">;
  /** The machine's `codex` and the last detected version (older than `MIN_CODEX` starts nothing). Without it, Codex sessions are refused. */
  codex?: Pick<CodexDeps, "codexPath" | "env"> & { version: string | undefined };
  /** What no working directory may contain or sit inside (`machineConfigPaths`). */
  forbidden?: string[];
  /** Where each CLI session id's run folder is kept (mode 0600): only a known pair resumes. */
  resumeMap: string;
  /** When each run key was last used, read before anything rewrites a file beside `resumeMap`. Without it, read now. */
  lastUse?: LastUse;
  /** False while the connection can keep no more events (its backlog, or the disk, is full): no session starts. */
  accepting?: () => boolean;
  /** An input came past the next number a session lacks (a gap, `ReceivedInputs`): the connection is closed, so its catch-up resends them in order. */
  onGap?: () => void;
  /** The `claude` version last detected (undefined if none): older than `MIN_CLAUDE` starts nothing. */
  claudeVersion: string | undefined;
  /**
   * Where skill packages come from and go: Dispand (`server`, the runner's `token`) and
   * `ownStateDir()`. Without it, a start that asks for skills is refused. `pluginServersDir`: where
   * plugins' servers and their data are kept (`runnerStateDir()`), else `stateDir`.
   */
  skills?: { server: string; token: string; stateDir: string; pluginServersDir?: string; fetch?: typeof fetchPackages };
  /** Where a Codex its own installer put inside its home is copied, for sessions to run it. */
  codexCopies?: CodexCopies;
  /**
   * Where each CLI's plan limits go after a session's turn (`plan.limits`): the machine's own login's, or with
   * `enrollmentId` a personal session's subscription's, which never mix.
   */
  /** Returns false when the report couldn't go out (no connection): it is then not remembered as sent. */
  planLimits?: (harness: SubscriptionHarness, limits: PlanLimits | null, enrollmentId?: string) => boolean | void;
  /**
   * Personal subscriptions: Dispand's checks of each grant, and the credential an enrollment
   * spends (undefined when this runner holds no such enrollment). Without it, a grant is refused.
   */
  personal?: {
    checks: GrantChecks;
    credential(harness: SubscriptionHarness, enrollmentId: string): CredentialSource | undefined;
    /** Tests only: where the provider's operations go. */
    upstream?: string;
  };
};

/** A personal action runs only in the container runner, in a gVisor worker: never on the bare install or under runc. */
export const PERSONAL_NEEDS_GVISOR = "this runner can't run this personal action: personal subscriptions run only in the container runner under gVisor";
/** A grant's session ends when its grant does (its words: the protocol's): Dispand pauses the action. */
export { GRANT_ENDED };
/** How long a grant waits for the runtime to confirm its run's previous worker is gone before it stays paused. */
export const TEARDOWN_WAIT_MS = 60_000;

/**
 * The run folders of the CLI sessions this runner started, by CLI session id. Resuming reuses
 * an existing folder, so the server's word alone isn't enough: the pair must be one the runner
 * recorded itself.
 */
class ResumeMap {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** The map; absent or unreadable, empty, unless `strict`: then only absent is empty, and anything else throws. */
  private read(strict = false): Record<string, string> {
    try {
      const map: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      const bad = typeof map !== "object" || map === null || Array.isArray(map) || Object.values(map).some((key) => typeof key !== "string");
      if (strict && bad) throw new Error("not a map of run keys");
      return map as Record<string, string>;
    } catch (err) {
      if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(`${basename(this.path)} can't be read, so no run folder is removed`, { cause: err });
      return {};
    }
  }

  /** Throws unless the map can be read: a sweep that can't tell which sessions ran in a folder removes nothing. */
  readable(): void {
    this.read(true);
  }

  record(cliSessionId: string, runKey: string): void {
    const map = this.read();
    if (map[cliSessionId] === runKey) return;
    map[cliSessionId] = runKey;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // Durable before the session id is reported: a resume after a crash must find it.
    writeDurable(this.path, JSON.stringify(map), 0o600);
  }

  /** The CLI sessions that ran in `runKey`'s folder. */
  of(runKey: string): string[] {
    return Object.entries(this.read(true)).flatMap(([id, key]) => (key === runKey ? [id] : []));
  }

  /** Forgets every CLI session of `runKey`, whose folder is about to go. */
  forget(runKey: string): void {
    const kept = Object.entries(this.read(true)).filter(([, key]) => key !== runKey);
    writeDurable(this.path, JSON.stringify(Object.fromEntries(kept)), 0o600);
  }

  /** The one rule for resuming, for both the folder and the CLI's `resume`. */
  resumable(start: SessionStart): boolean {
    const id = start.resumeCliSessionId;
    return !!id && this.read()[id] === start.cwd.runKey;
  }
}

/** A start whose use of its run folder can't be saved (`LastUse.use`). Not `cannot-resume`: the folder is still here. */
const USE_NOT_SAVED: HarnessEvent = {
  type: "error",
  message:
    "can't start: this runner can't save when its run folders were last used (its log says why). Free some space, then try again before you restart the runner.",
};
/** The sessions running on this machine, driven by the server's messages. */
/** The error a session ends with when Dispand stops it. */
export const STOPPED = "Stopped";
/** A revoked runner's sessions end with it (`disconnected`). */
export const RUNNER_REVOKED = "This runner was revoked in Dispand";

/** Retries until the runtime confirms the worker is gone: until then, its session hasn't ended. */
export async function removed(worker: Pick<Worker, "remove">, named: string): Promise<void> {
  for (;;) {
    try {
      return await worker.remove();
    } catch (err) {
      console.error(`dispand-runner: ${named}: its worker isn't gone yet, retrying:`, (err as Error).message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** The answer to a permission question that shows one of the session's tokens, which nobody is asked. */
export const TOKEN_SHOWN = {
  kind: "permission",
  decision: "deny",
  message: "Refused: this call shows a token Dispand gave this session, which nobody may see. Use it without writing its value.",
} satisfies Answer;

/**
 * What Dispand is told of `event`: each of `tokens` replaced by "••••" in a tool call's arguments (the CLI still runs with
 * them), and nothing of a permission question showing one, refused with `refuse` instead: its approver would see the token,
 * or approve a call other than the one that runs (`sessions.md`).
 */
export function outgoing(event: HarnessEvent, tokens: (string | undefined)[], refuse: (questionId: string) => void): HarnessEvent | undefined {
  const known = tokens.filter((t): t is string => !!t);
  if (event.type === "tool" && event.args) return { ...event, args: redact(event.args, known) };
  // What a helper was asked is its `Agent` call's arguments, and it may write them again.
  if (event.type === "helper" || event.type === "helper-text") return redact(event, known);
  if (event.type !== "question" || event.payload.kind !== "permission") return event;
  if (JSON.stringify(redact(event.payload, known)) === JSON.stringify(event.payload)) return event;
  refuse(event.questionId);
}

/**
 * `work.finally(cleanUp)`: `work`'s outcome once `cleanUp`'s promise has settled. The type-aware lint refuses a `.finally`
 * callback that returns a promise, though `.finally` waits for it.
 */
export async function withCleanup<T>(work: Promise<T>, cleanUp: () => Promise<unknown>): Promise<T> {
  try {
    return await work;
  } finally {
    await cleanUp();
  }
}

export class Sessions {
  private readonly live = new Map<string, HarnessSession>();
  /** Bypass mode: in the container runner each session runs in a worker container, the sandbox; the bare install needs `allowBypass`. */
  private get allowBypass(): boolean {
    return this.config.allowBypass || !!this.options.sandbox;
  }
  /** Each live session's run folder: a chat message's files are copied there. */
  private readonly folders = new Map<string, string>();
  /**
   * Each starting or live session's outside access (`Narrowing`), shared by all its workers; `enforced` when they all go
   * through the supervisor's proxy (a sandbox), which alone can narrow them.
   */
  private readonly narrowings = new Map<string, { narrowing: Narrowing; enforced: boolean }>();
  /** The skill packages each live session got as files (`writeSkills`), not through a native installation. */
  private readonly staged = new Map<string, SkillPackage[]>();
  private readonly stopping = new Set<string>();
  /** Starts a stop came for while they prepared (`handle`): none of them launches its CLI. */
  private readonly stoppedStarts = new WeakSet<SessionStart>();
  /** Each preparing start's own abort, for the file fetch in flight when its stop comes (`startFiles`). */
  private readonly startAborts = new WeakMap<SessionStart, AbortController>();
  /** Aborted as the runner shuts down: a start's file fetch in flight ends then, not at its timeout. */
  private readonly closing = new AbortController();
  // No parameter properties: `node src/main.ts` runs this file with type stripping only.
  private readonly config: RunnerConfig;
  private readonly emit: Emit;
  private readonly options: SessionsOptions;
  private readonly resumes: ResumeMap;
  private readonly usage: ReturnType<typeof usageStore>;
  private readonly lastUse: LastUse;
  /** The first root as it resolved when the runner started: a sweep never follows a link put in its place later. */
  private readonly cleanupRoot: string;
  /** Run keys whose folder and transcripts are being removed: no session starts on one, new or resumed. */
  private readonly removing = new Set<string>();
  /** Whether the sweep at this runner's start has begun. */
  private swept = false;
  /** Bumped by `stopAll`, with its message: a start that was still preparing when it ran never launches. */
  private stops = 0;
  private shuttingDown = false;
  /** Draining (`drain.ts`): no start, new or resumed, goes live from now on; live sessions go on. */
  private startsRefused = false;
  /** No start may go live: the runner is draining or stopping. */
  private get refusing(): boolean {
    return this.shuttingDown || this.startsRefused;
  }
  /** Sessions with a turn running (from `turn-start` to `turn-end`). */
  private readonly turning = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  /** Sessions that ended, until what they leave behind is removed. */
  private readonly ending = new Set<Promise<unknown>>();
  /** Sessions between their start message and their launch: they count against the limit too. */
  private readonly starting = new Map<string, SessionStart>();
  /** The input numbers each session starting or live took (protocol 43): `hello` lists them. */
  private readonly inputs = new ReceivedInputs();
  private stopMessage = "";
  /** What each CLI's plan limits were last reported as: Codex's sparse updates build on it. */
  private readonly planReports = new Map<SubscriptionHarness, PlanLimits>();
  /** The same, of each personal enrollment's subscription: its reports are sparse with either CLI (`claudeEventLimits`). */
  private readonly enrollmentReports = new Map<string, PlanLimits>();
  /** Each grant's relay and session, until that session has ended. */
  private readonly grants = new Map<string, { relay: GrantRelay; sessionId: string; runKey: string; worker?: Worker; retire: () => void }>();
  /** Bumped by each lost connection to Dispand (`disconnected`): tool grants that came before it may be outdated. */
  private disconnects = 0;
  /**
   * When each session's tool grants last came, as the `disconnects` count when its message arrived:
   * its start, then each `session.permissions`. Keyed by that attempt's own start (while it
   * prepares) and its own live session, so no other attempt of the same id moves it, and an older
   * message handled late never moves it back. Behind the
   * count, its tool calls are refused (`ToolPolicyOptions.current`) until the reconnect's catch-up
   * sends its grants again.
   */
  private readonly grantsAt = new WeakMap<object, { at: number }>();
  /** Grants that ended here, so a start that carries one again (or still prepares) never runs on it. */
  private readonly endedGrants = new Set<string>();
  /** Sessions between turns (after `turn-end`): a grant that ends there retires the worker, which is no failure. */
  private readonly idle = new Set<string>();
  /** Sessions the server held at a limit (`session.interrupt`'s `hold`): their forwarder sends no call on the runner's key. */
  private readonly held = new Set<string>();
  /** Each run's session that holds a grant, until the runtime confirms its worker gone. */
  private readonly grantRuns = new Map<string, Promise<unknown>>();

  constructor(config: RunnerConfig, emit: Emit, options: SessionsOptions) {
    this.config = config;
    this.emit = emit;
    this.options = options;
    this.resumes = new ResumeMap(options.resumeMap);
    // Beside the resume map: what each Claude Code session reported, which a resume's totals hold again.
    this.usage = usageStore(join(dirname(options.resumeMap), "usage"));
    this.lastUse = options.lastUse ?? new LastUse(join(dirname(options.resumeMap), "last-use.json"));
    this.cleanupRoot = realOf(config.roots[0]!);
  }

  /** Sessions already told "not running" on this connection, so a stream of messages is one event. */
  private readonly toldNotRunning = new Set<string>();

  /** A new connection to Dispand: "not running" may be said once more per session. Returns what its `hello` lists (`listed`). */
  connected(): { id: string; received: number }[] {
    this.toldNotRunning.clear();
    return this.listed();
  }

  private notRunning(sessionId: string) {
    if (this.toldNotRunning.has(sessionId)) return;
    // Backlog full: dropped (told later, once it has room), logged once per full spell.
    if (this.options.accepting && !this.options.accepting()) {
      if (!this.droppedWhileFull) console.error("dispand-runner: dropping messages for sessions not running here while the backlog is full");
      this.droppedWhileFull = true;
      return;
    }
    this.droppedWhileFull = false;
    if (this.toldNotRunning.size >= MAX_LIVE_SESSIONS) this.toldNotRunning.clear();
    this.toldNotRunning.add(sessionId);
    this.emit(sessionId, SESSION_NOT_RUNNING);
  }
  private droppedWhileFull = false;

  /**
   * Where a session's CLI sends its plan limits (`plan.limits`): a personal session's (`enrollmentId`) go out under its
   * enrollment, kept apart from the machine's login's, and never clear anything.
   */
  private planLimits(harness: SubscriptionHarness, enrollmentId?: string) {
    const report = this.options.planLimits;
    if (report && enrollmentId)
      return {
        planLimits: (limits: PlanLimits | null) => {
          if (!limits) return;
          const sent = withKeptWindows(limits, this.enrollmentReports.get(enrollmentId));
          if (report(harness, sent, enrollmentId) !== false) this.enrollmentReports.set(enrollmentId, sent);
        },
      };
    // Codex's updates are sparse, across all its sessions: each keeps the windows it leaves out. Claude Code's are whole.
    const kept = (limits: PlanLimits | null) => (limits && harness === "codex" ? withKeptWindows(limits, this.planReports.get(harness)) : limits);
    return report
      ? {
          planLimits: (limits: PlanLimits | null) => {
            const sent = kept(limits);
            if (report(harness, sent) === false) return;
            if (sent) this.planReports.set(harness, sent);
            else this.planReports.delete(harness);
          },
        }
      : {};
  }

  /**
   * A grant is over (`grant.end`): its relay closes its streams and denies every later request,
   * and its worker goes now, with every process in it, without waiting for another grant.
   */
  endGrant(grantId: string): void {
    if (this.endedGrants.size >= 4 * MAX_LIVE_SESSIONS) this.endedGrants.delete(this.endedGrants.values().next().value!);
    this.endedGrants.add(grantId);
    const held = this.grants.get(grantId);
    if (!held) return;
    console.log(`dispand-runner: grant ${grantId} of session ${held.sessionId} ended: its relay closed, its worker stops`);
    held.relay.revoke();
    const session = this.live.get(held.sessionId);
    if (session) {
      this.stopping.add(held.sessionId);
      // Its stop reports `session-ended` only; a replacement of the same id reports its own errors.
      if (this.idle.has(held.sessionId)) held.retire();
      session.stop(GRANT_ENDED);
    }
    void held.worker?.remove().catch(() => undefined);
  }

  /**
   * The connection to Dispand is lost: what each session starting or live may call was granted
   * before, and may have been taken away since. Its tool calls wait for its grants again. A revoked
   * runner never gets them: every session ends, its CLI stopped, and no start still preparing launches.
   */
  disconnected(revoked = false): void {
    this.disconnects += 1;
    if (revoked) this.stopAll(RUNNER_REVOKED);
  }

  /** The live sessions. */
  ids(): string[] {
    return [...this.live.keys()];
  }

  /** Every session starting or live, with the highest input number it took: what `hello` lists. */
  listed(): { id: string; received: number }[] {
    return this.inputs.listed();
  }

  /** For a runner that is stopping: no session starts, every live CLI is aborted silently; settles once they have exited. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.closing.abort();
    for (const stop of this.checkStops.keys()) stop.abort();
    // The live CLIs first: a start still preparing reads the shutdown right before it would go live, so it never adds
    // one after this, and whatever it waits on (a file, a plugin, a worker) never holds them past the shutdown's window.
    const all = [...this.live.values()];
    for (const session of all) session.abort();
    // Then the starts still preparing: they see the shutdown, clean up, and launch nothing; a file fetch ends at once.
    await Promise.allSettled([...this.inFlight, ...all.map((s) => s.done)]);
    // Then what ended sessions leave to remove (their memory files, their skills).
    await Promise.allSettled([...this.ending]);
  }

  /** A session's turn started or ended: between turns it is idle. */
  private turnSeen(id: string, type: "turn-start" | "turn-end") {
    if (type === "turn-start") {
      this.idle.delete(id);
      this.turning.add(id);
    } else {
      this.idle.add(id);
      this.turning.delete(id);
    }
  }

  /** For a drain (`drain.ts`): from now on no start is taken or goes live, new or resumed; Dispand sends it again after the restart. */
  refuseStarts(): void {
    this.startsRefused = true;
  }

  /** For a drain (`drain.ts`): every session starting or live, whether a turn runs in it, and its calls in flight. */
  drainView(): DrainSession[] {
    const starting = [...this.starting.keys()].filter((id) => !this.live.has(id)).map((id) => ({ id, starting: true, turn: false, calls: 0 }));
    return [
      ...starting,
      ...[...this.live].map(([id, s]) => ({ id, starting: false, turn: this.turning.has(id) || !!s.working?.(), calls: s.toolsInFlight() })),
    ];
  }

  /** Holds a live session for a drain (`drain.ts`): its running turn is cut once no call is in flight, and no other starts. */
  holdForDrain(id: string): void {
    const session = this.live.get(id);
    if (!session || this.held.has(id)) return;
    this.held.add(id);
    void session.hold().catch(() => undefined);
  }

  /** Ends a live session now without any event (`HarnessSession.abort`): Dispand resumes it after the restart. */
  abortForDrain(id: string): void {
    this.live.get(id)?.abort();
  }

  /** Ends every live session now with `message` as its error, stopping their CLIs. */
  stopAll(message: string): void {
    this.stops += 1;
    this.stopMessage = message;
    for (const stop of this.checkStops.keys()) stop.abort();
    for (const [id, session] of this.live) {
      // Each is stopped, even after one whose end couldn't be recorded (a full disk): its CLI is stopped all the same.
      try {
        session.stop(message);
      } catch (err) {
        // Its kind only: a file error's text names local paths.
        console.error(`dispand-runner: session ${id} stopped, but its end couldn't be recorded: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`);
      }
    }
  }

  /** A sandboxed live session's tools, narrowed with its permissions (`keep`); a watch of its browser reads them (`browser-watch.ts`). */
  private readonly bridges = new Map<string, { tools: SessionTools; keep: (servers: { name: string }[]) => void }>();

  /** Each session's messages, in order: one session's slow start (fetching its skills) holds up only its own messages. */
  private readonly queues = new Map<string, Promise<void>>();

  /**
   * A session's message from Dispand (protocol 43): a numbered input (`n`) is taken once, in order,
   * and said so (`received`) before anything it causes; a copy is dropped, and a gap closes the
   * connection (`ReceivedInputs`). Then it is handled as `handle` says.
   */
  receive(msg: SessionMessage): Promise<void> {
    // Draining or stopping: a start isn't taken, so Dispand sends that same start again, under its number, after the restart.
    if (msg.type === "session.start" && this.refusing) return Promise.resolve();
    if ("n" in msg) {
      const sessionId = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
      const taken = this.inputs.take(sessionId, msg.n, msg.type === "session.start");
      if (taken === "duplicate") return Promise.resolve();
      if (taken === "gap") {
        console.error(`dispand-runner: input ${msg.n} of session ${sessionId} came out of order, reconnecting`);
        this.options.onGap?.();
        return Promise.resolve();
      }
      // Not held: not taken, and told "not running" (`dispatch`).
      if (taken === "take") this.emit(sessionId, { type: "received", n: msg.n });
    }
    return this.handle(msg);
  }

  /**
   * Handles a server message after the earlier ones for the same session; messages for other
   * sessions don't wait for it. Settles once this one is handled. Its number, if any, was taken (`receive`).
   */
  handle(msg: Unnumbered<SessionMessage>): Promise<void> {
    const at = this.disconnects;
    const stops = this.stops;
    if (msg.type === "session.permissions") {
      const preparing = this.starting.get(msg.sessionId);
      if (preparing) {
        preparing.mcpServers = preparing.mcpServers.filter((ref) => {
          if (ref.type === "http") return true;
          const current = msg.servers.find((s) => s.name === ref.name);
          if (!current) return false;
          const denied = [...new Set([...(ref.denied ?? []), ...(current.denied ?? [])])];
          ref.denied = denied;
          ref.unasked = (ref.unasked ?? []).filter((action) => current.unasked.includes(action) && !denied.includes(action));
          return true;
        });
        const seen = this.grantsAt.get(preparing);
        if (seen) seen.at = Math.max(seen.at, at);
        return Promise.resolve();
      }
    }
    const id = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
    // A start still preparing is stopped at once, not behind it: nothing of it launches after its stop
    // (a plugin's worker, its own worker, its tools, its CLI). The stop itself goes on in order, and says the session ended.
    if (msg.type === "session.stop") {
      const preparing = this.starting.get(id);
      if (preparing) {
        this.stoppedStarts.add(preparing);
        this.startAborts.get(preparing)?.abort();
      }
    }
    // A live session's stop, interrupt or narrowed permissions never wait behind a message whose files are still being fetched.
    if (
      (msg.type === "session.stop" || msg.type === "session.interrupt" || msg.type === "session.permissions" || msg.type === "session.stopHelper") &&
      this.live.has(id)
    )
      return this.dispatch(msg, at, stops);
    const before = this.queues.get(id);
    // Nothing before it: handled now, as the message arrives.
    const done = before ? before.then(() => this.dispatch(msg, at, stops)) : this.dispatch(msg, at, stops);
    const settled = done.catch(() => undefined);
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return done;
  }

  /** Whether another session of this run is starting, or live until its worker is confirmed gone. */
  /** The runner tool with its own image (`sandbox.image`) a ref names: in a worker of its own under gVisor, or the session doesn't start. */
  /** Where the runner keeps its runs and state (`roots[0]`). */
  private get root(): string {
    return this.config.roots[0]!;
  }

  /** The tools of a live sandboxed session, while it runs. */
  toolsOf(sessionId: string): SessionTools | undefined {
    return this.bridges.get(sessionId)?.tools;
  }

  private ownImage(ref: McpServerRef): SandboxedTool | undefined {
    const server = ref.type === "runner" && Object.hasOwn(this.config.mcpServers ?? {}, ref.tool) ? this.config.mcpServers![ref.tool] : undefined;
    return server?.sandbox ? (server as SandboxedTool) : undefined;
  }

  /** Why a start that names a runner tool with its own image can't run here: no gVisor sandbox. */
  /** The `fetch` a sandboxed session's tool server at `url` is reached with: Dispand's own, or the supervisor's guarded one. */
  private toolFetch(sandbox: Sandbox, url: URL): Promise<typeof fetch> {
    return url.origin === new URL(this.config.server).origin ? Promise.resolve(dispandFetch) : sandbox.fetchFor(url);
  }

  /** The names of a start's runner tools with an image of their own (the Browser), each in a worker of its own. */
  private imageTools(start: SessionStart): Set<string> {
    return new Set((start.restricted ? [] : start.mcpServers.filter((r) => this.ownImage(r))).map((r) => r.name));
  }

  private needsGvisor(start: SessionStart): string | undefined {
    return this.imageTools(start).size > 0 && this.options.sandbox?.runtime !== "runsc" ? TOOL_NEEDS_GVISOR : undefined;
  }

  private runInUse(runKey: string, sessionId: string): boolean {
    for (const [id, other] of this.starting) if (id !== sessionId && other.cwd.runKey === runKey) return true;
    for (const [id, folder] of this.folders) if (id !== sessionId && basename(folder) === runKey) return true;
    return false;
  }

  /**
   * A start over (`starting`) or a session that ended (`folders`) uses its run folder no more: its last use is now, unless
   * the run is still in use, by that start's own live session or another.
   */
  /** Whether a start may take its run folder now, else says why: its new folder and transcripts would go with the old ones, or its use can't be saved. */
  private takesFolder(start: SessionStart, emit: (event: HarnessEvent) => void): boolean {
    const refused: HarnessEvent | undefined = this.removing.has(start.cwd.runKey)
      ? { type: "error", message: "this run's folder is being removed: try again" }
      : this.lastUse.use(start.cwd.runKey)
        ? undefined
        : USE_NOT_SAVED;
    if (refused) emit(refused);
    return !refused;
  }

  private leaveFolder(from: Map<string, unknown>, start: SessionStart): void {
    from.delete(start.sessionId);
    if (!this.runInUse(start.cwd.runKey, "")) this.lastUse.date([start.cwd.runKey]);
  }

  /** The bytes the run folders held after the last sweep: null until this process's first one has summed them. */
  runsBytes: number | null = null;

  /** Removes the run folders nobody used for `keepRunsDays` days, with all this runner keeps of them (`sweepRuns`); the first call, at its start, only dates them. Never throws. */
  async cleanUpRuns(now = Date.now()): Promise<void> {
    const atStart = !this.swept;
    this.swept = true;
    try {
      this.resumes.readable();
      this.runsBytes = await sweepRuns({
        root: this.cleanupRoot,
        keepDays: this.config.keepRunsDays ?? 0,
        atStart,
        lastUse: this.lastUse,
        inUse: (runKey) => this.runInUse(runKey, ""),
        removing: async (runKey, remove) => {
          this.removing.add(runKey);
          try {
            const ids = this.resumes.of(runKey);
            // Saved before any file goes: stopped partway, a runner started again never resumes in half a folder. If it can't be, nothing goes.
            if (ids.length > 0) this.resumes.forget(runKey);
            try {
              await remove();
            } finally {
              for (const id of ids) this.usage.remove(id);
            }
          } finally {
            this.removing.delete(runKey);
          }
        },
        now,
      });
    } catch (err) {
      // A file error's text names local paths: its code only.
      console.error(`Cleanup: this sweep failed, trying again at the next one: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
  }

  stagedPackages(sessionId: string): SkillPackage[] {
    return this.staged.get(sessionId) ?? [];
  }

  async commands(sessionId: string) {
    const session = this.live.get(sessionId);
    if (!session?.commands) throw new Error("Session unavailable");
    return session.commands();
  }

  /**
   * A start's files, copied into its run folder (`copyAttachments`). Its stop or the runner's shutdown ends the
   * copy, the fetch in flight too, rather than after each file's timeout: a shutdown waits for starts still preparing.
   */
  private startFiles(start: SessionStart, cwd: string): Promise<string | undefined> {
    const own = new AbortController();
    this.startAborts.set(start, own);
    if (this.stoppedStarts.has(start)) own.abort();
    return copyAttachments(cwd, start.files!, this.options.skills, () => false, AbortSignal.any([own.signal, this.closing.signal]));
  }

  /** `at` and `stops`: the `disconnects` and `stops` counts when `msg` arrived. */
  private async dispatch(msg: Unnumbered<SessionMessage>, at: number, stops: number): Promise<void> {
    // Its input number, when it has one (protocol 43): what the session says it answered (`answered`, protocol 62).
    const n = (msg as { n?: number }).n;
    if (msg.type === "session.start") {
      const attempt = { live: false, grants: { at }, stops, n };
      // A steered start is run the strictest way from here on, whatever it holds (`asRun`).
      const started = this.start(asRun(msg.start), attempt);
      this.inFlight.add(started);
      return started.finally(() => {
        this.inFlight.delete(started);
        // A start that never went live (refused, failed, cancelled) holds the session no more.
        if (!attempt.live) this.inputs.end(msg.start.sessionId);
      });
    }
    const session = this.live.get(msg.sessionId);
    if (msg.type === "session.interrupt" && msg.turnId !== undefined && msg.requestId !== undefined) {
      let outcome: "requested" | "stale" | "failed" = "stale";
      if (session) {
        try {
          outcome = (await session.interrupt(msg.turnId)) ?? "failed";
        } catch {
          outcome = "failed";
        }
      }
      return this.emit(msg.sessionId, { type: "interrupt-result", turnId: msg.turnId, requestId: msg.requestId, outcome });
    }
    // Not running (ended, stopped, never started here): said once per session per connection,
    // which is what lets Dispand resume a lost session; nothing while the backlog is full.
    // A stop for a session that isn't here has nothing to end, and nothing for Dispand to resume: nor has one helper's stop.
    if (!session) {
      if (msg.type === "session.stopHelper") return;
      return msg.type === "session.stop" ? this.emit(msg.sessionId, { type: "session-ended" }) : this.notRunning(msg.sessionId);
    }
    if (msg.type === "session.stop") {
      this.stopping.add(msg.sessionId);
      // A held session ends quietly, once its cut turn has: nothing failed, and no call's usage is lost.
      if (!session.endHeld()) session.stop(STOPPED);
      return;
    }
    if (msg.type === "session.stopHelper") {
      // Not awaited: the CLI says when it stopped, as its helper's end.
      void session.stopHelper?.(msg.helperId).catch(() => undefined);
      return;
    }
    if (msg.type === "session.permissions") {
      session.narrowPermissions?.(msg.servers);
      this.bridges.get(msg.sessionId)?.keep(msg.servers);
      const seen = this.grantsAt.get(session);
      if (seen) seen.at = Math.max(seen.at, at);
    } else if (msg.type === "session.send") {
      // Its files are in place before the text that names them reaches the CLI (this session's messages wait meanwhile).
      const cwd = this.folders.get(msg.sessionId);
      const gone = () => this.live.get(msg.sessionId) !== session || this.stopping.has(msg.sessionId);
      const failed = msg.files?.length && cwd ? await copyAttachments(cwd, msg.files, this.options.skills, gone) : undefined;
      // Stopped while its files were fetched: the message goes nowhere.
      if (gone()) return;
      const text = failed ? `${msg.text}\n\n${failed}` : msg.text;
      if (!msg.steer) return session.send(text, n);
      const { turnId, requestId } = msg.steer;
      // Not awaited: an answer the turn waits for must not queue behind it.
      const outcome = session.steer ? session.steer(turnId, text, n) : (session.send(text, n), Promise.resolve("queued" as const));
      void outcome.then((outcome) => this.emit(msg.sessionId, { type: "steer-result", turnId, requestId, outcome }));
    } else if (msg.type === "session.answer") session.answer(msg.questionId, msg.answer, n);
    else if (msg.hold) {
      console.log(`dispand-runner: session ${msg.sessionId} held (${msg.hold})`);
      this.held.add(msg.sessionId);
      await session.hold();
    } else await session.interrupt();
  }

  /** A session's side of its worker's model forwarder: refused while held, each call's report sent as the session's, and its end when the provider refuses the runner's key. */
  private meter(sessionId: string, emit: (event: HarnessEvent) => void): Meter {
    return {
      held: () => this.held.has(sessionId),
      used: (report) => void (report && emit(report)),
      keyRefused: (provider) => this.live.get(sessionId)?.stop(MODEL_KEY_REFUSED[provider]),
    };
  }

  /**
   * Narrows a starting or live session's outside access to `hosts` (`session.narrow`, protocol 65): every worker it has or
   * starts. Refused when the session isn't here, or runs outside a sandbox, whose proxy alone can narrow it.
   */
  narrow(msg: Extract<ServerToRunner, { type: "session.narrow" }>): Extract<RunnerToServer, { type: "session.narrowed" }> {
    const held = this.narrowings.get(msg.sessionId);
    let error: string | undefined;
    if (!held) error = "This session isn't running on its runner any more.";
    else if (!held.enforced) error = NARROWING_NEEDS_SANDBOX;
    else held.narrowing.narrow(msg.hosts);
    return { type: "session.narrowed", requestId: msg.requestId, ...(error ? { error } : {}) };
  }

  /**
   * A file the session's agent read (`files.fetch`), copied into its run folder as a chat message's are, and the reply:
   * with why not, for the agent, when it isn't there.
   */
  async fetchFiles(msg: Extract<ServerToRunner, { type: "files.fetch" }>): Promise<Extract<RunnerToServer, { type: "files.fetched" }>> {
    const session = this.live.get(msg.sessionId);
    const cwd = this.folders.get(msg.sessionId);
    const gone = () => this.live.get(msg.sessionId) !== session || this.stopping.has(msg.sessionId);
    const skills = this.options.skills;
    const failed = !session || !cwd || (await copyAttachments(cwd, msg.files, skills && { ...skills, sessionId: msg.sessionId }, gone, this.closing.signal));
    // A fixed reason, never `copyAttachments`' own words: they can name the runner's folders.
    const error = !session || !cwd || gone() ? "This session isn't running on its runner any more." : failed ? "The runner couldn't copy the file." : undefined;
    return { type: "files.fetched", requestId: msg.requestId, ...(error ? { error } : {}) };
  }

  /**
   * Hands Dispand the file a session's agent made in its run folder (`files.send`, protocol 59): read anchored there
   * (`readRunFile`: a regular file, reached without a link), then uploaded for this request. Refused in a fixed sentence
   * with a fixed reason, never the error's own words.
   */
  async handBackFile(msg: Extract<ServerToRunner, { type: "files.send" }>): Promise<Extract<RunnerToServer, { type: "files.sent" }>> {
    const session = this.live.get(msg.sessionId);
    const gone = () => this.live.get(msg.sessionId) !== session || this.stopping.has(msg.sessionId);
    const cwd = session && !gone() ? this.folders.get(msg.sessionId) : undefined;
    const skills = this.options.skills;
    const ended = "This session isn't running on its runner any more.";
    let error: string | undefined;
    if (!cwd) error = ended;
    else if (!skills) error = "This runner has no way to send files to Dispand.";
    else
      try {
        const bytes = await readRunFile(cwd, msg.path);
        // Not for a session that ended while its file was read.
        if (gone()) error = ended;
        else await uploadRunFile(skills.server, skills.token, msg.requestId, bytes, this.closing.signal);
      } catch (err) {
        error = `The runner couldn't hand over the file: ${err instanceof AttachmentsRefused ? err.message : "it couldn't be read or sent"}.`;
      }
    return { type: "files.sent", requestId: msg.requestId, ...(error ? { error } : {}) };
  }

  /** Each running check's stop, with its request: a shutdown, a revocation or any `stopAll` ends them, as it ends sessions; `check.stop` ends one. */
  private readonly checkStops = new Map<AbortController, string>();

  /**
   * Runs a "Done when" check on a public repository's commit (`check.run`, protocol 66, `check.ts`): refused while the
   * runner drains or stops, as a start is. No run folder is involved. Only on a runner with a sandbox, `MAX_CHECKS` at once. Never
   * rejects: what fails on the way (a full disk, a file where a folder was) is a check that couldn't run.
   */
  async runCheck(msg: CheckRunMessage): Promise<CheckRanMessage> {
    const refused = (error: string): CheckRanMessage => ({ type: "check.ran", requestId: msg.requestId, durationMs: 0, error });
    if (this.refusing) return refused(CHECK_STOPPING);
    // Only in a worker of its own under gVisor, as a runner tool's: a plain install, or runc, doesn't run a Job's commit.
    if (this.options.sandbox?.runtime !== "runsc") return refused(CHECK_NO_SANDBOX);
    if (this.checkStops.size >= MAX_CHECKS) return refused(CHECK_BUSY);
    try {
      return await this.checkIn(msg);
    } catch {
      return refused(CHECK_NOT_STARTED);
    }
  }

  /** Stops a running check (`check.stop`, protocol 67): its Job stopped. Its worker goes at once; one this runner doesn't run is no matter. */
  stopCheck(msg: CheckStopMessage): void {
    for (const [stop, requestId] of this.checkStops) if (requestId === msg.requestId) stop.abort();
  }

  private async checkIn(msg: CheckRunMessage): Promise<CheckRanMessage> {
    const root = realOf(this.config.roots[0]!);
    // A stop ends it, as it ends a session: answered, and its worker or process gone before the runner is.
    const stop = new AbortController();
    if (this.refusing) stop.abort();
    this.checkStops.set(stop, msg.requestId);
    const named = `check ${msg.requestId}`;
    const running = runCheck(msg, {
      ...{ root, signal: stop.signal, sandbox: this.options.sandbox!, server: this.config.server },
      remove: (worker) => removed(worker, named),
    });
    const settled = running.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.add(settled);
    try {
      return await running;
    } finally {
      this.checkStops.delete(stop);
      this.inFlight.delete(settled);
    }
  }

  /** Fetches a plugin's server, checked against this machine's record, ready to start. */
  private pluginServer(ref: Parameters<typeof launchPluginServer>[2]) {
    if (!this.options.skills) throw new ToolRefused("this runner can't start plugin servers");
    const { server, token, stateDir, pluginServersDir = stateDir } = this.options.skills;
    return launchPluginServer(this.config, pluginServersDir, ref, (id) => fetchPlugin(server, token, id));
  }

  /** The packages a session is given as files, and the names of those its CLI has installed natively (`native-skills.ts`). */
  private async besideNative(packages: SkillPackage[], start: SessionStart) {
    // Native installations (Skillshare) are the bare install's: in a worker, or a steered session (no user settings), files.
    // Codex's are asked for even then: a skill the machine's owner turned off there stays off (`skillsOff`).
    const bare = !this.options.sandbox && (start.harness === "codex" || !start.steered);
    const listed = bare && packages.some((pkg) => pkg.nativePlugin) && this.options.nativePlugins;
    const native = listed ? await listed.request({ action: "list" }, "wait") : {};
    return {
      // A Codex session keeps every package: it can't read the one installed in Codex's home (`nativeTwins`).
      fallback: start.harness === "codex" ? packages : fallbackPackages(packages, start.harness, native),
      aliases: nativeSkillAliases(packages, start.harness, native),
    };
  }

  /** Whether a session's commands run in a command worker: its CLI then starts none of its plugins' language servers or monitors itself. */
  private split(start: SessionStart): boolean {
    return Boolean(start.grant && this.options.sandbox?.personalInternet);
  }

  /** How Codex gets a session's native plugins: from its folder, and their servers on its exec server when its commands run in a command worker. */
  private codexView(start: SessionStart, cwd: string): { cwd: string; execServer: boolean } | undefined {
    return start.harness === "codex" ? { cwd, execServer: this.split(start) } : undefined;
  }

  /**
   * `attempt.live`: set once the session is live, which then holds what it took until it ends.
   * `attempt.grants`: when its tool grants last came (`grantsAt`). `attempt.stops`: the `stops` count when it arrived.
   */
  private async start(start: SessionStart, attempt: { live: boolean; grants: { at: number }; stops: number; n?: number }) {
    this.grantsAt.set(start, attempt.grants);
    // Taken as its message arrived: a `stopAll` (a revoked runner, say) while it waits, in its queue or below, cancels it too.
    const stops = attempt.stops;
    let recorded = false;
    /** How the launched session ended, for its log line: its last result or error, never their words. */
    let outcome = "exited";
    /** A resumed CLI that has reported nothing yet: failing now, it didn't take its transcript. */
    let unproven = false;
    /** Set when this start's own worker retired between turns (its grant ended). */
    let retired = false;
    let relay: GrantRelay | undefined;
    const emit = (event: HarnessEvent) => {
      if (event.type === "error" && retired) return;
      if (event.type === "turn-end" || event.type === "turn-start") this.turnSeen(start.sessionId, event.type);
      if (event.type !== "error") unproven = false;
      // shortcut: any failure of a resumed CLI before its first event counts (a sign-in lapse too), the next start is then fresh, told the conversation; classify per CLI if that costs a transcript that mattered.
      else if (unproven && !this.stopping.has(start.sessionId) && this.stops === stops) event = { ...event, kind: "cannot-resume" };
      if (event.type === "cli-session") {
        this.resumes.record(event.cliSessionId, start.cwd.runKey);
        recorded = true;
      }
      if (event.type === "result") outcome = "succeeded";
      if (event.type === "error") outcome = "failed";
      // Nothing it reports shows the tokens Dispand gave it (its Job's, its grant's relay's) or the runner's own.
      const out = outgoing(event, [start.jobToken, relay?.token, this.options.skills?.token], (id) => this.live.get(start.sessionId)?.answer(id, TOKEN_SHOWN));
      if (out) this.emit(start.sessionId, out);
    };
    // Stopping: nothing starts, and nothing is reported (Dispand starts it again after the restart).
    if (this.refusing) return;
    // Every refusal known in advance comes before the run folder exists.
    // A personal session retiring (its grant ended) is no live one for its next grant's start: that start waits for its teardown below.
    if ((this.live.has(start.sessionId) && !(start.grant && this.stopping.has(start.sessionId))) || this.starting.has(start.sessionId))
      return emit(SESSION_ALREADY_RUNNING);
    // `hello` lists every live session, up to the protocol's limit.
    if (this.live.size + this.starting.size >= MAX_LIVE_SESSIONS) {
      return emit({ type: "error", message: `this runner already runs ${MAX_LIVE_SESSIONS} sessions, at most ${MAX_LIVE_SESSIONS} at once` });
    }
    const refusal = "this runner can't keep a new session's events: its disk is full, or Dispand was unreachable and its backlog is full. Try again later";
    if (this.options.accepting && !this.options.accepting()) return emit({ type: "error", message: refusal });
    if (start.skills.length > 0 && !this.options.skills) return emit({ type: "error", message: "this runner can't load skills" });
    // Keep the checked executable for this start if a CLI refresh finishes while staging files.
    const { codex, claude, claudeVersion } = this.options;
    if (start.harness === "codex") {
      const problem = codex ? codexRequired(codex.version, start.restricted) : "Codex isn't installed on this machine, or doesn't run";
      if (problem) return emit({ type: "error", message: problem });
      if (start.restricted && codex!.version !== RESTRICTED_CODEX) {
        console.warn(
          `dispand-runner: restricted session ${start.sessionId} runs on Codex ${codex!.version}, its switches were checked on ${RESTRICTED_CODEX}: run restricted-tools.test.ts on this version`,
        );
      }
    } else if (!atLeast(claudeVersion, MIN_CLAUDE)) {
      return emit({ type: "error", message: `Claude Code ≥ ${MIN_CLAUDE} required (found ${claudeVersion ?? "none"}): update claude on this machine` });
    }
    if (start.permissionMode === "bypassPermissions" && !this.allowBypass) return emit({ type: "error", message: new BypassRefused().message });
    const sandbox = this.options.sandbox;
    // A personal action: only in a gVisor worker whose one model route is its grant's relay, on an enrollment this runner holds.
    let personal:
      { grant: SessionStart["grant"] & object; harness: SubscriptionHarness; credential: CredentialSource; since: { mono: number; wall: number } } | undefined;
    if (start.grant) {
      const grant = start.grant;
      // Its first deadline counts from its arrival, before any wait below.
      const since = { mono: performance.now(), wall: Date.now() };
      const options = this.options.personal;
      const harness = start.harness;
      if (!options || !sandbox || sandbox.runtime !== "runsc" || !Object.hasOwn(SUBSCRIPTION_PROVIDERS, harness))
        return emit({ type: "error", message: PERSONAL_NEEDS_GVISOR });
      const credential = options.credential(harness, grant.enrollmentId);
      if (!credential) return emit({ type: "error", message: "this runner holds no such enrollment: enroll the subscription again" });
      if (this.endedGrants.has(grant.id) || this.grants.has(grant.id)) return emit({ type: "error", message: GRANT_ENDED });
      // The run's previous grant ends here, and its worker must be confirmed gone, its whole process tree with it: else this one stays paused.
      for (const [id, held] of this.grants) if (held.runKey === start.cwd.runKey) this.endGrant(id);
      const previous = this.grantRuns.get(start.cwd.runKey);
      // Registered while it waits: a permission update narrows this start (`handle`), never the retiring worker of the same id.
      this.starting.set(start.sessionId, start);
      const gone = previous
        ? await Promise.race([previous.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), TEARDOWN_WAIT_MS).unref())])
        : true;
      this.starting.delete(start.sessionId);
      if (!gone) return emit({ type: "error", message: "this run's previous worker isn't confirmed gone yet: the action stays paused" });
      if (this.refusing) return;
      personal = { grant, harness, credential, since };
    }
    // One worker per run: a run whose session (by any id) is starting or live isn't attached to a second one.
    if (sandbox && this.runInUse(start.cwd.runKey, start.sessionId)) {
      return emit({ type: "error", message: "this run's previous session is still running on this runner: try again once it has ended" });
    }
    // A mode not verified on this host's runtime, or a tool with its own image off gVisor: refused before its worker starts, never retried in bypass.
    const notVerified = (sandbox ? unverified(sandbox.runtime, start) : undefined) ?? this.needsGvisor(start);
    if (notVerified) return emit({ type: "error", message: notVerified });
    // A Job holding private code starts narrowed: refused where no proxy stands between its workers and the internet.
    if (start.narrowed?.length && !sandbox) return emit({ type: "error", message: NARROWING_NEEDS_SANDBOX });
    // A plugin's stdio servers, launched once the start is registered (in the `try` below): until then they are left out of the checks.
    const launches = new Map<string, Launch>();
    let launched = false;
    // The session's MCP servers: a runner tool must be one of this machine's own (ToolRefused).
    let claudeMcp: ReturnType<typeof mcpConfigFor> = {};
    let codexMcp: ReturnType<typeof codexMcpServers> | undefined;
    const prepareMcp = () => {
      claudeMcp = {};
      codexMcp = undefined;
      // Restricted: no server of the start's and not the Job's tools server, only the Job's own (`job`).
      const refs = start.restricted
        ? withJobServer([], this.config.server, start.jobToken).filter((r) => r.name === JOB_SERVER_NAME)
        : withJobServer(
            start.mcpServers.filter((r) => launched || (r.type !== "plugin" && !this.ownImage(r))),
            this.config.server,
            start.jobToken,
          );
      // A Job's runner tools hand their files to that Job, at this runner's own server.
      const options = {
        launches,
        ...(start.jobToken === undefined ? {} : { files: { url: new URL(JOB_FILES_PATH, this.config.server).href, token: start.jobToken } }),
      };
      if (refs.length > 0) {
        // In a sandbox, the supervisor connects to them all (`sandbox/tools.ts`), from the one form.
        if (start.harness === "codex" && !sandbox) codexMcp = codexMcpServers(refs, this.config.mcpServers, options);
        else claudeMcp = mcpConfigFor(refs, this.config.mcpServers, options);
      }
    };
    try {
      prepareMcp();
    } catch (err) {
      return emit(failure("start", err, start.sessionId));
    }
    /** Stopped since it began, by `stopAll` or its own stop: it launches nothing more. */
    const stopped = () => this.stops !== stops || this.stoppedStarts.has(start);
    const resuming = !this.removing.has(start.cwd.runKey) && this.resumes.resumable(start);
    if (start.resumeCliSessionId !== undefined && !resuming)
      return emit({ type: "error", kind: "cannot-resume", message: "can't resume: this runner didn't run that CLI session in that folder" });
    if (!this.takesFolder(start, emit)) return;
    this.starting.set(start.sessionId, start);
    // Registered before any worker starts: a narrowing that comes while it prepares holds for every worker it then starts.
    const narrowed = { narrowing: new Narrowing(start.narrowed), enforced: !!sandbox };
    this.narrowings.set(start.sessionId, narrowed);
    const narrowing = narrowed.narrowing;
    let created: string | undefined;
    let worker: Worker | undefined;
    let sessionTools: SessionTools | undefined;
    let program: Awaited<ReturnType<CodexCopies["use"]>> | undefined;
    const pluginWorkers: { remove(): Promise<void> }[] = [];
    // The session's skill packages, written again at every start or resume, gone when it ends.
    const skills = this.options.skills;
    const pluginsDir = skills && start.skills.length > 0 ? sessionPluginsDir(skills.stateDir, start.sessionId) : undefined;
    // Its native plugins' views (managed servers left out), beside its skill packages: gone with them.
    const viewsDir = skills && start.nativePlugins?.length ? join(sessionPluginsDir(skills.stateDir, start.sessionId), "..", "native") : undefined;
    const dropSkills = async () => {
      if (viewsDir) await removeSkills(viewsDir).catch(() => undefined);
      if (pluginsDir) await removeSkills(pluginsDir).catch(() => undefined);
    };
    // A folder this start created, while no CLI session is filed under it, goes again if the start fails.
    let memoryIn: string | undefined;
    // `confirm` (a start that never went live): its promise also waits for its worker and its plugin servers' workers confirmed gone.
    const cleanUp = (confirm = false) => {
      if (this.narrowings.get(start.sessionId) === narrowed) this.narrowings.delete(start.sessionId);
      if (relay) {
        relay.revoke();
        if (this.grants.get(relay.grantId)?.relay === relay) this.grants.delete(relay.grantId);
      }
      // A start cancelled after its worker was set up: its route and network go too, and its plugin servers' workers.
      const own = worker && (confirm ? removed(worker, `session ${start.sessionId} of run ${start.cwd.runKey}`) : worker.remove().catch(() => undefined));
      // Its machine's own tool servers, then the workers, retried until the runtime confirms each gone, whether or not the caller waits.
      const served = [sessionTools?.close(), ...pluginWorkers.splice(0).map((w) => removed(w, `session ${start.sessionId}`))];
      if (created && !recorded) rmSync(created, { recursive: true, force: true });
      const memory = !(created && !recorded) && memoryIn ? removeMemoryFiles(memoryIn).catch(() => undefined) : undefined;
      return Promise.all([memory, dropSkills(), program?.done().catch(() => undefined), ...(confirm ? [own, ...served] : [])]).then(() => undefined);
    };
    /**
     * Ends a start shut down (silently, its cleanup left to run) or stopped while it prepared. A stopped one is torn down as
     * a live session's end is: its stop, queued behind it, then says the session ended; a `stopAll` says why.
     */
    const halt = async () => {
      // Its own stop waits for its worker confirmed gone, even while the runner shuts down.
      // A drain (not a shutdown) waits for its worker confirmed gone too: it has the time.
      if (this.refusing && !this.stoppedStarts.has(start)) return cleanUp(!this.shuttingDown);
      await cleanUp(true);
      if (!this.stoppedStarts.has(start)) emit({ type: "error", message: this.stopMessage });
    };
    try {
      if (this.refusing || stopped()) return await halt(); // Stopped while it waited (queued, or for its run's last worker): nothing is fetched.
      // Fetched, checked against this machine's record and written before the run folder exists, the start registered meanwhile.
      for (const ref of start.restricted ? [] : start.mcpServers) {
        const tool = this.ownImage(ref);
        if (ref.type !== "plugin" && !tool) continue;
        const launch = ref.type === "plugin" ? await this.pluginServer(ref) : undefined;
        if (!sandbox) launches.set(ref.name, launch!);
        else {
          if (this.refusing || stopped()) return await halt();
          // Its code, or its image, runs in a worker of its own, which goes with the session; an image's reaches its worker (`own-app.ts`).
          const served = await (tool
            ? serveToolInWorker(sandbox, tool, this.root, async () => worker?.address(), narrowing)
            : serveInWorker(sandbox, launch!, this.root, narrowing));
          pluginWorkers.push(served);
          launches.set(ref.name, served.launch);
        }
      }
      launched = true;
      // Fetched before the run folder exists: a failed fetch leaves nothing behind.
      const packages = skills && pluginsDir && !start.restricted ? await (skills.fetch ?? fetchPackages)(skills.server, skills.token, start) : [];
      const cwd = await resolveWorkdir(this.config, start.cwd, this.options.forbidden, resuming);
      if (!resuming) created = cwd;
      const { fallback, aliases } = await this.besideNative(packages, start);
      // Codex resolves aliases itself, after its exact catalog names (a scope can share an alias).
      const resolve = (text: string) => (start.harness === "codex" ? text : resolveSkillAlias(text, aliases));
      // Written before the worker exists: it mounts this folder read-only, at the same path, and nothing else of the state dir.
      const pluginRoots = pluginsDir ? await writeSkills(pluginsDir, fallback) : [];
      // Its worker mounts the run folder and the conversation's CLI home, next to the runs.
      // A personal one: a fresh worker for its grant, whose only model route is that grant's relay.
      if (personal) {
        // Ended, or taken by another start, while this one prepared: checked as it is reserved, with no wait in between.
        if (this.endedGrants.has(personal.grant.id) || this.grants.has(personal.grant.id)) throw new Told(GRANT_ENDED);
        relay = new GrantRelay({
          grant: personal.grant,
          harness: personal.harness,
          checks: this.options.personal!.checks,
          credential: personal.credential,
          since: personal.since,
          onLapse: () => this.endGrant(personal.grant.id),
          ...(this.options.personal!.upstream ? { upstream: this.options.personal!.upstream } : {}),
        });
        this.grants.set(relay.grantId, { relay, sessionId: start.sessionId, runKey: start.cwd.runKey, retire: () => void (retired = true) });
      }
      // A resume's files, before the CLI reads the prompt naming them (a failed copy is said there); after the relay, which renews a grant meanwhile.
      const failed = start.files?.length ? await this.startFiles(start, cwd) : undefined;
      start.prompt = failed ? `${resolve(start.prompt)}\n\n${failed}` : resolve(start.prompt);
      // Its native plugins (the image only: the bare install keeps Skillshare), each checked against the digest its start named.
      const stored =
        sandbox && skills && !start.restricted && start.nativePlugins?.length
          ? await nativePluginFolders(skills.stateDir, start.nativePlugins, fetchNativePlugin(skills.server, skills.token))
          : [];
      // Derived at each start from the stored files: a server registered since is left out too.
      const plugins = stored.length ? await nativePluginViews(viewsDir!, stored, start.nativePlugins!, this.codexView(start, cwd), this.split(start)) : [];
      // Codex installs them from a marketplace listing them, written beside their views.
      const market = plugins.length && start.harness === "codex" ? await codexMarketplace(viewsDir!, plugins) : undefined;
      // Their hooks run only as managed hooks of Codex's requirements, the supervisor's file the worker mounts read-only.
      const requirements = market ? await codexRequirementsFile(viewsDir!, this.codexView(start, cwd)?.execServer) : undefined;
      if (sandbox && (this.refusing || stopped())) return await halt();
      worker = sandbox
        ? await sandbox.worker(cwd, join(this.config.roots[0]!, "cli", start.cwd.runKey), pluginsDir ? [pluginsDir] : [], {
            plugins,
            ...(market ? { marketplace: market.dir } : {}),
            ...(requirements ? { requirements: requirements.dir } : {}),
            ...(relay ? { relay: relay.handle, commands: start.harness } : { meter: this.meter(start.sessionId, emit) }),
            // A Job's git, through the supervisor to its server's gateway with the Job's token (`git-route.ts`).
            ...(start.jobToken === undefined ? {} : { git: { server: this.config.server, token: () => start.jobToken } }),
            // The run folder's cache, where npx and Corepack keep and run what they download.
            ...{ narrowing, cache: join(cwd, CACHE_DIR) },
          })
        : undefined;
      if (relay) {
        this.grants.get(relay.grantId)!.worker = worker;
        if (relay.revoked || relay.expired) throw new Told(GRANT_ENDED);
      }
      // A Job's memory as Dispand sent it now (a resume gets it again, as it is), gone when the session ends.
      if (start.jobToken !== undefined && !start.restricted) {
        memoryIn = cwd;
        await writeMemoryFiles(cwd, start.memory ?? []);
      }
      // In a worker, Codex is the image's own.
      if (codex && start.harness === "codex" && !sandbox) program = await this.options.codexCopies?.use(codex.codexPath, this.options.forbidden ?? []);
      // Checked again right before launching: shutdown, stopAll or its own stop may have come, or the backlog filled, meanwhile.
      if (this.refusing || stopped()) return await halt();
      if (this.options.accepting && !this.options.accepting()) throw new Told(refusal);
      // A permission update may have narrowed the start while its files were fetched/written.
      prepareMcp();
      // A sandboxed session's tools: connected here, offered over the CLI's own channel, never to the worker.
      if (sandbox) {
        sessionTools = await connectTools(claudeMcp, (url) => this.toolFetch(sandbox, url), stopped, this.imageTools(start));
        // A narrowing that came while they connected counts, and so do stops.
        prepareMcp();
        sessionTools.keep(Object.keys(claudeMcp));
        claudeMcp = {};
        if (this.refusing || stopped()) return await halt();
        if (this.options.accepting && !this.options.accepting()) throw new Told(refusal);
      }
      // Where each plugin server starts: paths in its arguments are read from there by the guards.
      const serverDirs = Object.fromEntries([...launches].map(([name, launch]) => [name, launch.cwd]));
      const permissionsCurrent = () => attempt.grants.at === this.disconnects;
      const jobServer = start.jobToken === undefined ? {} : { jobServer: JOB_SERVER_NAME, ...(start.unasked ? { unasked: start.unasked } : {}) };
      unproven = resuming;
      if (this.refusing || stopped()) return await halt(); // Nothing is awaited from here until it is live.
      // Ended, or past its first deadline, while it prepared: it never launches.
      if (relay && (relay.revoked || relay.expired)) throw new Told(GRANT_ENDED);
      // What either CLI's session gets alike.
      const shared = {
        dispand: this.config.server,
        ...(sessionTools ? { sessionTools } : {}),
        allowBypass: this.allowBypass,
        secrets: this.options.forbidden ?? [],
        pluginRoots,
        serverDirs,
        permissionsCurrent,
        ...this.planLimits(start.harness, start.grant?.enrollmentId),
        ...jobServer,
      };
      // Its worker's forwarder reports each call on the runner's key: the CLI's own reports would count them twice.
      const cliEmit = worker && !relay ? (event: HarnessEvent) => void (event.type !== "usage" && emit(event)) : emit;
      const session =
        start.harness === "codex"
          ? startCodexSession(start, cwd, cliEmit, {
              codexPath: program?.path ?? codex!.codexPath,
              ...(program?.copiesDir ? { copiesDir: program.copiesDir } : {}),
              ...(codex!.env ? { env: codex!.env } : {}),
              ...(worker
                ? {
                    launch: worker.launch,
                    env: { ...codex!.env, CODEX_HOME: worker.codexHome },
                    ...(worker.openaiBaseUrl ? { modelBaseUrl: worker.openaiBaseUrl } : {}),
                  }
                : {}),
              ...(relay && worker?.relayUrl ? { subscriptionRelay: { url: worker.relayUrl, grant: relay.token } } : {}),
              ...shared,
              ...(pluginsDir ? { pluginsDir } : {}),
              ...(market
                ? {
                    nativePlugins: {
                      marketplacePath: CODEX_MARKETPLACE,
                      names: market.names,
                      requirements: requirements!,
                      roots: Object.fromEntries(market.names.map((name, i) => [name, `${NATIVE_PLUGINS}/${plugins[i]!.pluginId}`])),
                    },
                    nativeManaged: plugins.map((p, i) => ({ names: [...p.names, market.names[i]!], managed: p.managed })),
                  }
                : {}),
              skillAliases: aliases,
              ...(codexMcp ? { mcp: codexMcp } : {}),
            })
          : startClaudeSession(start, cwd, cliEmit, {
              ...claude,
              // Loaded whole by Claude Code from their read-only mounts.
              ...(plugins.length
                ? {
                    nativePlugins: plugins.map((p) => `${NATIVE_PLUGINS}/${p.pluginId}`),
                    nativeManaged: plugins.map(({ names, managed }) => ({ names, managed })),
                  }
                : {}),
              ...(worker ? { launch: worker.launch, env: { ...claude?.env, CLAUDE_CONFIG_DIR: worker.claudeConfigDir } } : {}),
              ...(relay && worker?.relayUrl ? { subscriptionRelay: { url: worker.relayUrl, grant: relay.token } } : {}),
              mcpServers: claudeMcp,
              usage: this.usage,
              ...(attempt.n !== undefined ? { startInput: attempt.n } : {}),
              ...shared,
            });
      const send = session.send.bind(session);
      session.send = (text, n) => send(resolve(text), n);
      const steer = session.steer?.bind(session);
      if (steer) session.steer = (turnId, text, n) => steer(turnId, resolve(text), n);
      this.live.set(start.sessionId, session);
      this.grantsAt.set(session, attempt.grants);
      attempt.live = true;
      // Its tools narrow with the session: servers by URL stay, the others only while still granted.
      if (sessionTools) {
        const tools = sessionTools;
        const byUrl = withJobServer(
          start.mcpServers.filter((ref) => ref.type === "http"),
          this.config.server,
          start.jobToken,
        ).map((ref) => ref.name);
        this.bridges.set(start.sessionId, { tools, keep: (servers) => tools.keep([...byUrl, ...servers.map((s) => s.name)]) });
      }
      this.folders.set(start.sessionId, cwd);
      this.staged.set(start.sessionId, fallback);
      this.toldNotRunning.delete(start.sessionId);
      // One line at the start and one at the end: ids, the harness and the outcome only (no prompt, result or error text).
      const named = `session ${start.sessionId} of run ${start.cwd.runKey} (${start.harness})`;
      console.log(`dispand-runner: ${named} started`);
      // Shutdown waits for it: memory files must not outlive their session.
      const ended = withCleanup(session.done, async () => {
        try {
          // Its grant ends with it: no request goes through its relay again.
          relay?.revoke();
        } finally {
          // Ended only once the runtime confirms its worker, and every process in it, is gone.
          if (worker) await removed(worker, named);
          // Its machine's own tool servers, and its tool and plugin servers' workers, too: a browser never outlives its session.
          await Promise.all([sessionTools?.close(), ...pluginWorkers.splice(0).map((w) => removed(w, named)), cleanUp()]);
        }
      })
        .catch(() => undefined)
        .finally(() => {
          this.live.delete(start.sessionId);
          this.held.delete(start.sessionId);
          this.inputs.end(start.sessionId);
          this.bridges.delete(start.sessionId);
          this.leaveFolder(this.folders, start);
          this.staged.delete(start.sessionId);
          this.ending.delete(ended);
          if (this.grantRuns.get(start.cwd.runKey) === ended) this.grantRuns.delete(start.cwd.runKey);
          const stopped = this.stopping.delete(start.sessionId);
          this.idle.delete(start.sessionId);
          this.turning.delete(start.sessionId);
          console.log(`dispand-runner: ${named} ended: ${stopped ? "stopped" : this.shuttingDown ? "aborted" : outcome}`);
          // Not once its next start was taken (a personal one's, which waits for this worker's end): the session is still here.
          if (stopped && !this.shuttingDown && !this.listed().some((s) => s.id === start.sessionId)) emit({ type: "session-ended" });
        });
      this.ending.add(ended);
      if (relay) this.grantRuns.set(start.cwd.runKey, ended);
    } catch (err) {
      // Stopped meanwhile (a tool server failing as it was cut, say): ended as a stopped start is.
      if (stopped()) return await halt();
      // Its worker goes with the rest, once (`cleanUp`); first when Dispand starts the session again, which writes the same folders.
      const gone = cleanUp(true);
      if (err instanceof StartAgain) await gone;
      // The server learns why the session didn't start, in words that hold nothing of this machine.
      emit(failure("start", err, start.sessionId));
      // The session stays known until then: a stop that comes meanwhile says it ended only once nothing of it is left.
      await gone;
    } finally {
      this.leaveFolder(this.starting, start);
    }
  }
}
