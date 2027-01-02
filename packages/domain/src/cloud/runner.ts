import { type Answer, ASK, cutToolArgs, ID, offersAsk, type QuestionPayload, SHORT, TEXT, toolArgs, TRUNCATED } from "@dispand/runner-protocol";
import type { CloudEvent } from "../messages/record-result.ts";
import { isRecordTool, recordResultOf, toolFilesOf } from "./record-result.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.ts";
import { cloudSessions, messages, questions, runs, stepRuns, type MessageFile } from "../db/schema.ts";
import type { FileStore } from "../data/file-store.ts";
import { attachmentBytes } from "../data/files.ts";
import { toolFileBytes } from "../platform/files-read.ts";
import { answerText } from "../engine/answers.ts";
import { liveCloudStep } from "../engine/discovery.ts";
import type { AgentAnswerer, CloudHarness, HarnessAdapter, InputRow, InterruptOutcome, StartParams } from "../engine/harness.ts";
import type { CloudWork, PlaceGate } from "../engine/places.ts";
import { loadCloudHarness } from "../harnesses/cloud.ts";
import { serveProblem } from "../runners/serves.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { heldRefusal, unlessHeld } from "../workspace/gate.ts";
import { emitLog, inJobTrace, meter, recordError, tracer } from "../telemetry/index.ts";
import { stored } from "../messages/index.ts";
import { SecretError, type SecretBox } from "../secrets.ts";
import {
  ASK_USER,
  askPayload,
  askSpec,
  READ_SKILL,
  readSkillSpec,
  REQUEST_APPROVAL,
  approvalMessage,
  requestApprovalSpec,
  askUserPayload,
  askUserSpec,
  outputValues,
  questionEvent,
  storableText,
  SUBMIT_OUTPUTS,
  submitOutputsSpec,
  TEXTS,
  TURN_LIMIT,
} from "./builtins.ts";
import { contextTooLong, createModelClient, failureOf, retryDelay } from "./clients.ts";
import {
  budgetContext,
  budgetFiles,
  type ChatFile,
  type ChatItem,
  type ClientHarness,
  type ModelClient,
  type ModelTurn,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from "./model-client.ts";
import { contextBudget, DEFAULT_BASE_URLS, outputCap } from "./models.ts";
import type { LimitNote } from "../agents/limits.ts";
import { recordCall, tokensOfSize } from "../spending/ledger.ts";
import { type Price, priceOf } from "../spending/prices.ts";
import { type Gate, type HeldCall, jobSpent, releaseReservation, releaseStepReservations } from "../spending/reservations.ts";
import { STOPPED } from "../engine/errors.ts";
import { readSkill, sessionSkills, skillsPrompt } from "../skills/cloud.ts";
import { toolNames } from "./tool-names.ts";
import { cutCallId, cutCallText } from "../tools/effect-settling.ts";

/** The agent's tools (MCP), by key. The MCP-backed one is `mcpToolCaller`. */
export interface ToolCaller {
  /**
   * The tools of a session, read at every call. `ask: false` marks one that runs without a
   * permission question (Dispand's own, authorized per call; an action its agent lets run
   * unasked); a function says it for a call with these arguments, one its caller will refuse included. `always: true` marks one whose question offers "always allow". `trace`: a call's row
   * in the conversation, from its arguments, when it shows more than the label.
   */
  specs(
    sessionId: string,
  ): Promise<
    { key: string; label: string; spec: ToolSpec; ask?: false | ((args: unknown) => boolean); always?: true; trace?: (args: unknown) => string | undefined }[]
  >;
  /**
   * `approved`: the owner allowed this very call when it asked (a plain confirmation its tool's server asks for is theirs).
   * `callId`: what its record is found by once the call is cut (`cutCallText`).
   * `unanswered`: the tool gave no answer (timed out, its reply lost, never sent), so whether it acted is unknown.
   * `limit`: the action's limits let it run, or refused it.
   */
  call(
    sessionId: string,
    key: string,
    args: unknown,
    signal: AbortSignal,
    how?: { approved?: boolean; callId?: string },
  ): Promise<{ text: string; isError: boolean; unanswered?: true; limit?: LimitNote }>;
  /** The owner answered "always allow" for this tool: the caller makes it `ask: false` from now on, where that is kept. */
  allowAlways?(sessionId: string, key: string): Promise<void>;
}

/** Until agents get tools: none. */
/** Several callers as one: their tools together; a call goes to the caller that offers its key. */
export function combineToolCallers(...callers: ToolCaller[]): ToolCaller {
  return {
    specs: async (sessionId) => (await Promise.all(callers.map((c) => c.specs(sessionId)))).flat(),
    async call(sessionId, key, args, signal, how) {
      for (const caller of callers) {
        if ((await caller.specs(sessionId)).some((s) => s.key === key)) return caller.call(sessionId, key, args, signal, how);
      }
      return { text: "This tool is not available.", isError: true };
    },
    async allowAlways(sessionId, key) {
      for (const caller of callers) {
        if ((await caller.specs(sessionId)).some((s) => s.key === key)) return caller.allowAlways?.(sessionId, key);
      }
    },
  };
}

const traces = tracer("cloud");
const counts = meter("cloud");

/**
 * One model call in a span: the harness's kind, how many history items `budgetContext` left out,
 * how the turn ended and how many tools it asked for; never the prompt or the answer.
 */
function modelCall(kind: string, sessionId: string, omitted: number, turn: () => Promise<ModelTurn>): Promise<ModelTurn> {
  if (omitted > 0)
    counts
      .counter("dispand.model.trimmed_calls", { description: "Model calls of a cloud session sent with earlier history left out" })
      .add(1, { "dispand.harness.kind": kind });
  const attributes = { "dispand.harness.kind": kind, "dispand.session.id": sessionId, "dispand.model.items_omitted": omitted };
  return traces.startActiveSpan("model.turn", { attributes }, async (span) => {
    const started = performance.now();
    let result = "error";
    try {
      const done = await turn();
      result = done.stop;
      span.setAttribute("dispand.model.tool_calls", done.toolCalls.length);
      // An endpoint of the owner's can send anything as a count: only numbers reach telemetry.
      if (done.usage && [done.usage.input, done.usage.output].every((n) => Number.isFinite(n) && n >= 0)) {
        span.setAttributes({ "dispand.model.tokens.input": done.usage.input, "dispand.model.tokens.output": done.usage.output });
        for (const direction of ["input", "output"] as const)
          counts
            .counter("dispand.model.tokens", { unit: "{token}", description: "Tokens the provider counted for a model call" })
            .add(done.usage[direction], { "dispand.harness.kind": kind, "dispand.token.direction": direction });
      }
      return done;
    } catch (err) {
      recordError(span, errorKind(err));
      throw err;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
      counts.counter("dispand.model.calls").add(1, { "dispand.harness.kind": kind, "dispand.result": result });
      counts
        .histogram("dispand.model.duration", { unit: "ms", description: "A model call of a cloud session" })
        .record(performance.now() - started, { "dispand.harness.kind": kind, "dispand.result": result });
    }
  });
}

export const noTools: ToolCaller = {
  specs: async () => [],
  call: async () => ({ text: "This tool is not available.", isError: true }),
};

type Row = typeof cloudSessions.$inferSelect;
/** The chat messages and answers given as words the session took, by id: queued, or in its transcript. */
const takenBy = (row: Pick<Row, "queued" | "items">): string[] =>
  [...row.queued, ...row.items].flatMap((x) => (typeof x !== "string" && "id" in x && x.id ? [x.id] : []));
type Patch = Partial<Omit<Row, "id" | "seq" | "lastEvent">>;
type Handler = (sessionId: string, event: CloudEvent, seq: number) => Promise<void>;
/**
 * A session's loop in this process: `retries` counts the model calls retried since the last that
 * succeeded (`retryDelay`). `contextCap` lowers the context budget once a provider refused a call
 * as too long (`contextTooLong`), for the rest of the loop; `shrunk`: the call under way was made
 * again for that already.
 */
type Execution = {
  controller: AbortController;
  text: string;
  turnId: string;
  retries: number;
  contextCap?: number;
  shrunk?: boolean;
  /** The worst case its model call under way reserved on each budget's row (`Engine.reserveCall`): settled when the call is recorded, else given back as it ends. */
  reservation?: string[] | null;
  /** The price its gate admitted that call at: what it costs, whatever the price is by the time it is recorded. */
  price?: Price;
  /** Admitted on its owner's Private model key: theirs, whatever the harness's access is by the time it is recorded. */
  ownKey?: { userId: string | null };
};

/** How long a model call waits for other calls' reservations before it asks again: a call settled on another replica wakes nothing here. */
const ROOM_RETRY_MS = 1_000;

/** How long a failed session waits before it tries again to write its end, when the database refused it. */
const END_RETRY_MS = 1_000;

/** A provider may finish after cancellation; its detached result cannot write into the next turn. */
async function cancellable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Model calls in one turn (from a user message to the model's answer), as a bound on runaway tool loops: at it, the person is asked whether it goes on. */
export const MAX_CALLS_PER_TURN = 50;

/** Why a model call failed, in a few words: never the provider's body or the key. */
export function providerError(err: unknown, h: { kind: ClientHarness["kind"]; baseUrl?: string; apiKey?: string }): string {
  if (err instanceof SecretError) return stored("cloud.fail.keyNotOpened");
  const failure = failureOf(err);
  if (failure) {
    const { status, type, outOfCredit } = failure;
    if (outOfCredit) return stored("cloud.fail.outOfCredit");
    // Refused with no key at all (one removed, `0396_private_keys_removed`): what to do, rather than a key it never had.
    if ((status === 401 || status === 403) && !h.apiKey && h.kind !== "openai-compatible") return stored("cloud.fail.noKey");
    if (status === 401 || status === 403) return stored("cloud.fail.keyRefused");
    if (status === 429) return stored("cloud.fail.rateLimited");
    if (contextTooLong(err)) return stored("cloud.fail.contextTooLong");
    if (status === undefined) return stored("cloud.fail.providerFailed");
    return type ? stored("cloud.fail.providerErrorType", { status, type }) : stored("cloud.fail.providerError", { status });
  }
  const base = h.baseUrl ?? (h.kind === "openai-compatible" ? "" : DEFAULT_BASE_URLS[h.kind]);
  try {
    return stored("cloud.fail.unreachable", { host: new URL(base).host });
  } catch {
    // An unparsable URL: no host to name.
    return stored("cloud.fail.unreachableProvider");
  }
}

/**
 * An answer stopped at its output limit or by the provider's filter may stop inside any of its tool calls (a provider can
 * stream them interleaved): each is kept as cut, answered so and never run on arguments it may not have finished.
 * `cutAgain`: the answer before was cut too, so the turn ends.
 */
function cutCalls(turn: ModelTurn, items: ChatItem[]): { toolCalls: ToolCall[]; cutAgain: boolean } {
  if (turn.stop !== "max_tokens" && turn.stop !== "refusal") return { toolCalls: turn.toolCalls, cutAgain: false };
  const before = items.findLast((i) => i.role !== "tool");
  return {
    toolCalls: turn.toolCalls.map((c) => ({ ...c, cut: true as const })),
    cutAgain: before?.role === "assistant" && before.toolCalls.some((c) => c.cut),
  };
}

/** The first tool call of the last assistant item that has no result yet. */
function nextCall(items: ChatItem[]): ToolCall | undefined {
  const i = items.findLastIndex((x) => x.role === "assistant");
  const last = items[i];
  if (last?.role !== "assistant") return undefined;
  const done = new Set(items.slice(i + 1).flatMap((x) => (x.role === "tool" ? [x.callId] : [])));
  return last.toolCalls.find((c) => !done.has(c.id));
}

/** What an answer cut midway had shown, as the transcript keeps it: a later turn's model reads what the person can. */
const partial = (text: string | undefined): ChatItem[] => (text ? [{ role: "assistant", text, toolCalls: [] }] : []);

const cut = (s: string, max: number) => storableText(s.slice(0, max));

/** A step's result, marked when cut, as the runner does (`sanitize.ts`): a later step never takes it for whole. */
const resultText = (s: string) => (s.length > TEXT ? cut(s, TEXT - TRUNCATED.length) + TRUNCATED : cut(s, TEXT));

/** Whether the session has `submit_outputs`: in a chat, which ends with it, or when the step expects outputs. */
const offersSubmit = (start: { interactive: boolean; expectedOutputs: unknown[] }) => start.interactive || start.expectedOutputs.length > 0;

/**
 * Cloud harness sessions, run in process: Dispand runs the tool loop itself and reports to the
 * engine with the same events a runner sends. Each session is a `cloud_sessions` row:
 * every state change is written with the seq of the event it causes before that event reaches the
 * engine, one at a time and in order, so a crash loses nothing and replays at most the last event
 * (`recover`), which the engine drops by seq. API keys are opened at each model call and go only
 * to the provider: no event, error or row holds one.
 */
export class CloudRunner implements HarnessAdapter<CloudHarness> {
  /**
   * What its starts are written on (`start`): this process's sessions, which `recover` reports in the next;
   * and what its calls reserve on, released together once the process is gone (`releaseReservationsOf`).
   */
  readonly connection: string;
  private handler: Handler = async () => {};
  private readonly locks = new Map<string, Promise<void>>();
  private readonly driving = new Map<string, Promise<void>>();
  private readonly executions = new Map<string, Execution>();
  /**
   * Model calls under way, each with its session, until each is recorded: one cut by a stop or an
   * interrupt is recorded after its loop has let go (`close` waits for them, `recover` leaves its session alone).
   */
  private readonly calls = new Map<Promise<unknown>, string>();
  private readonly again = new Set<string>();
  /**
   * Sessions whose loop let go before a model call (`reserve`: a limit holds it, or its Job waits): what is queued for one waits
   * with it, and only the engine goes on with it (`resumeQueued`), so a wake's lines all reach its next call.
   */
  private readonly held = new Set<string>();
  /** Set by `close`: no session's loop runs again in this process. */
  private closed = false;
  /** Set by `drain`: no loop goes on past the call it is making, nor starts. */
  private draining = false;
  private readonly client: (h: ClientHarness) => ModelClient;
  private readonly tools: ToolCaller;
  private readonly claimTurn: (sessionId: string) => Promise<boolean>;
  /** Asked before each model call with what it sends, priced at the gate: reserved, wait, or held, the engine then holding the session's step (`Engine.reserveCall`). */
  private readonly reserve: (sessionId: string, call: HeldCall) => Promise<Gate>;
  /** Asked before each tool call: whether the session's step waits (`Engine.waiting`), its next calls then not run. */
  private readonly waiting: (sessionId: string) => Promise<boolean>;
  /** Aborted, then replaced, as a model call of this process ends: the calls waiting for room ask again at once. */
  private settled = new AbortController();
  /** Asked at every entry and for each session recovery finds (`PlaceGate.drives`); without one, nothing is asked. */
  private readonly gate: PlaceGate | undefined;

  /** Where attachments are kept: a chat message's files are read from there at each model call. */
  private readonly files: FileStore | undefined;

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretBox,
    deps: {
      tools: ToolCaller;
      client?: (h: ClientHarness) => ModelClient;
      files?: FileStore;
      claimTurn?: (sessionId: string) => Promise<boolean>;
      reserve?: (sessionId: string, call: HeldCall) => Promise<Gate>;
      waiting?: (sessionId: string) => Promise<boolean>;
      gate?: PlaceGate;
      /** Its connection, named by the embedder (hosted: the process's lease); a new one by default. */
      connection?: string;
    },
  ) {
    this.connection = deps.connection ?? newId("cloud");
    this.gate = deps.gate;
    this.tools = deps.tools;
    this.files = deps.files;
    this.client = deps.client ?? ((h) => createModelClient(h));
    this.claimTurn = deps.claimTurn ?? (async () => true);
    this.reserve = deps.reserve ?? (async () => ({ kind: "go", ids: [], at: new Date() }));
    this.waiting = deps.waiting ?? (async () => false);
  }

  onEvent(h: Handler): void {
    this.handler = h;
  }

  /**
   * Whether the gate lets this process do `work` on the session, counting a refusal. Called only
   * when there is a gate (`this.gate && ...`): without one, no entry awaits anything more.
   */
  private async drives(work: CloudWork, sessionId: string): Promise<boolean> {
    if (await this.gate!.drives(work, sessionId)) return true;
    counts.counter("dispand.cloud.gate_refusals").add(1, { "dispand.gate.work": work });
    return false;
  }

  /** The engine granted a slot for input the cloud session already holds. */
  resumeQueued(sessionId: string): void {
    if (!this.gate) return this.kick(sessionId);
    // Refused, the session's driver goes on with what it holds.
    void this.drives("resumeQueued", sessionId)
      .then((driven) => driven && this.kick(sessionId))
      .catch((err: unknown) => logError("cloud session resume failed", err, { ref: sessionId }));
  }

  /**
   * Starts a session, or continues it (a resume: `start.prompt` joins it as a message). A start
   * for a session that exists and isn't a resume changes nothing: it is already under way.
   */
  async start(harness: CloudHarness, start: StartParams): Promise<string | false> {
    const id = start.sessionId;
    // Not written: the engine keeps the start owed (`HarnessAdapter.start`).
    if (this.gate && !(await this.drives("start", id))) return false;
    const idle = !start.prompt && start.interactive;
    await this.locked(id, async () => {
      const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, id));
      if (!row) {
        const [step] = await this.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.sessionId, id));
        if (!step) throw new Error("unknown session");
        const [previous] = start.resumeCliSessionId
          ? await this.db
              .select()
              .from(cloudSessions)
              .where(and(eq(cloudSessions.id, start.resumeCliSessionId), eq(cloudSessions.stepRunId, step.id)))
          : [];
        if (start.resumeCliSessionId && !previous) throw new Error("unknown cloud transcript");
        const history: ChatItem[] = previous ? [...previous.items] : start.initialContext ? [{ role: "user", text: start.initialContext }] : [];
        // A completion may leave later calls in the same model batch unanswered. They belong
        // to the former turn: settle all of them before consuming the new owner's message.
        for (let call = nextCall(history); call; call = nextCall(history)) {
          history.push({ role: "tool", callId: call.id, name: call.name, result: TEXTS.notAnswered, isError: true });
        }
        await this.db.insert(cloudSessions).values({
          id,
          stepRunId: step.id,
          harnessId: harness.id,
          model: harness.model ?? null,
          effort: harness.effort ?? null,
          start,
          // An empty prompt (a chat whose trigger has no instructions) is no turn: the owner's first
          // message is. Until it comes, the chat waits between turns (`send` wakes it).
          items: previous || idle ? history : [{ role: "user", text: start.prompt }],
          ...(previous ? { queued: [...previous.queued, start.prompt] } : {}),
          status: idle ? "idle" : "running",
        });
        await this.emit(id, {}, { type: "cli-session", cliSessionId: id });
        if (idle) await this.emit(id, {}, { type: "turn-end" });
        return;
      }
      if (!start.resumeCliSessionId) return;
      // Its question can't be answered by id any more: the engine sends the answer as words.
      const call = row.pending ? nextCall(row.items) : undefined;
      const items: ChatItem[] = call ? [...row.items, { role: "tool", callId: call.id, name: call.name, result: TEXTS.notAnswered, isError: true }] : row.items;
      // A resumed Job's system prompt carries its memory as it is now: the next model calls read it.
      await this.write(id, {
        start: { ...row.start, systemPrompt: start.systemPrompt },
        items,
        pending: null,
        queued: [...row.queued, start.prompt],
        status: "running",
      });
    });
    this.kick(id);
    return this.connection;
  }

  /** Ends the session without an event (its run was stopped): the loop stops before its next model or tool call. */
  async stop(sessionId: string): Promise<boolean> {
    if (this.gate && !(await this.drives("stop", sessionId))) return this.gate.carry.stop(sessionId);
    await this.locked(sessionId, async () => {
      const execution = this.executions.get(sessionId);
      execution?.controller.abort();
      const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId));
      // Ended already, its transcript is written.
      const items = row?.status === "running" ? { items: [...row.items, ...partial(execution?.text)] } : {};
      await this.write(sessionId, { status: "done", ...items });
    });
    // A reopened session must not race the former model/tool loop on the same transcript.
    await this.driving.get(sessionId);
    this.held.delete(sessionId);
    await this.locked(sessionId, () => this.emit(sessionId, {}, { type: "session-ended" }));
    return true;
  }

  /** Interrupts only this turn, retaining a usable transcript and the same session. */
  async interrupt(sessionId: string, turnId: string): Promise<InterruptOutcome> {
    if (this.gate && !(await this.drives("interrupt", sessionId))) return this.gate.carry.interrupt(sessionId, turnId);
    return this.locked(sessionId, async () => {
      const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId));
      if (!row || row.turnId !== turnId || !["running", "waiting"].includes(row.status)) return "stale";
      const execution = this.executions.get(sessionId);
      execution?.controller.abort();
      const items = [...row.items, ...partial(execution?.text)];
      for (let call = nextCall(items); call; call = nextCall(items)) {
        items.push({
          role: "tool",
          callId: call.id,
          name: call.name,
          result: row.inFlight?.callId === call.id ? "Interrupted. The tool's completion is unknown." : "Not run: the turn was interrupted.",
          isError: true,
        });
      }
      const settled: Patch = { items, turnId: null, pending: null, approvedCall: null, approvedKey: null, inFlight: null };
      // Like native sessions, queued input starts a new turn; stopping this one never drops it.
      if (row.queued.length > 0) {
        await this.emit(sessionId, { ...settled, status: "running" }, { type: "turn-end", turnId });
        this.kick(sessionId);
      } else {
        await this.emit(sessionId, { ...settled, status: "idle" }, { type: "turn-end", turnId });
      }
      return "requested";
    });
  }

  async send(sessionId: string, text: string, files: MessageFile[] = [], input?: InputRow): Promise<boolean> {
    // Not sent: the engine keeps the message owed.
    if (this.gate && !(await this.drives("send", sessionId))) return false;
    return this.queue(sessionId, text, files, input?.id);
  }

  /**
   * A message queued while turn `turnId` runs joins it at its next model call: the turn goes on
   * until none is left (`modelCall`). Otherwise it starts the next turn.
   */
  async steer(sessionId: string, turnId: string, requestId: string, text: string, files: MessageFile[] = []): Promise<boolean> {
    if (this.gate && !(await this.drives("steer", sessionId))) return this.gate.carry.steer(sessionId, turnId, requestId, text, files);
    return this.queue(sessionId, text, files, requestId, { turnId, requestId });
  }

  /** `id`: the row the text is of, kept with it: one the session took, its delivery never recorded (a restart), isn't taken again. */
  private async queue(sessionId: string, text: string, files: MessageFile[], id?: string, steer?: { turnId: string; requestId: string }): Promise<boolean> {
    const known = await this.locked(sessionId, async () => {
      const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId));
      if (!row) return false;
      if (row.status === "done") return true;
      const taken = id !== undefined && takenBy(row).includes(id);
      if (taken && !steer) return true;
      const kept = { text, ...(files.length ? { files } : {}), ...(id === undefined ? {} : { id }) };
      const patch: Patch = taken ? {} : { queued: [...row.queued, kept], ...(row.status === "idle" ? { status: "running" as const } : {}) };
      if (!steer) await this.write(sessionId, patch);
      else {
        const joins = row.turnId === steer.turnId && (row.status === "running" || row.status === "waiting");
        await this.emit(sessionId, patch, { type: "steer-result", ...steer, outcome: joins ? "steered" : "queued" });
      }
      return true;
    });
    if (known && !this.held.has(sessionId)) this.kick(sessionId);
    return known;
  }

  async answer(sessionId: string, questionId: string, answer: Answer, by?: AgentAnswerer): Promise<boolean> {
    // Not sent: the engine keeps the answer owed.
    if (this.gate && !(await this.drives("answer", sessionId))) return false;
    const known = await this.locked(sessionId, async () => {
      const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, sessionId));
      if (!row) return false;
      // An answer to a question the session no longer waits on finds nothing to resolve.
      if (row.status !== "waiting" || row.pending?.questionId !== questionId) return true;
      // Absent, not empty: an OpenAI-compatible endpoint may send a tool call with an empty id.
      if (row.pending.callId === undefined) return (await this.resolveTurnLimit(row, answer), true);
      const call = nextCall(row.items);
      if (!call) return true;
      await this.resolve(row, call, row.pending.payload, answer, by);
      return true;
    });
    if (known) this.kick(sessionId);
    return known;
  }

  /**
   * On boot, before runners connect: the last event of each open step's session goes to the
   * engine again (dropped if it was handled), a tool call cut by the restart is answered without
   * running it again, and sessions that were working go on. Returns the sessions still open.
   * A session this process drives already (its loop, a state change, or a model call not yet recorded
   * under way) is live as it is, replayed and cut nothing, its reservations kept; one the gate refuses
   * is another process's and is left alone. `among`: only the sessions of the runs it matches.
   */
  async recover(going: (runId: string) => Promise<boolean> = async () => true, among?: SQL): Promise<string[]> {
    const rows = await this.db
      .select({ s: cloudSessions, runId: stepRuns.runId })
      .from(cloudSessions)
      .innerJoin(stepRuns, eq(stepRuns.id, cloudSessions.stepRunId))
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(and(among, liveCloudStep));
    const live: string[] = [];
    for (const { s, runId } of rows) {
      if (this.driving.has(s.id) || this.locks.has(s.id) || this.calling(s.id)) {
        live.push(s.id);
        continue;
      }
      if (this.gate && !(await this.drives("recover", s.id))) continue;
      // A turn of a root paused at a checkpoint isn't run again: not live, the engine holds it to resume.
      const paused = s.status === "running" && !(await going(runId));
      // Held meanwhile, it waits as it is.
      const recovered = this.locked(s.id, async () => {
        // An entry woke its loop here while the gate was asked: live as it is, like one driven here
        // already (its loop answers the cut call itself, and a call in flight now is that loop's own).
        if (this.driving.has(s.id) || this.calling(s.id)) return true;
        // No call of a session taken over is under way anywhere: what it reserved is given back before it goes on.
        await releaseStepReservations(this.db, s.stepRunId, s.id);
        // Read again under the lock: a loop that ran meanwhile may have settled the cut call.
        const [now] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, s.id));
        if (!now) return false;
        // Not what a former session of the step took: its chat's session now may be owed it (`retell`). Read under the lock: a reopened chat may have replaced the session while this waited.
        const [step] = await this.db.select({ sessionId: stepRuns.sessionId }).from(stepRuns).where(eq(stepRuns.id, now.stepRunId));
        if (step?.sessionId === s.id) await this.receive(takenBy(now));
        if (now.lastEvent) await this.deliver(s.id, now.lastEvent, now.seq);
        if (now.status === "done") return false;
        // A call cut by the restart is recorded as such either way: it never runs again by itself.
        if (now.inFlight) await this.answerCut(s.id, now.items, now.inFlight);
        if (paused) return false;
        live.push(s.id);
        return false;
      });
      const woken = await unlessHeld(() => recovered);
      if (woken) live.push(s.id);
      else if (s.status === "running" && !paused) this.kick(s.id);
    }
    return live;
  }

  /** Marks delivered what a session took before a restart kept that from being recorded: nothing sends it again, nor takes a slot to. */
  private async receive(ids: string[]) {
    if (!ids.length) return;
    const at = new Date();
    await this.db
      .update(messages)
      .set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at})` })
      .where(and(inArray(messages.id, ids), isNull(messages.deliveredAt)));
    await this.db
      .update(questions)
      .set({ deliveredAt: at })
      .where(and(inArray(questions.id, ids), isNull(questions.deliveredAt)));
  }

  /**
   * The call an execution recorded in flight before it ran, answered as cut: that execution is gone
   * (a restart, another process that drove the session), so the call may have run, and never runs
   * again by itself. Call it locked.
   */
  private async answerCut(id: string, items: ChatItem[], inFlight: { callId: string; key: string; ref: string }) {
    const call = nextCall(items);
    // What its record says, if it was a call that may change something: carried out, refused, or unknown (with its id to settle).
    const result = call?.id === inFlight.callId ? ((await cutCallText(this.db, cutCallId(id, inFlight.ref))) ?? TEXTS.restarted) : TEXTS.restarted;
    const answered: ChatItem[] = call?.id === inFlight.callId ? [...items, { role: "tool", callId: call.id, name: call.name, result, isError: true }] : items;
    await this.emit(id, { items: answered, inFlight: null, approvedCall: null }, { type: "tool", name: await this.labelOf(id, inFlight.key), status: "done" });
  }

  /** The call answered as not run, its step waiting (`drive`): the model reads why once the wait is over. */
  private async answerWaiting(id: string, call: ToolCall, execution: Execution) {
    await this.active(id, execution, async () => {
      const [now] = await this.db.select({ status: cloudSessions.status, items: cloudSessions.items }).from(cloudSessions).where(eq(cloudSessions.id, id));
      if (now?.status !== "running" || nextCall(now.items)?.id !== call.id) return;
      const items: ChatItem[] = [...now.items, { role: "tool", callId: call.id, name: call.name, result: TEXTS.waiting, isError: true }];
      await this.emit(id, { items }, { type: "tool", name: call.name, status: "done" });
    });
  }

  /** Whether a model call of the session is under way here, not yet recorded. */
  private calling(id: string): boolean {
    return [...this.calls.values()].includes(id);
  }

  /** Runs `work` alone among the session's state changes. */
  private async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const mine = previous.then(() => new Promise<void>((r) => (release = r)));
    this.locks.set(id, mine);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.locks.get(id) === mine) this.locks.delete(id);
    }
  }

  /** Writes a state change without an event. */
  private async write(id: string, patch: Patch) {
    await this.db.update(cloudSessions).set(patch).where(eq(cloudSessions.id, id));
    if (patch.status === "done") this.held.delete(id);
  }

  /** Writes a state change with its event and seq in one statement, then hands the event to the engine. Call it locked. */
  private async emit(id: string, patch: Patch, event: CloudEvent) {
    const [row] = await this.db
      .update(cloudSessions)
      .set({ ...patch, seq: sqlIncrement(), lastEvent: event })
      .where(eq(cloudSessions.id, id))
      .returning({ seq: cloudSessions.seq });
    if (patch.status === "done") this.held.delete(id);
    if (row) await this.deliver(id, event, row.seq);
  }

  private async deliver(id: string, event: CloudEvent, seq: number) {
    try {
      await this.handler(id, event, seq);
    } catch (err) {
      // Refused by a hold, it is replayed once released (`recover`): the loop goes no further meanwhile.
      if (heldRefusal(err)) throw err;
      logError("cloud event handling failed", err, { ref: id });
    }
  }

  /**
   * On shutdown (the engine's `stop`): cuts every turn under way, as an interrupt by the process
   * would, and waits for their loops to end, so none writes after. Their rows stay as they are:
   * `recover` goes on with them on the next start.
   */
  /**
   * Server shutdown (`Engine.drain`): each session's loop lets go before its next model or tool call, its session left running
   * for `recover` after the restart; a model call under way is cut (only its tokens, already recorded), a tool call finishes.
   * Settles once every loop has let go.
   */
  async drain(): Promise<void> {
    this.draining = true;
    const inModelCall = new Set(this.calls.values());
    for (const [id, execution] of this.executions) if (inModelCall.has(id)) execution.controller.abort();
    while (this.driving.size) await Promise.allSettled([...this.driving.values()]);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const execution of this.executions.values()) execution.controller.abort();
    // The abort only stops a loop waiting: a state change it had under way (its event, which the
    // engine is handling) holds the session's lock until it is written.
    while (this.driving.size || this.locks.size || this.calls.size)
      await Promise.allSettled([...this.driving.values(), ...this.locks.values(), ...this.calls.keys()]);
  }

  /** Makes sure the session's loop runs (once). */
  private kick(id: string) {
    if (this.closed || this.draining) return;
    this.held.delete(id);
    if (this.driving.has(id)) {
      this.again.add(id);
      return;
    }
    const execution: Execution = { controller: new AbortController(), text: "", turnId: "", retries: 0 };
    this.executions.set(id, execution);
    const driving = this.drive(id, execution)
      .catch(async (err: unknown) => {
        // Its workspace held, the loop lets go where its last write left it: `recover` goes on from there once it is released.
        if (execution.controller.signal.aborted) return;
        if (heldRefusal(err)) return emitLog("cloud", "warn", "cloud turn cut, its workspace held", { "dispand.session.id": id });
        logError("cloud session failed", err, { ref: id });
        // Tried until the database takes it: nothing else would end the session, and its Job would stay running.
        while (!execution.controller.signal.aborted) {
          try {
            // Another process may have taken the session over during the outage: its end is that one's to write.
            if (this.gate && !(await this.drives("recover", id))) {
              // A message queued meanwhile wakes nothing here: the session is that process's to drive now.
              this.again.delete(id);
              return;
            }
            await this.active(id, execution, async () => {
              const [row] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, id));
              if (!row) return;
              await this.emit(
                id,
                { items: [...row.items, ...partial(execution.text)], status: "done" },
                { type: "error", message: stored("cloud.fail.internal") },
              );
            });
            return;
          } catch (e) {
            logError("cloud session failed", e, { ref: id });
          }
          await sleep(END_RETRY_MS, undefined, { signal: execution.controller.signal }).catch(() => {});
        }
      })
      .finally(() => {
        if (this.executions.get(id) === execution) this.executions.delete(id);
        this.driving.delete(id);
        if (this.again.delete(id)) this.kick(id);
      });
    this.driving.set(id, driving);
  }

  private async active<T>(id: string, execution: Execution, work: () => Promise<T>): Promise<T | undefined> {
    return this.locked<T | undefined>(id, () =>
      this.executions.get(id) === execution && !execution.controller.signal.aborted ? work() : Promise.resolve(undefined),
    );
  }

  private async drive(id: string, execution: Execution) {
    for (;;) {
      // Each turn in its Job's trace, whatever woke the session (a start, an answer, a restart).
      // A queued restart may wake while interruption is writing: claim only its committed transcript.
      const found = await this.active(id, execution, async () => {
        const [found] = await this.db
          .select({ row: cloudSessions, traceId: runs.traceId, spanId: runs.spanId, workspaceId: runs.workspaceId })
          .from(cloudSessions)
          .leftJoin(stepRuns, eq(stepRuns.id, cloudSessions.stepRunId))
          .leftJoin(runs, eq(runs.id, stepRuns.runId))
          .where(eq(cloudSessions.id, id));
        const row = found?.row;
        if (row?.status !== "running") return;
        if (!row.turnId || execution.turnId !== row.turnId) {
          if (!(await this.claimTurn(id))) return;
          execution.turnId = row.turnId ?? newId("turn");
          await this.emit(id, { turnId: execution.turnId }, { type: "turn-start", turnId: execution.turnId, interruptible: true });
        }
        return found;
      });
      if (!found || this.draining) return;
      const row = found.row;
      const call = nextCall(row.items);
      const done = await cancellable(execution.controller.signal, () =>
        inJobTrace(found, async (): Promise<"held" | undefined> => {
          if (!call) return this.trackedModelCall(row, found.workspaceId, execution);
          // A call after jobs_wait in the same response: the Job waits, holding no place, so it isn't run; the next model call lets go.
          if (await this.waiting(id)) await this.answerWaiting(id, call, execution);
          else await this.handleCall(row, call, execution);
        }),
      );
      // Held at a limit before its model call: the loop lets go; the turn goes on where it stopped once released.
      if (done === "held") {
        // Not once stopped meanwhile (`stop` aborts it): a session that ended is no longer held.
        if (this.executions.get(id) === execution && !execution.controller.signal.aborted) this.held.add(id);
        return;
      }
    }
  }

  /**
   * The transcript with its attached files' bytes, read for this model call only: the stored items keep their ids, which no model
   * reads. A file a tool read (`files_read`) is sent only while its Job may still read it, checked again for each call.
   */
  private async withFileBytes(sessionId: string, workspaceId: string, kept: ChatItem[], kind: ClientHarness["kind"]): Promise<ChatItem[]> {
    const items = kept.map((x): ChatItem => (x.role === "user" && x.id ? { ...x, id: undefined } : x));
    const idsOf = (role: "user" | "tool") => items.flatMap((x) => (x.role === role ? (x.files ?? []).map((f) => f.id) : []));
    const userIds = idsOf("user");
    // Newest first: the files read last are the ones a call carries when they can't all go.
    const toolIds = idsOf("tool").reverse();
    if (userIds.length === 0 && toolIds.length === 0) return items;
    const none = new Map<string, Uint8Array>();
    const userBytes = this.files ? await attachmentBytes(this.db, this.files, workspaceId, userIds) : none;
    const tool = this.files ? await toolFileBytes(this.db, this.files, sessionId, toolIds) : { bytes: none, omitted: new Set<string>() };
    const withBytes = (files: ChatFile[], bytes: Map<string, Uint8Array>, omitted = new Set<string>()): ChatFile[] =>
      files.map((f) =>
        omitted.has(f.id) ? { id: f.id, name: f.name, omitted: true } : { id: f.id, name: f.name, ...(bytes.has(f.id) ? { bytes: bytes.get(f.id) } : {}) },
      );
    // OpenAI-compatible servers get no PDF (`openai-chat.ts`).
    return budgetFiles(
      items.map((x) =>
        x.role === "user" && x.files?.length
          ? { ...x, files: withBytes(x.files, userBytes) }
          : x.role === "tool" && x.files?.length
            ? { ...x, files: withBytes(x.files, tool.bytes, tool.omitted) }
            : x,
      ),
      { pdf: kind !== "openai-compatible" },
    );
  }

  private async specs(sessionId: string) {
    const specs = await this.tools.specs(sessionId);
    const names = toolNames(specs.map(({ key, label }) => ({ key, label })));
    return { specs, names };
  }

  private async labelOf(sessionId: string, key: string) {
    const { specs } = await this.specs(sessionId);
    return cut(specs.find((s) => s.key === key)?.label ?? key, ID);
  }

  /** `modelCall`, kept in `calls` until it is recorded and its reservation given back: a stop's `close` waits for it. */
  private async trackedModelCall(row: Row, workspaceId: string | null, execution: Execution) {
    const call = (async () => {
      try {
        return await this.modelCall(row, workspaceId, execution);
      } finally {
        await this.release(row.id, execution);
      }
    })();
    this.calls.set(call, row.id);
    try {
      return await call;
    } finally {
      this.calls.delete(call);
    }
  }

  /**
   * Gives back what the call reserved. Settled with its record, or the call never went (refused, cut, failed before it was sent):
   * nothing is held for it any more, and the calls waiting for room ask again. A call that only waited frees nothing, and wakes none.
   */
  private async release(id: string, execution: Execution) {
    const reservation = execution.reservation;
    execution.reservation = null;
    if (!reservation?.length) return;
    await releaseReservation(this.db, reservation).catch((err: unknown) => logError("spending.release failed", err, { ref: id }));
    this.settled.abort();
    this.settled = new AbortController();
  }

  /**
   * A call its gate didn't let go: waiting for room, as at a retry, then made again from the session's loop (the harness,
   * its key and its price read again, so a harness changed meanwhile is used); never to go (`decide`), told as a failed call is.
   */
  private async notGoing(id: string, execution: Execution, items: ChatItem[], gate: Exclude<Gate, { kind: "go" }>, done: () => Promise<void>) {
    if (gate.kind === "wait")
      await sleep(ROOM_RETRY_MS, undefined, { signal: AbortSignal.any([execution.controller.signal, this.settled.signal]) }).catch(() => {});
    await done();
    if (gate.kind === "refused") await this.active(id, execution, () => this.emit(id, { items, status: "done" }, { type: "error", message: gate.message }));
  }

  private async waitToRetry(id: string, execution: Execution, kind: ClientHarness["kind"], wait: number) {
    execution.retries++;
    counts
      .counter("dispand.model.retries", { description: "Model calls of a cloud session set to be made again after a transient error" })
      .add(1, { "dispand.harness.kind": kind });
    // Other agents' calls take the room meanwhile: the call made again reserves its own.
    await this.release(id, execution);
    await sleep(wait, undefined, { signal: execution.controller.signal });
  }

  /** Why the session's key may not serve its run now, read again before each call to its provider: a Private one serves only its owner's own work (`runners/serves.ts`). */
  private async unserved(row: Row): Promise<string | null> {
    const [of] = await this.db.select({ runId: stepRuns.runId }).from(stepRuns).where(eq(stepRuns.id, row.stepRunId));
    return of ? serveProblem(this.db, of.runId, { id: row.harnessId }) : null;
  }

  private async modelCall(row: Row, workspaceId: string | null, execution: Execution): Promise<"held" | undefined> {
    const id = row.id;
    const start = row.start;
    // Messages that came during the turn join it now: no tool call is waiting for its result.
    let items = row.items;
    await this.active(id, execution, async () => {
      execution.text = "";
      const [now] = await this.db.select({ queued: cloudSessions.queued }).from(cloudSessions).where(eq(cloudSessions.id, id));
      if (now && now.queued.length > 0) {
        items = [...items, ...now.queued.map((q): ChatItem => ({ role: "user", ...(typeof q === "string" ? { text: q } : q) }))];
        await this.write(id, { items, queued: [] });
      }
    });
    const sinceUser = items.length - 1 - items.findLastIndex((x) => x.role === "user");
    const calls = items.slice(-sinceUser || items.length).filter((x) => x.role === "assistant").length;
    if (sinceUser > 0 && calls >= MAX_CALLS_PER_TURN) return this.askToGoOn(row, execution, calls);

    const unserved = await this.unserved(row);
    if (unserved) {
      await this.active(id, execution, () => this.emit(id, { status: "done" }, { type: "error", message: unserved }));
      return;
    }
    // `keyTag`: which key it was loaded with, for its gate (`decide`).
    let harness: ClientHarness & { systemPrompt: string; keyTag: string };
    try {
      const h = await loadCloudHarness(this.db, this.secrets, workspaceId ?? "", row.harnessId);
      harness = { ...h, ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort } : {}) };
    } catch (err) {
      const message = err instanceof SecretError ? providerError(err, { kind: "openai-compatible" }) : stored("cloud.fail.harnessGone");
      await this.active(id, execution, () => this.emit(id, { status: "done" }, { type: "error", message }));
      return;
    }
    const text = textStream(async (delta) => {
      await this.active(id, execution, async () => {
        // Each model call's answer is a message of its own: a message queued meanwhile comes between two of them.
        const newMessage = !execution.text;
        execution.text += delta;
        await this.emit(id, {}, { type: "text", delta, ...(newMessage ? { newMessage: true as const } : {}) });
      });
    });
    let turn: ModelTurn;
    let sentTokens = 0;
    // What the provider counted so far, and when the call started: it is recorded however it ends.
    let reported: Usage | undefined;
    // The bytes the call streamed back (text, thinking, tool arguments): a cut call's output is sized from them.
    let generated = 0;
    let called = false;
    let at = new Date();
    try {
      const { specs, names } = await this.specs(row.id);
      // The agent's skills as they are now, read at every turn like its tools.
      const skills = await sessionSkills(this.db, id);
      // A release-notes Job asks no person in its own words: what it drafts is asked by Dispand.
      const asksPeople = start.asksNobody !== true;
      const tools = [
        ...(asksPeople ? [askUserSpec] : []),
        // A chat ends with it; elsewhere it is offered only with values to hand back, and a step
        // without them answers with its last message.
        ...(offersSubmit(start) ? [submitOutputsSpec(start.expectedOutputs)] : []),
        ...(asksPeople ? [requestApprovalSpec] : []),
        ...(offersAsk(start) ? [askSpec(start)] : []),
        ...(skills.length > 0 ? [readSkillSpec] : []),
        ...specs.map((s) => ({ ...s.spec, name: names.toName(s.key) })),
      ];
      const system = [harness.systemPrompt, start.systemPrompt, skillsPrompt(skills)].filter(Boolean).join("\n\n");
      const fit = budgetContext(await this.withFileBytes(id, workspaceId ?? "", items, harness.kind), {
        budget: Math.min(contextBudget(harness), execution.contextCap ?? Infinity),
        system,
        tools,
        pdf: harness.kind !== "openai-compatible",
      });
      const price = await priceOf(this.db, { id: row.harnessId, kind: harness.kind }, harness.model);
      // An endpoint that doesn't charge is sent no cap but the harness's own.
      if (price.free) harness = { ...harness, free: true };
      const cap = outputCap(harness);
      const gate = await this.reserve(id, { tokens: fit.tokens, cap, model: harness.model, keyTag: harness.keyTag });
      if (gate.kind !== "go") {
        await this.notGoing(id, execution, items, gate, () => text.done());
        return gate.kind === "held" || gate.kind === "paused" ? "held" : undefined;
      }
      execution.reservation = gate.ids;
      // A model whose endpoint stopped or started charging since its cap was chosen: made again, with the cap that goes with its price.
      if (gate.price && !!gate.price.free !== !!price.free) {
        await releaseReservation(this.db, gate.ids);
        execution.reservation = null;
        await text.done();
        return undefined;
      }
      // Priced, timed and paid as at its gate: it costs what that price makes it, in the periods it was admitted in, to whom it decided.
      Object.assign(execution, { price: gate.price, ownKey: gate.ownKey });
      // Stopped while it reserved: nothing is sent, so nothing is counted; its reservation is given back as it ends.
      execution.controller.signal.throwIfAborted();
      sentTokens = fit.tokens;
      at = gate.at;
      turn = await modelCall(harness.kind, id, fit.omitted, () =>
        cancellable(execution.controller.signal, () =>
          this.client(harness).turn({
            system,
            items: fit.items,
            tools,
            signal: execution.controller.signal,
            onText: text.push,
            onUsage: (usage) => (reported = usage),
            onGenerated: (bytes) => (generated += bytes),
            onToolCall: () => (called = true),
          }),
        ),
      );
    } catch (err) {
      // An answer its workspace's hold cut isn't the provider's failure: the call is made again once released.
      if (heldRefusal(err)) throw err;
      try {
        await text.done();
      } finally {
        // Billed for what the provider counted before it failed or was cut, or for what it streamed back
        // when that is more (its counts may stop at the start), as the runner sizes a cut call
        // (`forwardedCall`). A call that streamed anything, or that a stop cut once sent, is recorded
        // (so stopping a turn over and over never spends unseen); a call refused before it, never.
        const cut = cutCallUsage(reported, Math.max(generated, text.bytes()), sentTokens, execution.controller.signal.aborted);
        if (cut) await this.record(row, execution, harness, at, cut);
      }
      // Made again once the session's loop comes back here (a message queued meanwhile joins it,
      // as at any model call), unless its answer had begun to stream, as text (shown already) or a tool call.
      const wait = execution.text || called ? undefined : retryDelay(err, execution.retries);
      if (wait !== undefined) {
        await this.waitToRetry(id, execution, harness.kind, wait);
        return;
      }
      // Too long for the model: made again at once, once, with half of what was sent (the limit
      // known for the model, or the default for one unknown, was too high).
      if (!execution.text && !execution.shrunk && sentTokens > 0 && contextTooLong(err)) {
        execution.shrunk = true;
        execution.contextCap = Math.floor(sentTokens / 2);
        counts
          .counter("dispand.model.context_retries", {
            description: "Model calls of a cloud session made again with less history after the provider found them too long",
          })
          .add(1, { "dispand.harness.kind": harness.kind });
        return;
      }
      await this.active(id, execution, () =>
        this.emit(id, { items: [...items, ...partial(execution.text)], status: "done" }, { type: "error", message: providerError(err, harness) }),
      );
      return;
    }
    try {
      await text.done();
    } finally {
      // The call was made, so it is counted even when its text couldn't be written.
      await this.countUsage(row.stepRunId, turn.usage);
      // A server that reports no usage: counted from what was sent and what came back, its streamed reasoning included.
      const answered = Math.max(generated, Buffer.byteLength(turn.text + (turn.toolCalls.length > 0 ? JSON.stringify(turn.toolCalls) : "")));
      await this.record(row, execution, harness, at, { usage: turn.usage ?? { input: sentTokens, output: tokensOfSize(answered) }, estimated: !turn.usage });
    }
    execution.retries = 0;
    execution.shrunk = false;

    await this.active(id, execution, async () => {
      const [now] = await this.db.select().from(cloudSessions).where(eq(cloudSessions.id, id));
      if (!now) return;
      const { toolCalls, cutAgain } = cutCalls(turn, items);
      const after: ChatItem[] = [...items, { role: "assistant", text: turn.text, toolCalls, raw: turn.raw }];
      execution.text = "";
      if (toolCalls.length > 0 && !cutAgain) return this.write(id, { items: after });
      if (turn.stop === "refusal") return this.emit(id, { items: after, status: "done" }, { type: "error", message: stored("cloud.fail.refused") });
      if (turn.stop === "max_tokens") return this.emit(id, { items: after, status: "done" }, { type: "error", message: stored("cloud.fail.tokenLimit") });
      // More messages came meanwhile: their turn runs next, so the session isn't waiting yet.
      if (now.queued.length > 0) return this.write(id, { items: after });
      const fields = start.expectedOutputs;
      if (!start.interactive && fields.length === 0) return this.emit(id, { items: after, status: "done" }, { type: "result", text: resultText(turn.text) });
      if (start.interactive) return this.emit(id, { items: after, status: "idle", turnId: null }, { type: "turn-end", turnId: execution.turnId });
      if (now.reminded) return this.emit(id, { items: after, status: "done" }, { type: "error", message: stored("engine.fail.noOutputs") });
      return this.write(id, { items: [...after, { role: "user", text: TEXTS.reminder(fields) }], reminded: true });
    });
  }

  /**
   * Adds a model call's tokens to its step, outside the session's lock: the call was made, whatever
   * the session does next. Only counts that can be (an endpoint of the owner's can send anything).
   */
  private async countUsage(stepRunId: string, usage: ModelTurn["usage"]) {
    if (!usage) return;
    const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
    if (![input, output, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
    const add = (column: AnyPgColumn, n: number) => sql`coalesce(${column}, 0) + ${n}`;
    await this.db
      .update(stepRuns)
      .set({
        inputTokens: add(stepRuns.inputTokens, input),
        outputTokens: add(stepRuns.outputTokens, output),
        cacheReadTokens: add(stepRuns.cacheReadTokens, cacheRead),
        cacheWriteTokens: add(stepRuns.cacheWriteTokens, cacheWrite),
      })
      .where(eq(stepRuns.id, stepRunId));
  }

  /**
   * Records a model call in the spending ledger (`spending/ledger.ts`), whatever the session does
   * next, settling its reservation with it. A ledger that can't be written is logged, and never
   * ends the session.
   */
  private async record(row: Row, execution: Execution, harness: ClientHarness, at: Date, { usage, estimated = false }: { usage: Usage; estimated?: boolean }) {
    await recordCall(this.db, {
      stepRunId: row.stepRunId,
      at,
      harness: { id: row.harnessId, kind: harness.kind },
      model: harness.model,
      usage,
      estimated,
      reservation: execution.reservation ?? null,
      ...(execution.price ? { price: execution.price } : {}),
      ...(execution.ownKey ? { ownKey: execution.ownKey } : {}),
    }).catch((err: unknown) => logError("spending.record failed", err, { ref: row.id }));
  }

  /** One tool call of the model's last answer: answered at once, asked about, or run. */
  private async handleCall(row: Row, call: ToolCall, execution: Execution) {
    const id = row.id;
    const items = (text: string, isError: boolean, files?: ChatFile[]): ChatItem[] => [
      ...row.items,
      { role: "tool", callId: call.id, name: call.name, result: text, isError, ...(files ? { files } : {}) },
    ];
    const offered = offersAsk(row.start);
    // `read_skill` is reserved (`tool-names.ts`): no other tool can take its name.
    const asksPeople = row.start.asksNobody !== true;
    const builtin =
      (call.name === ASK_USER && asksPeople) ||
      (call.name === SUBMIT_OUTPUTS && offersSubmit(row.start)) ||
      (call.name === REQUEST_APPROVAL && asksPeople) ||
      call.name === READ_SKILL ||
      (call.name === ASK && offered);
    const { specs, names } = await this.specs(row.id);
    const key = builtin ? undefined : names.fromName(call.name);
    const selected = specs.find((s) => s.key === key);
    const label = cut(selected?.trace?.(call.args) ?? selected?.label ?? call.name, ID);
    // Provider call ids may repeat across model responses in one turn; each read owns its snapshot.
    const recordCall =
      isRecordTool(selected) && typeof call.args === "object" && call.args !== null && "id" in call.args && typeof call.args.id === "string"
        ? { toolCallId: newId("call"), turnId: execution.turnId, args: { id: call.args.id } }
        : undefined;
    const approved = row.approvedCall === call.id;
    const done = (text: string, isError: boolean, extra: Patch = {}) =>
      this.emit(id, { items: items(text, isError), ...extra }, { type: "tool", name: label, status: "done" });
    // This invocation's own id, recorded in flight with it and on its record (`cutCallId`): never an earlier one's.
    let ref = "";
    const run = await this.active(id, execution, async (): Promise<string | null> => {
      // Read at use. Stopped while this call was being prepared: nothing more is asked, written or
      // run. Answered meanwhile (a recovery settled it): the loop reads the session again.
      const [now] = await this.db
        .select({ status: cloudSessions.status, items: cloudSessions.items, inFlight: cloudSessions.inFlight })
        .from(cloudSessions)
        .where(eq(cloudSessions.id, id));
      if (now?.status !== "running" || nextCall(now.items)?.id !== call.id) return null;
      // Recorded in flight by an execution that is gone (this one writes it only just before it runs):
      // answered as cut, never run again, whoever woke the session and whether or not a recovery ran first.
      if (now.inFlight?.callId === call.id) {
        await this.answerCut(id, now.items, now.inFlight);
        return null;
      }
      // Shown once per call: not again when it runs after the owner allowed it.
      const given = cutToolArgs(toolArgs(call.args));
      const started = { type: "tool" as const, name: label, status: "started" as const, ...(given.length ? { args: given } : {}) };
      if (!approved) await this.emit(id, {}, recordCall ? { type: "record-start", ...recordCall } : started);
      const ask = async (payload: QuestionPayload, askedKey?: string) => {
        const questionId = newId("cq");
        const event = questionEvent(questionId, payload);
        // The owner approves exactly what they see: what the protocol can't carry whole isn't asked.
        if (!event) return done(payload.kind === "permission" ? TEXTS.tooLargeToAsk : "These values can't be shown to the owner.", true);
        return this.emit(id, { status: "waiting", pending: { questionId, callId: call.id, payload, ...(askedKey ? { key: askedKey } : {}) } }, event);
      };
      const args = call.args;
      if (call.cut) {
        await done(TEXTS.cutArgs(call.name), true);
        return null;
      }
      if (typeof args === "object" && args !== null && "__invalid" in args) {
        await done(TEXTS.invalidArgs(call.name), true);
        return null;
      }
      if (call.name === ASK_USER && asksPeople) {
        const asked = askUserPayload(args);
        await ("error" in asked ? done(asked.error, true) : ask(asked.payload));
        return null;
      }
      if (call.name === REQUEST_APPROVAL && asksPeople) {
        // Each request waits for its own answer: nothing here is ever allowed for the session.
        if (approved) return (await done(TEXTS.approved, false, { approvedCall: null, approvedKey: null }), null);
        const words = approvalMessage(args);
        await ("error" in words ? done(words.error, true) : ask({ kind: "permission", toolName: REQUEST_APPROVAL, input: words, canAlwaysAllow: false }));
        return null;
      }
      if (call.name === ASK && offered) {
        // Dispand answers it (the asked agent's Job, or a person), or says why there is none: the owner isn't asked about calling it.
        const asked = askPayload(args, row.start);
        await ("error" in asked ? done(asked.error, true) : ask(asked.payload));
        return null;
      }
      if (call.name === READ_SKILL) {
        // Reading what the agent was given asks nobody; what it may read is checked at the call.
        const read = await readSkill(this.db, id, args);
        await done(read.text, read.isError);
        return null;
      }
      if (call.name === SUBMIT_OUTPUTS && offersSubmit(row.start)) {
        const given = outputValues(args, row.start.expectedOutputs);
        if ("error" in given) await done(given.error, true);
        else if (row.start.interactive && row.start.expectedOutputs.length > 0) await ask({ kind: "confirm-outputs", values: given.values });
        else await this.emit(id, { items: items(TEXTS.confirmed, false), status: "done" }, { type: "outputs-accepted", values: given.values });
        return null;
      }
      if (!key) {
        await done(TEXTS.unknownTool(call.name), true);
        return null;
      }
      // Dispand's own tools are authorized on every call: the owner isn't asked.
      const spec = specs.find((s) => s.key === key);
      const asks = typeof spec?.ask === "function" ? spec.ask(args) : spec?.ask !== false;
      // The model's names follow the session's tools as they are: a call approved for one tool
      // whose name now means another (the first was taken back, or changed) is not that approval's to run.
      if (approved && row.approvedKey && row.approvedKey !== key) {
        await done(TEXTS.changedTool(call.name), true, { approvedCall: null, approvedKey: null });
        return null;
      }
      if (asks && !approved) {
        await ask({ kind: "permission", toolName: label, input: args, canAlwaysAllow: spec?.always === true }, key);
        return null;
      }
      // Recorded before it runs: a restart meanwhile answers it instead of running it again.
      ref = newId("call");
      await this.write(id, { inFlight: { callId: call.id, key, ref }, approvedCall: null, approvedKey: null });
      return key;
    });
    if (run == null) return;
    let outcome: { text: string; isError: boolean; unanswered?: true; limit?: LimitNote };
    try {
      outcome = await cancellable(execution.controller.signal, () =>
        this.tools.call(id, run, call.args, execution.controller.signal, { approved, callId: cutCallId(id, ref) }),
      );
    } catch (err) {
      if (execution.controller.signal.aborted) return;
      logError("cloud tool call failed", err, { ref: id });
      outcome = { text: "The tool call failed.", isError: true, unanswered: true };
    }
    // Kept apart from the call: a failed write never stops its result reaching the session. Nothing is said of a call the
    // tool never answered: it may still have acted.
    if (approved && !outcome.unanswered)
      await this.recordOutcome(id, !outcome.isError).catch((err: unknown) => logError("approval outcome not recorded", err, { ref: id }));
    // A stopped session keeps its state as the stop left it.
    await this.active(id, execution, async () => {
      const record = !outcome.isError && recordCall ? recordResultOf(outcome) : undefined;
      if (record && recordCall)
        return this.emit(
          id,
          { items: items(outcome.text, false), inFlight: null },
          { type: "record-result", ...recordCall, args: { id: record.rowId }, record },
        );
      const files = outcome.isError ? undefined : toolFilesOf(outcome);
      if (files) return this.emit(id, { items: items(outcome.text, false, files), inFlight: null }, { type: "tool", name: label, status: "done" });
      if (outcome.limit)
        return this.emit(id, { items: items(outcome.text, outcome.isError), inFlight: null }, { type: "limit", name: label, note: outcome.limit });
      await done(outcome.text, outcome.isError, { inFlight: null });
    });
  }

  /**
   * What came of a call the owner allowed, on the Approval it answered (`questions.outcome`): the session waits on one
   * question at a time, so its latest answered Approval with no outcome yet is this call's.
   */
  private async recordOutcome(sessionId: string, ok: boolean) {
    const [asked] = await this.db
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.sessionId, sessionId), eq(questions.kind, "approval"), eq(questions.status, "answered"), isNull(questions.outcome)))
      .orderBy(desc(questions.answeredAt))
      .limit(1);
    if (asked)
      await this.db
        .update(questions)
        .set({ outcome: ok ? "done" : "failed" })
        .where(eq(questions.id, asked.id));
  }

  /**
   * At `MAX_CALLS_PER_TURN`: the session waits on an Approval for its Job's person (`resolveTurnLimit`), with no time
   * limit; nothing is lost meanwhile. A consulted Job doesn't ask: its asker waits on it, so it ends, and the asker goes
   * on knowing why.
   */
  private async askToGoOn(row: Row, execution: Execution, calls: number): Promise<undefined> {
    const id = row.id;
    const [run] = await this.db
      .select({ runId: runs.id, source: runs.source, cause: runs.cause })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .where(eq(stepRuns.id, row.stepRunId));
    counts.counter("dispand.model.turn_limits", { description: "Turns of a cloud session that reached the bound of model calls" }).add(1);
    if (!run || run.cause?.kind === "consult") {
      await this.active(id, execution, () => this.emit(id, { status: "done" }, { type: "error", message: stored("cloud.fail.tooManyCalls") }));
      return;
    }
    const spentMicros = await jobSpent(this.db, run, row.stepRunId);
    const questionId = newId("cq");
    const payload: QuestionPayload = {
      kind: "permission",
      toolName: TURN_LIMIT,
      input: { calls, spentMicros, chat: row.start.interactive },
      canAlwaysAllow: false,
    };
    await this.active(id, execution, () => this.emit(id, { status: "waiting", pending: { questionId, payload } }, questionEvent(questionId, payload)!));
  }

  /**
   * The person answered the Approval asked at `MAX_CALLS_PER_TURN`. Go on: one user item starts the count again and the
   * turn goes on. Stop: a Job ends as stopped by hand (no failure to tell them of), a chat's turn ends. Call it locked.
   */
  private async resolveTurnLimit(row: Row, answer: Answer) {
    if (answer.kind === "permission" && answer.decision !== "deny")
      return this.write(row.id, { items: [...row.items, { role: "user", text: TEXTS.wentOn, goOn: true }], pending: null, status: "running" });
    // A message sent meanwhile (also one that answered this) starts the chat's next turn; without one, the chat waits for it.
    if (row.start.interactive && row.queued.length > 0) return this.write(row.id, { pending: null, status: "running" });
    if (row.start.interactive) return this.emit(row.id, { pending: null, status: "idle", turnId: null }, { type: "turn-end", turnId: row.turnId ?? undefined });
    return this.emit(row.id, { pending: null, status: "done" }, { type: "error", message: STOPPED });
  }

  /** The owner (or, `by`, an agent) answered the question the session waits on, for `call`. Call it locked. */
  private async resolve(row: Row, call: ToolCall, payload: QuestionPayload, answer: Answer, by?: AgentAnswerer) {
    const id = row.id;
    const { specs, names } = await this.specs(row.id);
    const key = names.fromName(call.name);
    const label = cut(key ? (specs.find((s) => s.key === key)?.label ?? call.name) : call.name, ID);
    const reply = (text: string, isError: boolean, extra: Patch = {}) =>
      this.emit(
        id,
        { items: [...row.items, { role: "tool", callId: call.id, name: call.name, result: text, isError }], pending: null, status: "running", ...extra },
        { type: "tool", name: label, status: "done" },
      );
    if (payload.kind === "choice") {
      if (answer.kind !== "choice") return reply(TEXTS.notAnswered, true);
      return reply(answerText({ payload, answer, answeredBy: by ?? null }), false);
    }
    if (payload.kind === "consult") {
      if (answer.kind !== "consult") return reply(TEXTS.notAnswered, true);
      return reply(answerText({ payload, answer, answeredBy: by ?? null }), answer.outcome === "failed");
    }
    if (payload.kind === "confirm-outputs") {
      if (answer.kind !== "confirm-outputs" || !answer.confirmed) {
        const feedback = answer.kind === "confirm-outputs" ? answer.feedback : undefined;
        return reply(feedback || TEXTS.notConfirmed, false);
      }
      return this.emit(
        id,
        { items: [...row.items, { role: "tool", callId: call.id, name: call.name, result: TEXTS.confirmed, isError: false }], pending: null, status: "done" },
        { type: "outputs-accepted", values: payload.values },
      );
    }
    if (call.name === REQUEST_APPROVAL && answer.kind === "permission" && answer.decision === "deny") {
      // Said in words: some providers don't carry a tool result's error flag to the model.
      const denied: ChatItem = {
        role: "tool",
        callId: call.id,
        name: call.name,
        result: TEXTS.deniedApproval(answer.message && cut(answer.message, SHORT)),
        isError: true,
      };
      const items = [...row.items, denied];
      // The "no" covers what the model asked in the same turn: its other calls are not run.
      for (let other = nextCall(items); other; other = nextCall(items))
        items.push({ role: "tool", callId: other.id, name: other.name, result: TEXTS.notRunAfterDenial, isError: true });
      return this.emit(id, { items, pending: null, status: "running" }, { type: "tool", name: label, status: "done" });
    }
    if (answer.kind !== "permission" || answer.decision === "deny") {
      return reply(cut((answer.kind === "permission" && answer.message) || TEXTS.denied, SHORT), true);
    }
    // The answer is for the tool the question was about: if the name means another tool by now, nothing is allowed.
    const asked = row.pending?.key;
    if (asked && asked !== key) return reply(key ? TEXTS.changedTool(call.name) : TEXTS.unknownTool(call.name), true);
    // Allowed: it runs next (the loop sees it approved). "Always" is kept where the tool's asking is
    // decided (its caller), never in the session: what asks is read there at every call.
    if (answer.decision === "allow-always" && key) await this.tools.allowAlways?.(id, key);
    await this.write(id, { pending: null, status: "running", approvedCall: call.id, approvedKey: key ?? null });
  }
}

function sqlIncrement() {
  return sql`${cloudSessions.seq} + 1`;
}

/**
 * What a call that failed or was cut is counted at: the provider's counts, its output raised to what
 * streamed back (`streamedBytes`) when that is more; nothing for a call refused before it was sent.
 */
function cutCallUsage(reported: Usage | undefined, streamedBytes: number, sentTokens: number, stopped: boolean) {
  const streamed = tokensOfSize(streamedBytes);
  if (!reported && streamed === 0 && !(stopped && sentTokens > 0)) return undefined;
  const output = Math.max(reported?.output ?? 0, streamed);
  return { usage: { ...(reported ?? { input: sentTokens }), output }, estimated: !reported || output > reported.output };
}
/**
 * Text deltas as events, one at a time: what streams in while one is being written goes out as
 * the next one, so a fast model doesn't queue a write per token. Each is within the protocol's size.
 * A write that fails is kept and thrown by `done` (left unhandled, it would end the process), and nothing is written after it.
 * `bytes` is the size of all that streamed, written or not: the provider bills it either way.
 */
export function textStream(emit: (delta: string) => Promise<void>) {
  let buffer = "";
  let bytes = 0;
  let pumping: Promise<void> | null = null;
  let failed: { error: unknown } | undefined;
  // Started only with text buffered, so it always awaits before ending; it ends in the same tick
  // as it finds the buffer empty, so a later push starts a new one.
  const pump = async () => {
    try {
      while (buffer) {
        const delta = cut(buffer, TEXT);
        buffer = buffer.slice(Math.min(buffer.length, TEXT));
        await emit(delta);
      }
    } catch (error) {
      failed = { error };
    } finally {
      pumping = null;
    }
  };
  return {
    bytes: () => bytes,
    push: (delta: string) => {
      bytes += Buffer.byteLength(delta);
      if (!delta || failed) return;
      buffer += delta;
      pumping ??= pump();
    },
    done: async () => {
      while (pumping) await pumping;
      if (failed) throw failed.error;
    },
  };
}
