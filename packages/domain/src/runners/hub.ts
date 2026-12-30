import { RunnerUpdates, type UpdateStates } from "./updates.ts";
import { type BrowserViews, LocalBrowserViews } from "./browser-views.ts";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  CHECK_PROTOCOL,
  CHECK_STOP_PROTOCOL,
  CHECK_GATEWAY_PROTOCOL,
  CHECK_REFUSALS,
  DRAIN_PROTOCOL,
  type HarnessEvent,
  MAX_PLAN_WINDOWS,
  type PlanLimits,
  type PlanWindow,
  type SubscriptionStatus,
  OLDEST_PROTOCOL_VERSION,
  parseRunnerMessage,
  type RunnerDrainingMessage,
  type RunnerToServer,
  servedProtocol,
  type ServerToRunner,
} from "@dispand/runner-protocol";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { WebSocket, WebSocketServer } from "ws";
import type { Db } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { detached, inScope, type Scope } from "../db/scope.ts";
import { runners, stepRuns, subscriptionEnrollments, subscriptionLimits, workspaces } from "../db/schema.ts";
import { errorKind, logError } from "../log.ts";
import { windowKey } from "../spending/plan-holds.ts";
import { newId } from "../ids.ts";
import { emitLog, meter, recordError, spanEvent, tracer } from "../telemetry/index.ts";

const traces = tracer("runners");
const counts = meter("runners");
/** How a runner's connection attempt ended. */
const connected = (result: string) => counts.counter("dispand.runner.connections").add(1, { "dispand.result": result });
import { heldRefusal } from "../workspace/gate.ts";
import { listSessions } from "../workspace/open-sessions.ts";
import { findRunnerByToken } from "./pairing.ts";
import { confirmEnrollment, reportedSubscriptions } from "./subscriptions.ts";
import { checkGrant, onGrantEnd, personalSwitch } from "./grants.ts";
import { refuseUpgrade, RUNNER_WS_PATH, upgradePath } from "./upgrade.ts";

type EventHandler = (runnerId: string, sessionId: string, event: HarnessEvent, seq: number) => Promise<void>;
/** A session the runner's `hello` listed (starting or live), with the highest input number it took (protocol 43). */
export type HeldSession = { id: string; received: number };
/**
 * Called once per connection, when the hub has handled every event the runner sent before its
 * `hello` (up to `hello.lastSeq`): `sessions` is what the runner is starting or running, each with
 * what it took. The runner is ready (sends go out) from then on, on `connection` (`send`), and
 * everything written to it comes after that report. A failure ends the connection, so the next
 * `hello` retries.
 */
type CaughtUpHandler = (runnerId: string, sessions: HeldSession[], connection: string) => Promise<void>;
/** A runner's subscription became usable (enrolled, or signed in again): work waiting on it may go. */
type SubscribedHandler = (runnerId: string) => Promise<void>;

/** A session's numbered input (protocol 43): its start, a chat message or an answer. */
export type NumberedInput = Extract<ServerToRunner, { n: number }>;
/**
 * What became of a numbered input (`sendInput`): written now; already on the connection (`carried`:
 * written on it, or taken before its `hello`); refused as a gap; not written while the connection's
 * catch-up hasn't decided its session (`undecided`, see `decided`); not written because it was built for
 * another connection (`moved`); or not written (`offline`).
 */
export type InputWrite = "written" | "carried" | "gap" | "undecided" | "moved" | "offline";

// Bounds on what one runner can make the server hold, over all its connections: a larger frame
// closes its connection (1009), and so does sending faster than its events are handled, past these
// many messages or bytes waiting (1008). What was waiting is dropped, and so is what a replaced
// connection had waiting: the runner resends its unacked events on reconnect.
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_PENDING_MESSAGES = 1000;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
// And on how long a frame written to it may wait to leave: a runner that stops reading never lets it, so past this its
// connection ends, and the write fails as on a closed one. Nothing that awaits a write (a start, a catch-up) waits longer.
const WRITE_DEADLINE_MS = 30_000;
// And on how long it may stay silent: the hub pings it this often, and ends a connection that read nothing (not even
// the pong) from one ping to the next. A runner stuck, or not reading, answers no ping.
const PING_MS = 30_000;

/** The runner's last event handled, written after each one. */
const handled = prepared("runners.handled", (db) =>
  db
    .update(runners)
    .set({ lastSeq: sql`${sql.placeholder("seq")}` })
    .where(eq(runners.id, sql.placeholder("runnerId"))),
);

type CliReply = Extract<RunnerToServer, { type: "clis.replied" }>;
type Reply = Extract<RunnerToServer, { requestId: string }>;
/** What the hub asks and waits on; `check.stop` names the check it stops, and gets no reply. */
type Request = Exclude<Extract<ServerToRunner, { requestId: string }>, { type: "check.stop" }>;
const replies = {
  "clis.request": "clis.replied",
  "commands.request": "commands.replied",
  "models.request": "models.replied",
  "plugin.request": "plugin.replied",
  "tool.call": "tool.called",
  "tool.discover": "tool.discovered",
  "files.fetch": "files.fetched",
  "files.send": "files.sent",
  "session.narrow": "session.narrowed",
  "check.run": "check.ran",
} as const satisfies Record<Request["type"], Reply["type"]>;

type CommandsRequest = Extract<ServerToRunner, { type: "commands.request" }>;
type CommandsReply = Extract<RunnerToServer, { type: "commands.replied" }>;
type ModelsRequest = Extract<ServerToRunner, { type: "models.request" }>;
type ModelsReply = Extract<RunnerToServer, { type: "models.replied" }>;
type Discover = Extract<ServerToRunner, { type: "tool.discover" }>;
type Discovered = Extract<RunnerToServer, { type: "tool.discovered" }>;
type Call = Extract<ServerToRunner, { type: "tool.call" }>;
type Called = Extract<RunnerToServer, { type: "tool.called" }>;
type FilesFetch = Extract<ServerToRunner, { type: "files.fetch" }>;
type FilesFetched = Extract<RunnerToServer, { type: "files.fetched" }>;
type FilesSend = Extract<ServerToRunner, { type: "files.send" }>;
type SessionNarrow = Extract<ServerToRunner, { type: "session.narrow" }>;
type SessionNarrowed = Extract<RunnerToServer, { type: "session.narrowed" }>;
type FilesSent = Extract<RunnerToServer, { type: "files.sent" }>;
/** What a check on a runner older than `CHECK_PROTOCOL` says. */
export const CHECK_NEEDS_UPDATE = CHECK_REFUSALS.needsUpdate;
/** What a check on a draining runner says, as the runner itself would. */
export const CHECK_RUNNER_STOPPING = CHECK_REFUSALS.stopping;
type CheckRun = Extract<ServerToRunner, { type: "check.run" }>;
type CheckRan = Extract<RunnerToServer, { type: "check.ran" }>;
/** A `request` waiting for its reply, from that runner only. */
type Waiting = { runnerId: string; type: Reply["type"]; resolve: (reply: Reply) => void; reject: (err: Error) => void };

/**
 * Asked for each runner connection after its token and protocol checks, right before the upgrade:
 * whether this process may hold the runner's connection now (`tokenHash`: the token it presented,
 * hashed as stored). A refusal answers 503, and the runner retries with backoff, keeping the events
 * it hasn't seen acknowledged. For processes that share one database; without one, every runner is admitted.
 */
export type RunnerAdmission = (runner: { id: string; tokenHash: string }) => boolean | Promise<boolean>;

/** Why `request` got no reply. */
export class RunnerRequestFailed extends Error {
  override name = "RunnerRequestFailed";
  /** `sent` false: the request never reached the runner, so nothing of it runs there. */
  constructor(
    message: string,
    readonly sent = true,
  ) {
    super(message);
  }
}

type Connection = {
  /** Names it among the runner's connections (`send`, `onCaughtUp`). */
  id: string;
  ws: WebSocket;
  runnerId: string;
  /** The runner row's workspace, read when it connected: what it sends is handled in it, never in a scope a message names. */
  scope: Scope;
  /** The protocol it connected with: `OLDEST_PROTOCOL_VERSION` to `PROTOCOL_VERSION`. */
  protocol: number;
  /** Set once caught up after the runner's `hello`: messages flow only after it. */
  ready: boolean;
  /** How many sessions it last said it waits for while it drains (protocol 63), for its log lines: the database has the report (`runners.drain`). */
  draining?: number;
  /** From `hello` until caught up: the seq to reach and the sessions the runner reported. */
  catchUp?: { lastSeq: number; sessions: HeldSession[] };
  /**
   * By session, the highest input number the runner has on this connection: what its `hello` listed,
   * then each numbered input written on it (`sendInput`). It dies with the connection.
   */
  inputs: Map<string, number>;
  /** When each numbered input not receipted yet was written on it, by `<session>:<n>`: its receipt's latency. */
  written: Map<string, number>;
  /** Its workspace is held (`hello`): what it says is left unacknowledged, for the runner to say again after the release (`released`). */
  held: boolean;
  /** Ended (see `retire`): whatever else arrives is dropped. */
  retired: boolean;
  /** Its pings (`PING_MS`), until it ends. */
  pings?: NodeJS.Timeout;
  /** Set once its catch-up handler has returned or thrown, or it ended: no session waits for its catch-up any more. */
  caughtUp: boolean;
  /** The sessions its catch-up has decided (`decide`). */
  decided: Set<string>;
  /** By session, what waits for its catch-up to decide it (`decided`), settled then. */
  waiters: Map<string, { done: Promise<void>; settle(): void }>;
};

type Pending = { conn: Connection; raw: string; bytes: number };

/** Per runner, kept across reconnects so a new connection can't overtake the old one. */
type RunnerState = {
  /** Highest seq handled and acked (mirrors `runners.last_seq`). */
  lastSeq: number;
  /**
   * Received from any of its connections, not handled yet. One drain loop handles them one at a
   * time, in order; dropping a connection's messages filters them out, and nothing else holds them.
   */
  pending: Pending[];
  pendingBytes: number;
  draining: boolean;
  /** The drain loop under way, if any: a hand-off waits for the message it is handling. */
  drained?: Promise<void>;
};

/**
 * Holds the runners' WebSocket connections. It delivers only to a connected runner: `send` says
 * whether the message was written, and keeps nothing for later. A connection is ready once
 * caught up after its `hello`; then the engine re-sends what wasn't delivered (`onCaughtUp`).
 */
/** The stored windows a sparse report leaves out whose reset is still ahead, as many as fit beside its own. */
function keptWindows<W extends PlanWindow>({ windows }: PlanLimits, stored: W[] = []): W[] {
  const reported = new Set(windows.map(windowKey));
  const now = Date.now();
  return stored.filter((w) => !reported.has(windowKey(w)) && w.resetsAt !== undefined && w.resetsAt > now).slice(0, MAX_PLAN_WINDOWS - windows.length);
}

/** A stopping runner's last word (`runners.drain`): until when it lets its turns end, and what it still waits for. */
export type Drain = { until: Date; sessions: RunnerDrainingMessage["sessions"] };

export class RunnerHub {
  /** Its runners' update states: this process's own unless replaced (`UpdateStates`). */
  updates: UpdateStates = new RunnerUpdates();
  /** Its sessions' watched browsers: this process's own unless replaced (`BrowserViews`). */
  browserViews: BrowserViews = new LocalBrowserViews({
    protocol: (runnerId) => {
      const conn = this.connections.get(runnerId);
      return conn?.ready ? conn.protocol : undefined;
    },
    send: (runnerId, msg) => this.send(runnerId, msg),
  });
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  private readonly connections = new Map<string, Connection>();
  private readonly connectionOf = new WeakMap<WebSocket, Connection>();
  private readonly states = new Map<string, RunnerState>();
  /**
   * By runner, when its last drain report was written (`runners.drain`) and whether it listed nothing: at most one a second,
   * whatever it sends and however often it reconnects, but a first empty one after one that listed sessions.
   */
  private readonly drainWrites = new Map<string, { at: number; empty: boolean }>();
  /** Revoked in this process: refused even when an upgrade read the token before the revoke. */
  private readonly revoked = new Set<string>();
  /** Hand-offs per runner: an upgrade admitted before one doesn't attach after it. */
  private readonly handoffs = new Map<string, number>();
  /** Set by `close()`: no runner gets in any more. */
  private closing = false;
  private handler: EventHandler = async () => {};
  private caughtUpHandler: CaughtUpHandler = async () => {};
  private subscribedHandler: SubscribedHandler = async () => {};
  /** `request`s waiting for their reply, by request id. */
  private readonly waiting = new Map<string, Waiting>();
  /** The bytes a runner uploaded for its `files.send` still waiting (`takeUpload`), until `handBackFile` settles. */
  private readonly uploads = new Map<string, Buffer>();
  /** Last-seen writes of ended connections, until they settle: `close()` waits for them. */
  private readonly lastSeenWrites = new Set<Promise<unknown>>();

  /** Tells a runner each grant of its that ends (`grants.ts`), until `close()`. */
  private readonly grantEnds: () => void;

  constructor(
    private readonly db: Db,
    private readonly admission?: RunnerAdmission,
  ) {
    this.grantEnds = onGrantEnd((runnerId, grantId) => void this.send(runnerId, { type: "grant.end", grantId }));
  }

  /**
   * Accepts a `/runner/ws` upgrade carrying `Authorization: Bearer <token>`; anything else is
   * refused. Never throws, and every path leaves the socket with an error listener.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Until `ws` takes the socket over, nothing else listens: a client reset would crash the process.
    socket.on("error", () => socket.destroy());
    try {
      const path = upgradePath(req);
      if (path === null) return refuseUpgrade(socket, 400);
      if (path !== RUNNER_WS_PATH) return refuseUpgrade(socket, 404);
      const refused = this.refusal();
      if (refused) return (connected("refused"), refuseUpgrade(socket, refused));
      this.accept(req, socket, head).catch((err: unknown) => {
        logError("runner upgrade failed", err);
        refuseUpgrade(socket, 500);
      });
    } catch (err) {
      logError("runner upgrade failed", err);
      refuseUpgrade(socket, 500);
    }
  }

  /**
   * Writes to the runner's ready connection: once written, the id of that connection; false if it
   * has none, the write fails, or it was built for another connection (`on`, as `sendInput` pins one).
   * A numbered input goes through `sendInput` instead.
   */
  /** `minProtocol`: not sent to a connection on an older protocol, which would drop it. */
  async send(runnerId: string, msg: Exclude<ServerToRunner, { n: number }>, on?: string, minProtocol = 0): Promise<string | false> {
    const conn = this.connections.get(runnerId);
    if (!conn?.ready || (on !== undefined && conn.id !== on) || conn.protocol < minProtocol) return false;
    try {
      await this.write(conn.ws, msg);
      return conn.id;
    } catch {
      return false;
    }
  }

  /**
   * The one way a session's numbered input (its start, a chat message, an answer) reaches a runner
   * (protocol 43): written on its ready connection unless the runner has it there already
   * (`carried`), and never past the next number the runner lacks there (`gap`), so the runner,
   * which takes them in order, never sees a gap. A start goes past any number (it retires those
   * before it). While the connection's catch-up hasn't decided a session, its inputs wait (`undecided`):
   * the runner may have lost it, or its permissions may not be narrowed again yet. Then an input of a
   * session the runner doesn't hold is written as is: its "not running" reply makes the server resume
   * the session. `on`: the connection it was built for (`readyConnection`), when it is pinned to one: it
   * goes on no other (`moved`). Counted by outcome.
   */
  async sendInput(runnerId: string, msg: NumberedInput, on?: string): Promise<InputWrite> {
    const result = await this.writeInput(runnerId, msg, on);
    counts.counter("dispand.runner.inputs").add(1, { "dispand.result": result });
    return result;
  }

  /** Whether the runner's ready connection holds the session: its `hello` listed it, or a start of it was written there. */
  holds(runnerId: string, sessionId: string): boolean {
    const conn = this.connections.get(runnerId);
    return !!conn?.ready && conn.inputs.has(sessionId);
  }

  /** The id of the runner's ready connection, or null: what a frame built for it is pinned to (`sendInput`). */
  readyConnection(runnerId: string): string | null {
    const conn = this.connections.get(runnerId);
    return conn?.ready ? conn.id : null;
  }

  private async writeInput(runnerId: string, msg: NumberedInput, on?: string): Promise<InputWrite> {
    const conn = this.connections.get(runnerId);
    if (!conn?.ready) return "offline";
    // Read for another connection (one that ended since): nothing of it goes on this one, which it never counts as carried.
    if (on !== undefined && conn.id !== on) return "moved";
    const sessionId = msg.type === "session.start" ? msg.start.sessionId : msg.sessionId;
    const held = conn.inputs.get(sessionId);
    if (held !== undefined && msg.n <= held) return "carried";
    if (msg.type !== "session.start" && held !== undefined && msg.n !== held + 1) return "gap";
    // During its catch-up, a session's inputs wait for it to decide the session, the runner's own included (its
    // permissions are narrowed again first); a session whose start was written on the connection is decided (below).
    if (msg.type !== "session.start" && !conn.caughtUp && !conn.decided.has(sessionId)) return "undecided";
    // One entry per session this server started or resumed on the runner during the connection, which goes with it.
    if (msg.type === "session.start" || held !== undefined) conn.inputs.set(sessionId, msg.n);
    try {
      await this.write(conn.ws, msg);
    } catch {
      // Not on the connection: the next send writes it.
      if (conn.inputs.get(sessionId) === msg.n) {
        if (held === undefined) conn.inputs.delete(sessionId);
        else conn.inputs.set(sessionId, held);
      }
      return "offline";
    }
    // Bounded: inputs a session the runner doesn't hold never gets receipted.
    if (conn.written.size >= 10_000) conn.written.clear();
    conn.written.set(`${sessionId}:${msg.n}`, performance.now());
    if (msg.type === "session.start" && !conn.caughtUp) this.decide(conn.runnerId, conn.id, sessionId);
    return "written";
  }

  /**
   * What a session's inputs wait for on the runner's ready connection: its catch-up deciding the session
   * (`decide`: it may be lost, or its permissions not narrowed again yet), or that catch-up ending, or the
   * connection's. Null when nothing is to wait for: no ready connection, its catch-up over, or the session
   * decided (or started on the connection).
   */
  decided(runnerId: string, sessionId: string): Promise<void> | null {
    const conn = this.connections.get(runnerId);
    if (!conn?.ready || conn.caughtUp || conn.decided.has(sessionId)) return null;
    let waiter = conn.waiters.get(sessionId);
    if (!waiter) {
      let settle!: () => void;
      waiter = { done: new Promise<void>((resolve) => (settle = resolve)), settle: () => settle() };
      conn.waiters.set(sessionId, waiter);
    }
    return waiter.done;
  }

  /** The catch-up of connection `connection` decided the session: its inputs may go there (`decided`). */
  decide(runnerId: string, connection: string, sessionId: string): void {
    const conn = this.connections.get(runnerId);
    if (conn?.id !== connection) return;
    conn.decided.add(sessionId);
    conn.waiters.get(sessionId)?.settle();
    conn.waiters.delete(sessionId);
  }

  /** The connection's catch-up is over (or the connection is): nothing waits for it any more. */
  private caughtUp(conn: Connection) {
    conn.caughtUp = true;
    for (const waiter of conn.waiters.values()) waiter.settle();
    conn.waiters.clear();
  }

  /** Whether input `n` of the session is on the runner's ready connection: written there, or taken before its `hello`. */
  inputOnItsWay(runnerId: string, sessionId: string, n: number): boolean {
    const conn = this.connections.get(runnerId);
    return !!conn?.ready && (conn.inputs.get(sessionId) ?? 0) >= n;
  }

  /**
   * Sends `msg` to the runner's ready connection and waits for its reply (same `requestId`, from
   * that runner). Rejects with `RunnerRequestFailed`: "runner offline" when it has no ready
   * connection or loses it meanwhile, "timed out" past `timeoutMs`.
   */
  request(runnerId: string, msg: Discover, timeoutMs = 45_000): Promise<Discovered> {
    return this.ask(runnerId, msg, timeoutMs) as Promise<Discovered>;
  }

  /**
   * Calls one action of the runner's tool, for a poll (the runner checks it may): as `request`.
   * Traced and counted by outcome (`ok`, `error` for an action that reported one, `refused` for a
   * call the runner declined, `failed` when it is offline or timed out); never the arguments or the result.
   */
  call(runnerId: string, msg: Call, timeoutMs = 45_000): Promise<Called> {
    return traces.startActiveSpan("runner.tool_call", { attributes: { "dispand.runner.id": runnerId, "dispand.request.id": msg.requestId } }, async (span) => {
      const started = performance.now();
      let result = "failed";
      try {
        const reply = (await this.ask(runnerId, msg, timeoutMs)) as Called;
        result = reply.error !== undefined ? "refused" : reply.isError ? "error" : "ok";
        return reply;
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.runner.tool_calls").add(1, { "dispand.result": result });
        counts
          .histogram("dispand.runner.tool_call.duration", { unit: "ms", description: "From a poll's call to the runner's reply" })
          .record(performance.now() - started, { "dispand.result": result });
      }
    });
  }

  /**
   * Narrows a session's outside access to `msg.hosts` (`session.narrow`, protocol 65), its Job now holding private code: as
   * `request`. Traced and counted by outcome (`ok`, `refused` when the runner says why not, `failed` offline or timed out).
   */
  narrowSession(runnerId: string, msg: SessionNarrow, timeoutMs = 15_000): Promise<SessionNarrowed> {
    return this.askCounted(["runner.session_narrow", "dispand.runner.session_narrows", "runner session narrow failed"], runnerId, msg, timeoutMs);
  }

  /**
   * Has the runner copy a file a session's agent read into that session's run folder (`files.fetch`, protocol 58): as
   * `request`. Traced and counted by outcome (`ok`, `refused` when the runner says why not, `failed` offline or timed out).
   */
  fetchFiles(runnerId: string, msg: FilesFetch, timeoutMs = 75_000): Promise<FilesFetched> {
    return this.askCounted(["runner.files_fetch", "dispand.runner.file_fetches", "runner file fetch failed"], runnerId, msg, timeoutMs);
  }

  /** `ask` for a session's request, traced, counted and logged under `span`, `counter` and `log`, by outcome as above. */
  private askCounted<R extends Reply & { error?: string }>(
    [name, counter, log]: [span: string, counter: Parameters<typeof counts.counter>[0], log: string],
    runnerId: string,
    msg: Request & { sessionId: string },
    timeoutMs: number,
  ): Promise<R> {
    return traces.startActiveSpan(name, { attributes: { "dispand.runner.id": runnerId, "dispand.session.id": msg.sessionId } }, async (span) => {
      let result = "failed";
      try {
        const reply = (await this.ask(runnerId, msg, timeoutMs)) as R;
        result = reply.error === undefined ? "ok" : "refused";
        return reply;
      } catch (err) {
        recordError(span, errorKind(err));
        logError(log, err, { runnerId });
        throw err;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter(counter).add(1, { "dispand.result": result });
      }
    });
  }

  /**
   * Asks the runner for a file in a session's run folder (`files.send`): its bytes, uploaded to `RUNNER_FILES_PATH/<requestId>`
   * while the request waits, or the runner's reason for the agent. The request id is this server's, minted for one session.
   */
  handBackFile(runnerId: string, msg: FilesSend, timeoutMs = 75_000): Promise<{ bytes: Buffer } | { error: string }> {
    return traces.startActiveSpan("runner.files_send", { attributes: { "dispand.runner.id": runnerId, "dispand.session.id": msg.sessionId } }, async (span) => {
      let result = "failed";
      try {
        const reply = (await this.ask(runnerId, msg, timeoutMs)) as FilesSent;
        const bytes = this.uploads.get(msg.requestId);
        result = reply.error === undefined && bytes ? "ok" : "refused";
        return bytes && reply.error === undefined ? { bytes } : { error: reply.error ?? "The runner didn't hand over the file." };
      } catch (err) {
        recordError(span, errorKind(err));
        logError("runner file send failed", err, { runnerId });
        throw err;
      } finally {
        this.uploads.delete(msg.requestId);
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.runner.file_sends").add(1, { "dispand.result": result });
      }
    });
  }

  /**
   * Tells the runner to stop a check it runs (`check.stop`, protocol 67), without waiting: true once written. Called where the
   * runner's connection is held, as a session's stop is (the CLI adapter's entry). A runner before 67, or offline, runs it to its
   * time limit, and its late reply is dropped. Traced, counted and logged by outcome: `ok`, `old`, `offline` or `failed`.
   */
  stopCheck(runnerId: string, requestId: string): Promise<boolean> {
    return traces.startActiveSpan("runner.check_stop", { attributes: { "dispand.runner.id": runnerId, "dispand.request.id": requestId } }, async (span) => {
      const conn = this.connections.get(runnerId);
      const result = !conn?.ready
        ? "offline"
        : conn.protocol < CHECK_STOP_PROTOCOL
          ? "old"
          : (await this.send(runnerId, { type: "check.stop", requestId }, conn.id))
            ? "ok"
            : "failed";
      span.setAttribute("dispand.result", result);
      span.end();
      counts.counter("dispand.runner.check_stops").add(1, { "dispand.result": result });
      emitLog("runners", result === "failed" ? "warn" : "info", "runner check stop", {
        "dispand.runner.id": runnerId,
        "dispand.request.id": requestId,
        "dispand.result": result,
      });
      return result === "ok";
    });
  }

  /**
   * Has the runner check a repository's commit (`check.run`, protocol 66; through the Git gateway from 68), waiting up to the check's time limit and two
   * minutes more for the copy and the worker. Traced and counted by outcome: `passed`, `failed` (its exit code or its time
   * limit), `refused` (it couldn't run, the runner says why) or `lost` (offline, gone or timed out, thrown).
   */
  runCheck(runnerId: string, msg: CheckRun): Promise<CheckRan> {
    return traces.startActiveSpan("runner.check", { attributes: { "dispand.runner.id": runnerId, "dispand.request.id": msg.requestId } }, async (span) => {
      let result = "lost";
      try {
        const conn = this.connections.get(runnerId);
        // An older runner would drop the message; a draining one takes no new work, as it takes no start (it says so too).
        const refusal = !conn
          ? CHECK_REFUSALS.offline
          : conn.protocol < (msg.gateway ? CHECK_GATEWAY_PROTOCOL : CHECK_PROTOCOL)
            ? CHECK_NEEDS_UPDATE
            : conn.draining !== undefined
              ? CHECK_RUNNER_STOPPING
              : undefined;
        if (refusal) {
          result = "refused";
          return { type: "check.ran" as const, requestId: msg.requestId, durationMs: 0, error: refusal };
        }
        const reply = (await this.ask(runnerId, msg, msg.timeoutMs + 120_000)) as CheckRan;
        result = reply.error !== undefined ? "refused" : reply.exitCode === 0 && !reply.timedOut ? "passed" : "failed";
        return reply;
      } catch (err) {
        // Never sent: no runner has it. Sent, then its runner gone: it may run on there.
        if (err instanceof RunnerRequestFailed && err.message === "runner offline") {
          result = err.sent ? "cut" : "refused";
          return { type: "check.ran" as const, requestId: msg.requestId, durationMs: 0, error: err.sent ? CHECK_REFUSALS.cut : CHECK_REFUSALS.offline };
        }
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.runner.checks").add(1, { "dispand.result": result });
        // Its outcome only: never the command or what it wrote.
        emitLog("runners", result === "passed" || result === "failed" ? "info" : "warn", "runner check completed", {
          ...{ "dispand.runner.id": runnerId, "dispand.request.id": msg.requestId, "dispand.result": result },
        });
      }
    });
  }

  /** Whether a `files.send` of this runner's still waits for its upload. */
  awaitsUpload(runnerId: string, requestId: string): boolean {
    const waiting = this.waiting.get(requestId);
    return waiting?.runnerId === runnerId && waiting.type === "files.sent" && !this.uploads.has(requestId);
  }

  /** Keeps a runner's upload for its own `files.send` that is still waiting, once; false for anything else. */
  takeUpload(runnerId: string, requestId: string, bytes: Buffer): boolean {
    if (!this.awaitsUpload(runnerId, requestId)) return false;
    this.uploads.set(requestId, bytes);
    return true;
  }

  refreshClis(runnerId: string, requestId: string): Promise<CliReply> {
    return this.ask(runnerId, { type: "clis.request", requestId }, 45_000) as Promise<CliReply>;
  }

  /** Catalog discovery is correlated to its runner and never replayed. */
  commands(runnerId: string, msg: CommandsRequest): Promise<CommandsReply> {
    return traces.startActiveSpan("runner.commands", { attributes: { "dispand.runner.id": runnerId } }, async (span) => {
      let result = "failed";
      try {
        const reply = (await this.ask(runnerId, msg, 25_000)) as CommandsReply;
        result = reply.error ? "error" : "ok";
        return reply;
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.runner.command_lists").add(1, { "dispand.result": result });
        emitLog("runners", result === "ok" ? "info" : "warn", "command discovery completed", { "dispand.runner.id": runnerId, "dispand.result": result });
      }
    });
  }

  models(runnerId: string, msg: ModelsRequest): Promise<ModelsReply> {
    return traces.startActiveSpan("runner.models", { attributes: { "dispand.runner.id": runnerId } }, async (span) => {
      let result = "failed";
      try {
        const reply = (await this.ask(runnerId, msg, 25_000)) as ModelsReply;
        result = reply.error ? "error" : "ok";
        return reply;
      } catch (err) {
        recordError(span, errorKind(err));
        throw err;
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
        counts.counter("dispand.runner.model_lists").add(1, { "dispand.result": result });
        emitLog("runners", result === "ok" ? "info" : "warn", "model discovery completed", { "dispand.runner.id": runnerId, "dispand.result": result });
      }
    });
  }

  private ask(runnerId: string, msg: Request, timeoutMs: number): Promise<Reply> {
    if (this.waiting.has(msg.requestId)) return Promise.reject(new RunnerRequestFailed("duplicate request id"));
    const reply = new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => settle(() => reject(new RunnerRequestFailed("timed out"))), timeoutMs);
      const settle = (done: () => void) => {
        clearTimeout(timer);
        this.waiting.delete(msg.requestId);
        done();
      };
      this.waiting.set(msg.requestId, {
        runnerId,
        type: replies[msg.type],
        resolve: (r) => settle(() => resolve(r)),
        reject: (err) => settle(() => reject(err)),
      });
    });
    // Not awaited: a write stalled by backpressure must not hold the caller past the timeout.
    void this.send(runnerId, msg).then((written) => {
      if (!written) this.waiting.get(msg.requestId)?.reject(new RunnerRequestFailed("runner offline", false));
    });
    return reply;
  }

  onEvent(handler: EventHandler): void {
    this.handler = handler;
  }

  onCaughtUp(handler: CaughtUpHandler): void {
    this.caughtUpHandler = handler;
  }

  onSubscribed(handler: SubscribedHandler): void {
    this.subscribedHandler = handler;
  }

  /** What the runner last said it still waits for while it drains (protocol 63), and until when; null when it isn't draining. */
  async draining(runnerId: string): Promise<Drain | null> {
    const [row] = await this.db.select({ drain: runners.drain }).from(runners).where(eq(runners.id, runnerId));
    return row?.drain ? { until: new Date(row.drain.until), sessions: row.drain.sessions } : null;
  }

  /** A person stops waiting for a draining runner: its turns are held now (`runner.hold`). False when it isn't draining. Counted and logged by outcome. */
  holdDrain(runnerId: string): Promise<boolean> {
    return traces.startActiveSpan("runner.drain_hold", { attributes: { "dispand.runner.id": runnerId } }, async (span) => {
      const conn = this.connections.get(runnerId);
      const drain = await this.draining(runnerId);
      let result = "not-draining";
      // Past its deadline it holds them already: nothing to cut short.
      if (drain && drain.until.getTime() > Date.now() && conn && conn.protocol >= DRAIN_PROTOCOL)
        result = (await this.send(runnerId, { type: "runner.hold" }, conn.id)) ? "ok" : "failed";
      // Its next report says so too; written now, the card and placement read it at once.
      if (result === "ok")
        await this.db
          .update(runners)
          // Only its deadline: a report that came meanwhile keeps the sessions it listed.
          .set({ drain: sql`jsonb_set(${runners.drain}, '{until}', to_jsonb(${new Date().toISOString()}::text))` })
          .where(and(eq(runners.id, runnerId), isNotNull(runners.drain)))
          // The hold went: its row and Audit follow even so, and the runner's next report says it.
          .catch((err: unknown) => logError("runner drain deadline not written", err, { ref: runnerId }));
      span.setAttribute("dispand.result", result);
      span.end();
      counts.counter("dispand.runner.drain_holds").add(1, { "dispand.result": result });
      emitLog("runners", result === "failed" ? "warn" : "info", "runner drain hold", { "dispand.runner.id": runnerId, "dispand.result": result });
      return result === "ok";
    });
  }

  isOnline(runnerId: string): boolean {
    return this.connections.get(runnerId)?.ready ?? false;
  }

  /** Whether the runner has a connection in this process, caught up or not. */
  isConnected(runnerId: string): boolean {
    return this.connections.has(runnerId);
  }

  /**
   * Ends every runner socket, mapped or not (a replaced one may still be closing): the app is
   * shutting down, and runners reconnect to the next process. Resolves once their last-seen times
   * are written, so the database can close after.
   */
  async close(): Promise<void> {
    this.closing = true;
    this.grantEnds();
    for (const ws of this.wss.clients) {
      const conn = this.connectionOf.get(ws);
      if (conn) this.retire(conn, 1001, "server shutting down");
    }
    await Promise.all(this.lastSeenWrites);
  }

  /**
   * Ends the runner's connection without refusing the runner, as a new connection of its replaces
   * it, and resolves once the message it was handling is handled. Its next connection, here or to
   * another process sharing the database, starts from the database's `last_seq`.
   */
  async handOff(runnerId: string): Promise<void> {
    this.handoffs.set(runnerId, (this.handoffs.get(runnerId) ?? 0) + 1);
    const conn = this.connections.get(runnerId);
    if (conn) this.retire(conn, 4002, "handed off");
    await this.states.get(runnerId)?.drained;
    // Unless it connected here again meanwhile, its seq is read anew: another process may handle its events now.
    if (!this.connections.has(runnerId)) this.states.delete(runnerId);
    spanEvent("runner.handoff", { "dispand.runner.id": runnerId });
  }

  /** Ends a revoked runner's connection; it can't connect again. */
  disconnect(runnerId: string): void {
    this.revoked.add(runnerId);
    const conn = this.connections.get(runnerId);
    if (conn) this.retire(conn, 4001, "revoked");
  }

  /**
   * The one admission rule, checked before the token lookup, after it (a revoke or a close can
   * happen while it runs), right before attaching, and for every message: why a runner can't be
   * in, or null if it can.
   */
  private refusal(runnerId?: string): 401 | 503 | null {
    if (this.closing) return 503;
    if (runnerId !== undefined && this.revoked.has(runnerId)) return 401;
    return null;
  }

  private async accept(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const [scheme, token] = (req.headers.authorization ?? "").split(" ");
    const runner = scheme === "Bearer" && token ? await findRunnerByToken(this.db, token) : null;
    if (!runner) return (connected("unauthorized"), refuseUpgrade(socket, 401));
    const refused = this.refusal(runner.id);
    if (refused) return (connected("refused"), refuseUpgrade(socket, refused));
    const protocol = req.headers["dispand-protocol"];
    const version = typeof protocol === "string" && /^[0-9]{1,9}$/.test(protocol) ? Number(protocol) : null;
    if (version !== null && !servedProtocol(version)) {
      // An older runner than the hub takes, or a newer one ahead of this server: Settings shows it as outdated, with what to run.
      await inScope(runner.scope, () => this.db.update(runners).set({ protocolVersion: version }).where(eq(runners.id, runner.id)));
      if (version < OLDEST_PROTOCOL_VERSION) return (connected("outdated"), refuseUpgrade(socket, 426, "update the runner"));
    }
    if (version === null || !servedProtocol(version) || protocol !== String(version)) return (connected("bad-protocol"), refuseUpgrade(socket, 400));
    let handoff: number | undefined;
    if (this.admission) {
      handoff = this.handoffs.get(runner.id) ?? 0;
      if (!(await this.admission({ id: runner.id, tokenHash: runner.tokenHash }))) return (connected("not-admitted"), refuseUpgrade(socket, 503));
      // Admitted now, still with the token it presented: its seq as the process that held it before left it.
      const [now] = await inScope(runner.scope, () =>
        this.db
          .select({ lastSeq: runners.lastSeq })
          .from(runners)
          .where(and(eq(runners.id, runner.id), eq(runners.tokenHash, runner.tokenHash), isNull(runners.revokedAt))),
      );
      if (!now) return (connected("unauthorized"), refuseUpgrade(socket, 401));
      runner.lastSeq = now.lastSeq;
    }
    connected(runner.held ? "held" : "accepted");
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, socket as Socket, { ...runner, protocol: version }, handoff));
  }

  /** `handoff`: the runner's hand-offs when it was admitted (`admission`); one since refuses it. */
  private attach(ws: WebSocket, socket: Socket, runner: { id: string; lastSeq: number; scope: Scope; protocol: number }, handoff?: number) {
    const conn: Connection = {
      id: newId("conn"),
      ws,
      runnerId: runner.id,
      scope: runner.scope,
      protocol: runner.protocol,
      ready: false,
      held: false,
      retired: false,
      inputs: new Map(),
      written: new Map(),
      caughtUp: false,
      decided: new Set(),
      waiters: new Map(),
    };
    this.connectionOf.set(ws, conn);
    // A malformed frame (unmasked, bad opcode…) makes `ws` emit `error` (without a listener it would
    // crash the process) and close the socket itself.
    // Listeners run with no scope, whoever fires them (`detached`): the work they start sets its own.
    ws.on(
      "error",
      detached(() => this.retire(conn)),
    );
    ws.on(
      "close",
      detached(() => this.retire(conn)),
    );
    // `ws` may complete the handshake later than the check above: check once more.
    if (this.refusal(runner.id)) return this.retire(conn, 1008, "refused");
    if (handoff !== undefined && (this.handoffs.get(runner.id) ?? 0) !== handoff) return this.retire(conn, 1013, "handed off");
    // The database's last_seq only counts on the first connection since the app started: later,
    // an older connection may still be handling an event, and its result is in memory first.
    let state = this.states.get(runner.id);
    if (!state) {
      state = { lastSeq: runner.lastSeq, pending: [], pendingBytes: 0, draining: false };
      this.states.set(runner.id, state);
    } else if (handoff !== undefined) {
      // Admitted, its seq was read again: what another process handled since counts, and never goes back.
      state.lastSeq = Math.max(state.lastSeq, runner.lastSeq);
    }
    const runnerState = state;
    const replaced = this.connections.get(runner.id);
    if (replaced) this.retire(replaced, 4000, "replaced by a new connection");
    this.connections.set(runner.id, conn);
    // Any byte read counts: a big frame still arriving on a slow link holds the pong up behind it.
    let read = -1;
    conn.pings = setInterval(
      detached(() => {
        if (socket.bytesRead === read) {
          emitLog("runners", "warn", "runner connection silent past a ping, ended", { "dispand.runner.id": conn.runnerId });
          return this.retire(conn, 1011, "no pong");
        }
        read = socket.bytesRead;
        ws.ping();
        if (conn.held) this.released(conn).catch((err: unknown) => logError("runner hold check failed", err, { runnerId: conn.runnerId }));
      }),
      PING_MS,
    );
    conn.pings.unref();
    ws.on(
      "message",
      detached((data: WebSocket.RawData) => {
        if (conn.retired) return;
        // ws hands a message, text or binary, as one Buffer (binaryType is left at nodebuffer).
        const raw = (data as Buffer).toString();
        const bytes = Buffer.byteLength(raw);
        if (runnerState.pending.length >= MAX_PENDING_MESSAGES || runnerState.pendingBytes + bytes > MAX_PENDING_BYTES) {
          return this.retire(conn, 1008, "too many pending messages");
        }
        runnerState.pending.push({ conn, raw, bytes });
        runnerState.pendingBytes += bytes;
        this.drain(runnerState).catch((err: unknown) => logError("runner inbox failed", err, { runnerId: runner.id }));
      }),
    );
  }

  /** The runner's one drain loop: takes the next pending message and handles it, until none is left. */
  private async drain(state: RunnerState) {
    if (state.draining) return;
    state.draining = true;
    let done!: () => void;
    state.drained = new Promise((resolve) => (done = resolve));
    try {
      for (let next = state.pending.shift(); next; next = state.pending.shift()) {
        state.pendingBytes -= next.bytes;
        const { conn, raw } = next;
        await inScope(conn.scope, () => this.receive(conn, state, raw));
      }
    } finally {
      state.draining = false;
      done();
    }
  }

  /**
   * The only way a connection ends, whatever the reason (socket closed, replaced, revoked, flood,
   * server error, shutdown): it leaves `connections`, its queued messages are dropped (the one in
   * flight finishes; the runner resends what wasn't acked), and its socket is closed with `code`,
   * then terminated after a second if the close handshake doesn't finish.
   */
  private retire(conn: Connection, code?: number, reason?: string) {
    if (!conn.retired) {
      conn.retired = true;
      clearInterval(conn.pings);
      this.caughtUp(conn);
      counts.counter("dispand.runner.disconnects").add(1);
      if (this.connections.get(conn.runnerId) === conn) {
        this.connections.delete(conn.runnerId);
        // Its replies can't come any more.
        for (const w of [...this.waiting.values()]) if (w.runnerId === conn.runnerId) w.reject(new RunnerRequestFailed("runner offline"));
        // Never back: the runner's next process may have said hello, and written a later time, before this lands.
        const seen = sql`greatest(${runners.lastSeenAt}, ${new Date().toISOString()}::timestamptz)`;
        const write = inScope(conn.scope, () => this.db.update(runners).set({ lastSeenAt: seen }).where(eq(runners.id, conn.runnerId)))
          .catch((err: unknown) => logError("runner last seen update failed", err, { runnerId: conn.runnerId }))
          .finally(() => this.lastSeenWrites.delete(write));
        this.lastSeenWrites.add(write);
      }
      const state = this.states.get(conn.runnerId);
      if (state) {
        state.pending = state.pending.filter((p) => p.conn !== conn);
        state.pendingBytes = state.pending.reduce((sum, p) => sum + p.bytes, 0);
      }
    }
    if (conn.ws.readyState === WebSocket.CLOSED) return;
    if (code !== undefined && conn.ws.readyState !== WebSocket.CLOSING) conn.ws.close(code, reason);
    setTimeout(() => {
      if (conn.ws.readyState !== WebSocket.CLOSED) conn.ws.terminate();
    }, 1000).unref();
  }

  private async receive(conn: Connection, state: RunnerState, raw: string) {
    // A retired connection stops, as one whose workspace is held: the runner resends what wasn't acked.
    if (conn.retired || conn.ws.readyState !== WebSocket.OPEN) return;
    if (this.refusal(conn.runnerId)) return;
    let msg: RunnerToServer;
    try {
      msg = parseRunnerMessage(raw);
    } catch {
      // A ProtocolError (its text may quote the message, so it isn't logged). The message is
      // dropped, not acked, and the connection stays: closing it would only bring the same message
      // back on reconnect. Postgres can't store some valid JSON (a NUL in a string), so this happens.
      return;
    }
    // Held, it is still heard on itself: its disk and its drain, which the card shows.
    if (conn.held && msg.type !== "runner.disk" && msg.type !== "runner.draining") return;
    const type = msg.type === "event" ? `event.${msg.event.type}` : msg.type;
    counts.counter("dispand.runner.messages").add(1, { "dispand.message.type": type });
    // Streamed words and browser frames are counted only; every other message is a span (the engine's work inside it).
    const handled = () => this.handle(conn, state, msg);
    try {
      await ((msg.type === "event" && msg.event.type === "text") || msg.type === "browser.frame"
        ? handled()
        : traces.startActiveSpan("runner.message", { attributes: { "dispand.runner.id": conn.runnerId, "dispand.message.type": type } }, async (span) => {
            try {
              await handled();
            } catch (err) {
              recordError(span, errorKind(err));
              throw err;
            } finally {
              span.end();
            }
          }));
    } catch (err) {
      // Not acked: the runner resends it after reconnecting, a held workspace's once it is released (`hello`).
      if (heldRefusal(err)) {
        // A session that says something is one the hold didn't know of: it ends.
        if (msg.type === "event" && msg.event.type !== "session-ended") await this.endHeld(conn, [msg.sessionId]);
        return this.retire(conn, 1011, "workspace held");
      }
      logError("runner message failed", err, { runnerId: conn.runnerId });
      this.retire(conn, 1011, "server error");
    }
  }

  private async handle(conn: Connection, state: RunnerState, msg: RunnerToServer) {
    // One hello, so one catch-up, per connection: another would decide its sessions, and stop those it lacks, again.
    if (msg.type === "hello" && (conn.ready || conn.catchUp)) {
      emitLog("runners", "warn", "runner hello repeated on its connection, ended", { "dispand.runner.id": conn.runnerId });
      return this.retire(conn, 1002, "hello repeated");
    }
    if (msg.type === "hello") await this.hello(conn, msg);
    else if (msg.type === "subscription.enroll") await this.enroll(conn, msg);
    else if (msg.type === "grant.check") await (personalSwitch.on ? this.checkGrant(conn, msg) : this.refusePersonal(conn, msg));
    else if (msg.type === "plan.limits") await this.planLimits(conn, msg);
    else if (msg.type === "runner.disk") await this.disk(conn, msg);
    else if (msg.type === "runner.draining") await this.drainingNow(conn, msg);
    else if ("requestId" in msg) await this.reply(conn, msg);
    // A watched browser's frame, to whoever watches it here (`BrowserViews`): never stored.
    else if (msg.type === "browser.frame") return this.browserViews.frame(conn.runnerId, msg);
    else await this.event(conn, state, msg);
    await this.catchUp(conn, state);
  }

  /**
   * Personal execution is off: every grant check is denied, so no relayed model request goes out on
   * a subscription until the server issues grants.
   */
  private async refusePersonal(conn: Connection, msg: Extract<RunnerToServer, { type: "grant.check" }>) {
    counts.counter("dispand.runner.personal_refusals").add(1, { "dispand.message.type": msg.type });
    emitLog("runners", "info", "personal subscription ask refused", { "dispand.runner.id": conn.runnerId, "dispand.message.type": msg.type });
    if (conn.ws.readyState === WebSocket.OPEN) await this.write(conn.ws, { type: "grant.checked", askId: msg.askId });
  }

  /** The relay asks whether a grant of this runner still holds (`grants.ts`): a fresh ttl, or none (denied). */
  private async checkGrant(conn: Connection, msg: Extract<RunnerToServer, { type: "grant.check" }>) {
    const ttlMs = await checkGrant(this.db, conn.runnerId, msg.grantId);
    emitLog("runners", "info", "personal grant checked", { "dispand.runner.id": conn.runnerId, "dispand.result": ttlMs ? "ok" : "denied" });
    if (conn.ws.readyState === WebSocket.OPEN) await this.write(conn.ws, { type: "grant.checked", askId: msg.askId, ...(ttlMs ? { ttlMs } : {}) });
  }

  /**
   * A CLI's plan limits after a turn, stamped as they arrive; none (a key login) clears them. Codex's reports, and any
   * personal subscription's, are sparse: the stored windows one leaves out stay until their reset (`keptWindows`). The
   * machine's own Claude Code's are whole: each replaces the last.
   * A personal subscription's (`enrollmentId`) are kept for its subscriber only while that is the enrollment of this
   * runner's CLI, read in the write; any other is dropped, and the machine's own limits are never touched by it.
   */
  private async planLimits(conn: Connection, msg: Extract<RunnerToServer, { type: "plan.limits" }>) {
    const { harness, limits } = msg;
    if (msg.enrollmentId !== undefined) return this.personalLimits(conn, harness, msg.enrollmentId, limits);
    const own = eq(runners.id, conn.runnerId);
    if (!limits) {
      await this.db
        .update(runners)
        .set({ planLimits: sql`${runners.planLimits} - ${harness}::text` })
        .where(own);
      return;
    }
    await this.db.transaction(async (tx) => {
      const [stored] = await tx.select({ planLimits: runners.planLimits }).from(runners).where(own).for("no key update");
      if (!stored) return;
      const windows = harness === "codex" ? [...limits.windows, ...keptWindows(limits, stored.planLimits[harness]?.windows)] : limits.windows;
      const planLimits = { ...stored.planLimits, [harness]: { ...limits, windows, reportedAt: new Date().toISOString() } };
      await tx.update(runners).set({ planLimits }).where(own);
    });
  }

  /**
   * A runner stopping says what it still waits for (protocol 63): written on its row, where every process's placement reads it,
   * until its next hello. Traced and counted as every runner message is.
   */
  private async drainingNow(conn: Connection, msg: RunnerDrainingMessage) {
    // Logged as it starts and once nothing is left, not at each report: a runner sends one every 15 s.
    const started = conn.draining === undefined;
    const emptied = msg.sessions.length === 0 && conn.draining !== 0;
    if (started || emptied)
      emitLog("runners", "info", started ? "runner draining" : "runner drained", { "dispand.runner.id": conn.runnerId, "dispand.count": msg.sessions.length });
    conn.draining = msg.sessions.length;
    // A runner sends one at each change and every 15 s: one written a second bounds what it may make the database do. Its
    // first with nothing left after a list is always written; one skipped is followed by another within 15 s.
    const now = Date.now();
    const empty = msg.sessions.length === 0;
    const written = this.drainWrites.get(conn.runnerId);
    if (written && now - written.at < 1_000 && !(empty && !written.empty)) return;
    this.drainWrites.set(conn.runnerId, { at: now, empty });
    const until = new Date(now + msg.leftMs).toISOString();
    await this.db
      .update(runners)
      // The earlier deadline stays: a report sent before a person stopped waiting never puts back the time they cut.
      .set({
        drain: sql`jsonb_build_object('until', case when (${runners.drain}->>'until')::timestamptz < ${until}::timestamptz then ${runners.drain}->'until' else to_jsonb(${until}::text) end, 'sessions', ${JSON.stringify(msg.sessions)}::jsonb)`,
      })
      .where(eq(runners.id, conn.runnerId));
  }

  /** The runner's disk after its hello and each cleanup sweep: the latest replaces what came before, stamped as it arrives. */
  private async disk(conn: Connection, msg: Extract<RunnerToServer, { type: "runner.disk" }>) {
    const { type: _type, ...disk } = msg;
    await this.db
      .update(runners)
      .set({ disk: { ...disk, reportedAt: new Date().toISOString() } })
      .where(eq(runners.id, conn.runnerId));
  }

  private async personalLimits(conn: Connection, harness: SubscriptionStatus["harness"], reportedId: string, limits: PlanLimits | null) {
    const of = and(
      // One an import brought here is known to its runner by the id it had before.
      or(eq(subscriptionEnrollments.id, reportedId), eq(subscriptionEnrollments.enrolledAs, reportedId)),
      eq(subscriptionEnrollments.runnerId, conn.runnerId),
      eq(subscriptionEnrollments.harness, harness),
    );
    // The enrollment is locked for the write: one ended meanwhile matches nothing, and its row goes with it (`on delete cascade`).
    const kept =
      limits !== null &&
      (await this.db.transaction(async (tx) => {
        const [enrollment] = await tx
          .select({
            enrollmentId: subscriptionEnrollments.id,
            workspaceId: subscriptionEnrollments.workspaceId,
            userId: subscriptionEnrollments.userId,
          })
          .from(subscriptionEnrollments)
          .where(of)
          .for("no key update");
        if (!enrollment) return false;
        const [stored] = await tx.select().from(subscriptionLimits).where(eq(subscriptionLimits.enrollmentId, enrollment.enrollmentId));
        // A kept window says when it came: another runner of the account may have a later one (`planAccounts`). So does
        // one reported as it is stored: a runner sends again the windows its CLI's update left out (`withKeptWindows`).
        const before = (stored?.limits.windows ?? []).map((w) => ({ ...w, reportedAt: w.reportedAt ?? stored!.reportedAt.toISOString() }));
        const reported = limits.windows.map(
          (w) => before.find((b) => windowKey(b) === windowKey(w) && b.usedPercent === w.usedPercent && b.resetsAt === w.resetsAt) ?? w,
        );
        const row = { limits: { ...limits, windows: [...reported, ...keptWindows(limits, before)] }, reportedAt: new Date() };
        await tx
          .insert(subscriptionLimits)
          .values({ ...enrollment, ...row })
          .onConflictDoUpdate({ target: subscriptionLimits.enrollmentId, set: row });
        return true;
      }));
    const result = kept ? "ok" : "refused";
    counts.counter("dispand.runner.personal_limits", { description: "Personal plan limits reported by runners" }).add(1, { "dispand.result": result });
    if (result === "refused") emitLog("runners", "info", "personal plan limits dropped", { "dispand.runner.id": conn.runnerId });
  }

  /** The runner confirms an enrollment challenge (`subscriptions.ts`): one reply, the same error whatever bound nothing. */
  private async enroll(conn: Connection, msg: Extract<RunnerToServer, { type: "subscription.enroll" }>) {
    const { organizationId, workspaceId } = conn.scope;
    const enrollmentId = organizationId && workspaceId ? await confirmEnrollment(this.db, { id: conn.runnerId, organizationId, workspaceId }, msg) : null;
    const reply: ServerToRunner = enrollmentId
      ? { type: "subscription.enrolled", askId: msg.askId, enrollmentId }
      : { type: "subscription.enrolled", askId: msg.askId, error: "This enrollment code is unknown, used or expired. Start a new enrollment in Dispand." };
    if (conn.ws.readyState === WebSocket.OPEN) await this.write(conn.ws, reply);
    if (enrollmentId) await this.subscribedHandler(conn.runnerId);
  }

  /** Tells sessions of a held workspace to end, which nothing could list any more (`workspace/open-sessions.ts`). */
  private async endHeld(conn: Connection, sessionIds: string[]) {
    emitLog("runners", "warn", "sessions of a held workspace told to end", { "dispand.runner.id": conn.runnerId, "dispand.count": sessionIds.length });
    for (const sessionId of sessionIds) if (conn.ws.readyState === WebSocket.OPEN) await this.write(conn.ws, { type: "session.stop", sessionId });
  }

  /** Ends a held workspace's connection once that is released: the runner comes back at once, and is caught up as ever. */
  private async released(conn: Connection) {
    if (!(await inScope(conn.scope, () => this.isHeld(conn)))) this.retire(conn, 1013, "workspace released");
  }

  private async isHeld(conn: Connection): Promise<boolean> {
    const { workspaceId } = conn.scope;
    if (!workspaceId) return false;
    const [held] = await this.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), isNotNull(workspaces.heldAt)));
    return !!held;
  }

  private async hello(conn: Connection, msg: Extract<RunnerToServer, { type: "hello" }>) {
    // What it says of itself, which a held workspace takes too (migration `runner_drain`).
    await this.db
      .update(runners)
      // A new process of the runner, which runs no session yet: whatever it drained is over, and starts go to it again
      // (`CliHarness.start`). One that still runs some is the stopping process back on a new socket: it stays draining.
      .set({
        clis: sharedClis(msg.clis),
        tools: msg.tools,
        protocolVersion: conn.protocol,
        lastSeenAt: new Date(),
        ...(msg.sessions.length ? {} : { drain: null }),
      })
      .where(eq(runners.id, conn.runnerId));
    // Asked outright too: a hello that lists what was listed already writes nothing a hold refuses.
    const held =
      (await this.isHeld(conn)) ||
      (await this.db
        .transaction((tx) =>
          listSessions(
            tx,
            conn.runnerId,
            msg.sessions.map((s) => s.id),
          ),
        )
        .then(
          () => false,
          (err: unknown) => {
            if (!heldRefusal(err)) throw err;
            return true;
          },
        ));
    if (held) {
      // Held, nothing of what it says can be kept, nor anything run: what it still has is told to end, and it stays connected, not ready.
      conn.held = true;
      return this.endHeld(
        conn,
        msg.sessions.map((s) => s.id),
      );
    }
    await reportedSubscriptions(this.db, conn.runnerId, msg.clis.subscriptions ?? []);
    // What it says it took, unless past what was numbered for the session: no runner took that, and kept, it would
    // have its inputs up to it taken as on their way, never written. What the server recorded as received counts
    // instead. A session the server has no row for keeps it: nothing is sent to it.
    const ids = msg.sessions.map((held) => held.id);
    const known = new Map(
      ids.length
        ? (
            await this.db
              .select({ id: stepRuns.sessionId, numbered: stepRuns.inputsNumbered, received: stepRuns.inputsReceived })
              .from(stepRuns)
              .where(and(eq(stepRuns.runnerId, conn.runnerId), inArray(stepRuns.sessionId, ids)))
          ).map((row) => [row.id!, row])
        : [],
    );
    const sessions = msg.sessions.map((held) => {
      const row = known.get(held.id);
      return row && held.received > row.numbered ? { ...held, received: row.received } : held;
    });
    conn.catchUp = { lastSeq: msg.lastSeq, sessions };
    conn.inputs = new Map(sessions.map((held) => [held.id, held.received]));
  }

  /**
   * A reply resolves only a request of its kind sent to the runner that answers it. Unasked, a
   * `clis.replied` that carries subscriptions (the runner sends one when a subscription stops
   * serving, and when it serves again) updates only them, as its `hello` would: never the
   * inventory, and it resolves nothing.
   */
  private async reply(conn: Connection, msg: Reply) {
    const w = this.waiting.get(msg.requestId);
    if (w?.runnerId !== conn.runnerId || w.type !== msg.type) {
      if (!w && msg.type === "clis.replied" && msg.clis?.subscriptions && (await reportedSubscriptions(this.db, conn.runnerId, msg.clis.subscriptions)))
        await this.subscribedHandler(conn.runnerId);
      return;
    }
    // Serialize inventory writes with hello on this runner's drain loop, including across reconnects.
    if (msg.type === "clis.replied" && msg.clis) {
      await this.db
        .update(runners)
        .set({ clis: sharedClis(msg.clis) })
        .where(eq(runners.id, conn.runnerId));
      if (await reportedSubscriptions(this.db, conn.runnerId, msg.clis.subscriptions ?? [])) await this.subscribedHandler(conn.runnerId);
    }
    w.resolve(msg);
  }

  /**
   * Once the events sent before `hello` are handled: its list is settled, then it is ready, then the caught-up handler. Meanwhile a session's
   * inputs wait for the handler to decide that session (`decided`), unless the runner holds it. Never for a retired
   * connection, whose hello may lack what the runner started since: its next one settles the list.
   */
  private async catchUp(conn: Connection, state: RunnerState) {
    if (conn.retired) return;
    if (!conn.catchUp || state.lastSeq < conn.catchUp.lastSeq) return;
    const { sessions } = conn.catchUp;
    const listed = sessions.map((s) => s.id);
    await this.db.transaction((tx) => listSessions(tx, conn.runnerId, listed, true));
    conn.catchUp = undefined;
    // Ready first: what the handler resends goes out now.
    conn.ready = true;
    try {
      await this.caughtUpHandler(conn.runnerId, sessions, conn.id);
    } finally {
      this.caughtUp(conn);
    }
    // Back, its sessions settled: what paused for a sign-in it renewed while away goes on, every check run again. Read
    // at each catch-up, as a renewal its hello reported may have been on a connection lost before it caught up.
    await this.subscribedHandler(conn.runnerId);
  }

  private async event(conn: Connection, state: RunnerState, msg: Extract<RunnerToServer, { type: "event" }>) {
    if (msg.event.type === "received") {
      const key = `${msg.sessionId}:${msg.event.n}`;
      const at = conn.written.get(key);
      if (at !== undefined) {
        conn.written.delete(key);
        counts
          .histogram("dispand.runner.receipt.duration", { unit: "ms", description: "From a session's numbered input written to its runner's receipt" })
          .record(performance.now() - at);
      }
    }
    if (msg.seq > state.lastSeq) {
      // Ended on the runner: nothing of the session stays held for the connection, which may outlive many sessions.
      // Only once, when first handled: a replay may come after a replacement start of the same session.
      if (msg.event.type === "session-ended") {
        conn.decided.delete(msg.sessionId);
        if (conn.inputs.delete(msg.sessionId)) for (const key of conn.written.keys()) if (key.startsWith(`${msg.sessionId}:`)) conn.written.delete(key);
      }
      // The engine keeps what it needs (and drops replays itself): events aren't stored here.
      try {
        await this.handler(conn.runnerId, msg.sessionId, msg.event, msg.seq);
      } catch (err) {
        // Postgres refused the value itself (class 22, data exception): resending it would fail the
        // same way on every reconnect. Record the seq as handled and ack it; other errors (connection,
        // server) leave it unacked, so the runner resends it.
        if (!isDataError(err)) throw err;
        logError("runner event not storable, dropped", err, { runnerId: conn.runnerId });
      }
      await handled(this.db, { seq: msg.seq, runnerId: conn.runnerId });
      state.lastSeq = msg.seq;
    }
    if (conn.ws.readyState === WebSocket.OPEN) await this.write(conn.ws, { type: "ack", seq: msg.seq });
  }

  private write(ws: WebSocket, msg: ServerToRunner): Promise<void> {
    return new Promise((resolve, reject) => {
      // With no scope, whoever wrote: the end of the connection sets its own (`retire`).
      const late = setTimeout(
        detached(() => {
          const conn = this.connectionOf.get(ws);
          if (conn) this.retire(conn, 1011, "write timed out");
          reject(new Error("runner write timed out"));
        }),
        WRITE_DEADLINE_MS,
      );
      late.unref();
      ws.send(JSON.stringify(msg), (err) => {
        clearTimeout(late);
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

/** The CLI inventory every member reads: without the subscriptions' identity digests. */
function sharedClis(clis: Extract<RunnerToServer, { type: "hello" }>["clis"]) {
  const shared = { ...clis };
  delete shared.subscriptions;
  return shared;
}

/** A Postgres data exception (SQLSTATE class 22), possibly wrapped by Drizzle. */
function isDataError(err: unknown): boolean {
  const source = (err instanceof Error && err.cause instanceof Error ? err.cause : err) as { code?: unknown } | null;
  return typeof source?.code === "string" && source.code.startsWith("22");
}
