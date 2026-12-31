// What a session's CLI calls used, as `usage` events (protocol 42): per model, the counts since the
// session's last report, sent before the end of the turn they belong to.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type HarnessEvent, MAX_USAGE_MODEL, type ModelUsage, type UsageLogin } from "@dispand/runner-protocol";
import { writeDurable } from "./durable.ts";

type Usage = Extract<HarnessEvent, { type: "usage" }>;

/** One model's tokens as the runner keeps them: the 5-minute and 1-hour cache writes apart, so a difference of two keeps each. */
export type Tokens = { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number };
const KINDS = ["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "output"] as const;
const NONE: Tokens = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };

/** About 3 bytes a token: what a call nobody reported is sized at. */
export const BYTES_PER_TOKEN = 3;
const tokensOf = (bytes: number) => Math.ceil(bytes / BYTES_PER_TOKEN);

/** What `now` holds beyond `before`, kind by kind, never below zero. */
export function beyond(now: Tokens, before: Tokens = NONE): Tokens {
  return Object.fromEntries(KINDS.map((k) => [k, Math.max(0, now[k] - before[k])])) as Tokens;
}
const plus = (a: Tokens = NONE, b: Tokens) => Object.fromEntries(KINDS.map((k) => [k, a[k] + b[k]])) as Tokens;
const counts = (t: Tokens) => KINDS.some((k) => t[k] > 0);

/** The report of `byModel`'s tokens, or none when they are all zero. `calls`: how many calls a model's tokens sum, when more than one. */
function usage(byModel: Map<string, Tokens>, login: UsageLogin, estimated = false, calls?: Map<string, number>): Usage | undefined {
  const models: ModelUsage[] = [...byModel]
    .filter(([, t]) => counts(t))
    .map(([model, t]) => {
      const n = calls?.get(model) ?? 1;
      return {
        model,
        input: t.input,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite5m + t.cacheWrite1h,
        cacheWrite1h: t.cacheWrite1h,
        output: t.output,
        ...(n > 1 ? { calls: n } : {}),
      };
    });
  return models.length ? { type: "usage", login, ...(estimated ? { estimated: true } : {}), models } : undefined;
}

/** The most models a Claude Code session's kept totals hold. */
const KEPT_MODELS = 50;

/**
 * A Claude Code model's id, as both its frames and its totals name it: its totals keep a requested
 * context suffix (`claude-sonnet-4-6[1m]`) its frames never have, and its frames name the dated
 * id (`claude-haiku-4-5-20251001`) of an alias its totals keep (`claude-haiku-4-5`).
 */
const keyOf = (name: string) =>
  name
    .slice(0, 2 * MAX_USAGE_MODEL)
    .replace(/\[[^[\]]*\]$/, "")
    .replace(/-\d{8}$/, "")
    .slice(0, MAX_USAGE_MODEL);

/** Claude Code marks frames it made itself, which no call used, with this model. */
const SYNTHETIC = "<synthetic>";

/** A Claude Code call's input usage, as its `message_start` gives it. */
type MessageUsage = {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
};
/** A model's totals in a result's `modelUsage`. */
type ModelTotals = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationEphemeral1hInputTokens?: number;
};
/** What a Claude Code session reported, per model, since its transcript began: kept across a resume. */
export type ClaudeTotals = Record<string, Tokens>;

/**
 * Claude Code's usage: each main-loop call once, by message id, from its `message_start` (input)
 * and `message_delta` (output); then at each result, per model, what its cumulative `modelUsage`
 * holds beyond what was reported (subagents' and the CLI's own calls, a cut call's output), with
 * how many calls that sums (protocol 50): those the runner saw a frame of, never more, as too many
 * would price a long call at the short rates. A subagent's last call and the CLI's own send none:
 * too few only judge the long-context rate on a larger average, as when one call was counted. A
 * resumed session's `modelUsage` starts from the transcript's totals: `saved` is what was reported of them.
 */
export function claudeUsage(send: (event: Usage) => void, login: () => UsageLogin, saved: ClaudeTotals = {}) {
  const reported = new Map<string, Tokens>(Object.entries(saved));
  const counted = new Set<string>();
  /** The calls seen since the last result and not reported on their own, by message id: their model. */
  const seen = new Map<string, string>();
  let open: { id: string; model: string; tokens: Tokens } | undefined;
  function report(byModel: Map<string, Tokens>, calls?: Map<string, number>) {
    const event = usage(byModel, login(), false, calls);
    if (!event) return;
    // Kept for a resume: a provider naming more models than any session uses has the rest counted again then.
    for (const [model, t] of byModel) if (reported.has(model) || reported.size < KEPT_MODELS) reported.set(model, plus(reported.get(model), t));
    send(event);
  }
  return {
    /** A main-loop call starts. */
    started(id: string, name: string, u: MessageUsage) {
      const model = keyOf(name);
      if (model === SYNTHETIC || counted.has(id)) return;
      seen.set(id, model);
      const writes = u.cache_creation_input_tokens ?? 0;
      const hour = Math.min(writes, u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
      open = {
        id,
        model,
        tokens: { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite5m: writes - hour, cacheWrite1h: hour, output: 0 },
      };
    },
    /** The call started last ends with its output: reported once. */
    ended(output: number | null | undefined) {
      if (!open) return;
      const call = open;
      open = undefined;
      counted.add(call.id);
      seen.delete(call.id);
      report(new Map([[call.model, { ...call.tokens, output: output ?? 0 }]]));
    },
    /** A subagent's call, by a frame of its own: its tokens come only with the turn's totals. */
    subagent(id: string, name: string) {
      const model = keyOf(name);
      if (model !== SYNTHETIC) seen.set(id, model);
    },
    /** A turn's result: what its cumulative totals hold beyond what was reported. */
    result(modelUsage: Record<string, ModelTotals> | undefined) {
      open = undefined;
      // A model's totals under each of its names (with or without a context suffix), summed.
      const totals = new Map<string, ModelTotals>();
      for (const [name, m] of Object.entries(modelUsage ?? {})) {
        const model = keyOf(name);
        if (model === SYNTHETIC) continue;
        const t = totals.get(model);
        const hours = t && (t.cacheCreationEphemeral1hInputTokens ?? m.cacheCreationEphemeral1hInputTokens) !== undefined;
        totals.set(
          model,
          !t
            ? m
            : {
                inputTokens: t.inputTokens + m.inputTokens,
                outputTokens: t.outputTokens + m.outputTokens,
                cacheReadInputTokens: t.cacheReadInputTokens + m.cacheReadInputTokens,
                cacheCreationInputTokens: t.cacheCreationInputTokens + m.cacheCreationInputTokens,
                ...(hours
                  ? { cacheCreationEphemeral1hInputTokens: (t.cacheCreationEphemeral1hInputTokens ?? 0) + (m.cacheCreationEphemeral1hInputTokens ?? 0) }
                  : {}),
              },
        );
      }
      const rest = new Map<string, Tokens>();
      for (const [model, m] of totals) {
        const before = reported.get(model) ?? NONE;
        const now = { ...NONE, input: m.inputTokens, cacheRead: m.cacheReadInputTokens, output: m.outputTokens };
        // The writes beyond those reported, then of them the 1-hour ones: a CLI that doesn't split them by lifetime counts its rest as 5-minute writes.
        const writes = Math.max(0, m.cacheCreationInputTokens - before.cacheWrite5m - before.cacheWrite1h);
        const hour = Math.min(writes, Math.max(0, (m.cacheCreationEphemeral1hInputTokens ?? before.cacheWrite1h) - before.cacheWrite1h));
        rest.set(model, { ...beyond(now, before), cacheWrite5m: writes - hour, cacheWrite1h: hour });
      }
      const calls = new Map<string, number>();
      for (const model of seen.values()) calls.set(model, (calls.get(model) ?? 0) + 1);
      seen.clear();
      report(rest, calls);
    },
    /** What was reported, per model: the next resume's `saved`. */
    totals: (): ClaudeTotals => Object.fromEntries(reported),
  };
}

/** A Codex thread's running sum (`thread/tokenUsage/updated`'s `total` and `last`). */
type Breakdown = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number };
/** The tokens of `b`: its input holds its cache reads and writes, which are taken out of the uncached input. */
function codexTokens(b: Breakdown): Tokens {
  return {
    input: Math.max(0, b.inputTokens - b.cachedInputTokens - b.cacheWriteInputTokens),
    cacheRead: b.cachedInputTokens,
    cacheWrite5m: b.cacheWriteInputTokens,
    cacheWrite1h: 0,
    output: b.outputTokens,
  };
}

type Thread = {
  model: string | undefined;
  /** The thread's last running sum: its next update counts what goes beyond it. */
  total: Tokens | undefined;
  /** Its last response's tokens: a cut response's input is sized at its input. */
  last: Tokens | undefined;
  /** Opened by this process (the session's new thread, a subagent it started): its first update counts from zero. */
  fresh: boolean;
  /** Bytes the model streamed since the thread's last update, and those the runner sent into it. */
  streamed: number;
  sent: number;
  /** What it used since each time Codex was asked its model and hasn't answered yet: counted then, or at the latest at `settle`. */
  waiting: (() => void)[][];
};

/**
 * Codex's usage: per thread, subagents' included, what each update's `total` holds beyond the
 * thread's last one, never `last` (a resume replays the thread's last update, which counts nothing).
 * A response cut by an interrupt or a failure sends no update: it is reported as an estimate.
 */
/**
 * The first response's input each model got on this runner, of any session: Codex's own instructions
 * and tools, which a thread cut before its first update sent too, and which the runner never sees.
 */
const openings = new Map<string, Tokens>();

/** `counted`: a thread's update was counted (its running sum is `ofThread`'s now). */
export function codexUsage(send: (event: Usage) => void, login: () => UsageLogin, resumed?: string, counted?: (threadId: string) => void) {
  const threads = new Map<string, Thread>();
  /** The session's own thread, and the turns that started in this process, of any thread (`thread turn`). */
  let main = resumed;
  const live = new Set<string>();
  const thread = (id: string): Thread => {
    let t = threads.get(id);
    if (!t) {
      t = { model: undefined, total: undefined, last: undefined, fresh: false, streamed: 0, sent: 0, waiting: [] };
      threads.set(id, t);
    }
    return t;
  };
  /** A subagent's thread whose model wasn't named counts under the session's. */
  const modelOf = (t: Thread) => t.model ?? (main ? threads.get(main)?.model : undefined) ?? "unknown";
  /** Only counting waits: what Codex sent is read as it comes, as a malformed message read at `settle` would take the session's result with it. */
  const inOrder = (t: Thread, count: () => void) => {
    const since = t.waiting.at(-1);
    if (since) since.push(count);
    else count();
  };
  return {
    /** The session's thread, with its model: new, or resumed (its replayed update then counts nothing). */
    opened(id: string, model: string, fresh: boolean) {
      main = id;
      Object.assign(thread(id), { model, fresh });
    },
    /** What the runner sent into the session's thread: its instructions, each message. */
    sent(text: string) {
      if (main) thread(main).sent += Buffer.byteLength(text);
    },
    /** A turn started in this process: its updates are live, never a replay. */
    started(threadId: string, turnId: string) {
      live.add(`${threadId} ${turnId}`);
    },
    /** A subagent's tokens so far, for its helper's page only: its thread's running sum, under its model. */
    ofThread(id: string): ModelUsage | undefined {
      const t = threads.get(id);
      if (!t?.total) return undefined;
      const { input, cacheRead, cacheWrite5m, cacheWrite1h, output } = t.total;
      return { model: modelOf(t), input, cacheRead, cacheWrite: cacheWrite5m + cacheWrite1h, cacheWrite1h, output };
    },
    /** A subagent's thread, named by its parent's `subAgentActivity`, with the model it resolved. */
    subagent(id: string, model: string | null, started: boolean) {
      const t = thread(id);
      if (model) t.model = model;
      if (started && t.total === undefined) t.fresh = true;
    },
    /**
     * Codex is asked a subagent's model: what its thread uses meanwhile waits for the answer, which
     * goes to the function returned. With none (null), the thread keeps the model known so far.
     */
    asked(threadId: string): (model: string | null) => void {
      const t = thread(threadId);
      const since: (() => void)[] = [];
      t.waiting.push(since);
      return (model) => {
        if (model) t.model = model;
        // Not what came after a later question. Settled already: none of it is left.
        for (const count of t.waiting.splice(0, t.waiting.indexOf(since) + 1).flat()) count();
      };
    },
    /** A turn or the session ends: nothing waits past it. */
    settle() {
      for (const t of threads.values()) for (const count of t.waiting.splice(0).flat()) count();
    },
    streamed(threadId: string, delta: string) {
      const t = thread(threadId);
      const bytes = Buffer.byteLength(delta);
      inOrder(t, () => {
        t.streamed += bytes;
      });
    },
    updated(threadId: string, turnId: string, total: Breakdown, last: Breakdown) {
      const t = thread(threadId);
      const now = codexTokens(total);
      const response = codexTokens(last);
      inOrder(t, () => {
        // A thread's first update here counts from zero on a thread this process opened; else only its last response
        // when its turn started here (a subagent reloaded after a resume carries its saved sum); a resume's replay, nothing.
        const replay = t.total === undefined && !t.fresh && !live.has(`${threadId} ${turnId}`);
        const before = t.total ?? (t.fresh ? NONE : replay ? now : beyond(now, response));
        const delta = beyond(now, before);
        // A thread this process opened: its first input is Codex's own instructions and tools, and what it was sent.
        if (t.total === undefined && t.fresh && t.model && !openings.has(t.model)) openings.set(t.model, { ...response, output: 0 });
        t.total = now;
        t.last = response;
        t.streamed = 0;
        const event = usage(new Map([[modelOf(t), delta]]), login());
        if (event) send(event);
        counted?.(threadId);
      });
    },
    /**
     * A turn of the thread ended. Cut by an interrupt, the response it had in flight is reported as
     * an estimate, as Codex never reports it: its input is the thread's last response's, as the
     * context only grows, or when it has none the first input this runner saw for the model (Codex's
     * own instructions and tools), unless what the runner sent into it is more; its output is sized from
     * what it had streamed. A turn cut while its tools ran had none in flight: it is counted all the
     * same, one response's input (mostly cache reads). One that failed is reported so only when something
     * had streamed: a response refused before it costs nothing.
     */
    ended(threadId: string, status: string) {
      if (status !== "interrupted" && status !== "failed") return;
      const t = thread(threadId);
      inOrder(t, () => {
        if (status === "failed" && t.streamed === 0) return;
        const opening = openings.get(modelOf(t));
        const sent = tokensOf(t.sent);
        const input = t.last ?? (opening && opening.input + opening.cacheRead > sent ? opening : { ...NONE, input: sent });
        const cut = { ...input, output: tokensOf(t.streamed) };
        t.streamed = 0;
        const event = usage(new Map([[modelOf(t), cut]]), login(), true);
        if (event) send(event);
      });
    },
  };
}

/**
 * Where a Claude Code session's reported totals are kept between its processes, one file per CLI
 * session in the runner's state, never in the run folder its agent can write.
 */
export function usageStore(dir: string) {
  const file = (cliSessionId: string) => (/^[A-Za-z0-9-]{1,100}$/.test(cliSessionId) ? join(dir, `${cliSessionId}.json`) : undefined);
  return {
    load(cliSessionId: string): ClaudeTotals {
      const path = file(cliSessionId);
      try {
        return path ? (JSON.parse(readFileSync(path, "utf8")) as ClaudeTotals) : {};
      } catch {
        return {};
      }
    },
    save(cliSessionId: string, totals: ClaudeTotals) {
      const path = file(cliSessionId);
      if (!path) return;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeDurable(path, JSON.stringify(totals), 0o600);
      } catch (err) {
        // A full disk ends no session: a resume counts again what these totals held.
        console.error(`dispand-runner: can't keep a session's usage totals: ${(err as Error).message}`);
      }
    },
    /** Its run folder is gone (`cleanup.ts`). */
    remove(cliSessionId: string) {
      const path = file(cliSessionId);
      if (path) rmSync(path, { force: true });
    },
  };
}

/** A provider's usage object, Anthropic's or OpenAI's Responses API's. */
type ProviderUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number } | null;
  input_tokens_details?: { cached_tokens?: number } | null;
};
type ProviderFrame = { type?: string; model?: string; usage?: ProviderUsage; message?: ProviderFrame; response?: ProviderFrame; delta?: unknown };
/** At most this much of a JSON response is kept to read its usage: past it, the call is estimated. */
const MAX_JSON = 4 * 1024 * 1024;

/**
 * A call the supervisor forwards to a provider with the runner's key (`sandbox/egress.ts`), read as
 * its response streams by, JSON or server-sent events: one report of what it used, by its provider's
 * own counts, once it ends. A call cut before its provider said (or in a shape it doesn't read) is
 * an estimate, under the model its request named: the input it saw, else the request's size, and the output from
 * the bytes streamed.
 */
export function forwardedCall(provider: "anthropic" | "openai") {
  let events = false;
  let model: string | undefined;
  let tokens: Tokens | undefined;
  let done = false;
  let sent = 0;
  let streamed = 0;
  let delta = 0;
  let text = "";
  const named = (name: string) => (provider === "anthropic" ? keyOf(name) : name.slice(0, MAX_USAGE_MODEL));
  const take = (f: ProviderFrame) => {
    // A stream's generated content: what a cut call's output is sized from, never its framing.
    const d = f.delta;
    let content: string[] = [];
    if (typeof d === "string") content = [d];
    else if (d && typeof d === "object") content = Object.entries(d).flatMap(([k, v]) => (k !== "type" && typeof v === "string" ? [v] : []));
    for (const piece of content) delta += Buffer.byteLength(piece);
    const inner = f.message ?? f.response ?? f;
    if (typeof inner.model === "string") model = named(inner.model);
    const u = inner.usage ?? (f.type === "message_delta" ? f.usage : undefined);
    if (!u) return;
    if (f.type === "message_delta") {
      if (tokens) {
        tokens.output = u.output_tokens ?? tokens.output;
        done = true;
      }
      return;
    }
    const writes = u.cache_creation_input_tokens ?? 0;
    const hour = Math.min(writes, u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
    const cached = u.input_tokens_details?.cached_tokens ?? 0;
    tokens =
      provider === "anthropic"
        ? {
            input: u.input_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0,
            cacheWrite5m: writes - hour,
            cacheWrite1h: hour,
            output: u.output_tokens ?? 0,
          }
        : { ...NONE, input: Math.max(0, (u.input_tokens ?? 0) - cached), cacheRead: cached, output: u.output_tokens ?? 0 };
    // Anthropic's stream gives its output in `message_delta`; any other usage is the call's whole.
    done = f.type !== "message_start";
  };
  const parse = (s: string) => {
    try {
      take(JSON.parse(s) as ProviderFrame);
    } catch {
      // Not a frame this reads (a ping, a comment): it counts nothing.
    }
  };
  return {
    /** Its request: its size, and the model it asked for, which a call cut before its first frame counts under. */
    sent: (body: Buffer) => {
      sent += body.length;
      try {
        const asked = (JSON.parse(body.toString()) as { model?: unknown }).model;
        if (typeof asked === "string") model = named(asked);
      } catch {
        // Not JSON: the provider's to refuse.
      }
    },
    /** Its response is a stream of server-sent events, else one JSON body. */
    events: (stream: boolean) => {
      events = stream;
    },
    chunk(b: Buffer) {
      streamed += b.length;
      if (!events) {
        if (text.length < MAX_JSON) text += b.toString();
        return;
      }
      const lines = (text + b.toString()).split("\n");
      text = lines.pop()!.slice(0, MAX_JSON);
      for (const line of lines) if (line.startsWith("data:")) parse(line.slice(5));
    },
    /** The call's report, once its response ended or was cut. */
    end(): Usage | undefined {
      if (!events && text.length < MAX_JSON) parse(text);
      const counted = done
        ? tokens!
        : { ...(tokens ?? { ...NONE, input: tokensOf(sent) }), output: Math.max(tokens?.output ?? 0, tokensOf(events ? delta : streamed)) };
      return usage(new Map([[model ?? "unknown", counted]]), "key", !done);
    },
  };
}
