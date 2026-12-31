import { isDeepStrictEqual } from "node:util";
import {
  cutToolArgs,
  type HarnessEvent,
  ID,
  MAX_ANSWERED,
  MAX_CLI_RULE_LENGTH,
  MAX_HELPER_MODELS,
  MAX_HELPER_MS,
  MAX_USAGE_CALLS,
  MAX_USAGE_MODEL,
  MAX_USAGE_TOKENS,
  type ModelUsage,
  PERMISSION_INPUT,
  type QuestionPayload,
  SHORT,
  TEXT,
  TRUNCATED,
} from "@dispand/runner-protocol";

/** The hub refuses frames over 1 MiB: an event leaves room for its envelope (seq, session id). */
export const FRAME_BUDGET = 1024 * 1024 - 4096;
/** Long text deltas are split into pieces this long (at most 6 JSON bytes per character). */
export const TEXT_CHUNK = 32_000;

/**
 * `s` as the protocol stores it: at most `max` characters, NUL and lone surrogates (which
 * Postgres can't store) replaced with U+FFFD. A cut that splits a surrogate pair leaves U+FFFD.
 */
export function protocolString(s: string, max: number, maxBytes = Infinity): string {
  let out = s.slice(0, max).toWellFormed().replaceAll("\u0000", "�");
  // Shrink until its JSON form fits `maxBytes` (only the frame-size fallback sets it).
  for (let bytes = jsonBytes(out); bytes > maxBytes && out.length > 0; bytes = jsonBytes(out)) {
    out = out.slice(0, Math.floor((out.length * maxBytes) / bytes) - 1).toWellFormed();
  }
  return out;
}

/** A result's text, cut ones marked: a later step never takes them for whole. */
function resultText(s: string, maxBytes: number): string {
  const out = protocolString(s, TEXT, maxBytes);
  return out.length < s.length ? protocolString(s, TEXT - TRUNCATED.length, maxBytes) + TRUNCATED : out;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

/** A JSON value with every string and key storable. */
export function cleanJson(value: unknown, maxBytes: number): unknown {
  if (typeof value === "string") return protocolString(value, Infinity, maxBytes);
  if (Array.isArray(value)) return value.map((v) => cleanJson(v, maxBytes));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [protocolString(k, Infinity), cleanJson(v, maxBytes)]));
  }
  return value;
}

function values(record: Record<string, string>, maxBytes: number): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record)
      .slice(0, 100)
      .map(([k, v]) => [protocolString(k, ID), protocolString(v, TEXT, maxBytes)]),
  );
}

function payload(p: QuestionPayload, maxBytes: number): QuestionPayload {
  const s = (v: string) => protocolString(v, SHORT, maxBytes);
  if (p.kind === "choice") {
    return {
      kind: "choice",
      questions: p.questions.slice(0, 20).map((q) => ({
        question: s(q.question),
        header: s(q.header),
        options: q.options.slice(0, 50).map((o) => ({ label: s(o.label), ...(o.description === undefined ? {} : { description: s(o.description) }) })),
        multiSelect: q.multiSelect,
      })),
      ...(p.to === undefined ? {} : { to: protocolString(p.to, ID) }),
    };
  }
  if (p.kind === "confirm-outputs") return { kind: "confirm-outputs", values: values(p.values, maxBytes) };
  if (p.kind === "consult") return { kind: "consult", agentId: protocolString(p.agentId, ID), question: protocolString(p.question, TEXT, maxBytes) };
  const input = cleanJson(p.input, maxBytes);
  return {
    kind: "permission",
    toolName: protocolString(p.toolName, ID),
    input,
    canAlwaysAllow: p.canAlwaysAllow,
    ...(p.remembers === undefined ? {} : { remembers: protocolString(p.remembers, MAX_CLI_RULE_LENGTH, maxBytes) }),
  };
}

/** A count the protocol takes: a whole number of tokens within its bound (anything else counts as none). */
const tokens = (n: number) => (Number.isFinite(n) ? Math.min(MAX_USAGE_TOKENS, Math.max(0, Math.round(n))) : 0);

/** One model's usage as the protocol takes it: its id made of the allowed characters, its counts and calls bounded, the 1-hour writes among the writes. */
function modelUsage(u: ModelUsage): ModelUsage {
  const id = u.model.replace(/[^A-Za-z0-9._:/@+[\]-]/g, "_");
  const cacheWrite1h = tokens(u.cacheWrite1h);
  return {
    model: (/^[A-Za-z0-9]/.test(id) ? id : `model${id}`).slice(0, MAX_USAGE_MODEL),
    input: tokens(u.input),
    cacheRead: tokens(u.cacheRead),
    cacheWrite: Math.max(tokens(u.cacheWrite), cacheWrite1h),
    cacheWrite1h,
    output: tokens(u.output),
    ...(u.calls === undefined ? {} : { calls: Math.min(MAX_USAGE_CALLS, u.calls) }),
  };
}

/** A usage report carries this many models at most: more go out in several reports. */
const USAGE_MODELS = 20;

function clean(e: HarnessEvent, maxBytes: number): HarnessEvent {
  switch (e.type) {
    case "cli-session":
      return { type: e.type, cliSessionId: protocolString(e.cliSessionId, ID) };
    case "text":
      return { type: e.type, delta: protocolString(e.delta, TEXT, maxBytes), ...(e.newMessage ? { newMessage: true } : {}) };
    case "tool":
      return {
        type: e.type,
        name: protocolString(e.name, ID),
        status: e.status,
        ...(e.args?.length ? { args: cutToolArgs(e.args, (s, max) => protocolString(s, max, maxBytes)) } : {}),
      };
    case "question":
      return { type: e.type, questionId: protocolString(e.questionId, ID), payload: payload(e.payload, maxBytes) };
    case "session-ended":
    case "received":
      return e;
    // At most the protocol's count, as sessions report them in batches (`MAX_ANSWERED`).
    case "answered":
      return { type: e.type, n: e.n.slice(-MAX_ANSWERED) };
    case "turn-start":
      return { type: e.type, turnId: protocolString(e.turnId, ID), interruptible: e.interruptible };
    case "turn-end":
      return { type: e.type, ...(e.turnId === undefined ? {} : { turnId: protocolString(e.turnId, ID) }), ...(e.held ? { held: true } : {}) };
    case "usage":
      return { type: e.type, login: e.login, ...(e.estimated ? { estimated: true } : {}), models: e.models.map(modelUsage) };
    case "steer-result":
      return { type: e.type, turnId: protocolString(e.turnId, ID), requestId: protocolString(e.requestId, ID), outcome: e.outcome };
    case "interrupt-result":
      return { type: e.type, turnId: protocolString(e.turnId, ID), requestId: protocolString(e.requestId, ID), outcome: e.outcome };
    case "outputs-accepted":
      return { type: e.type, values: values(e.values, maxBytes) };
    case "result":
      return { type: e.type, text: resultText(e.text, maxBytes) };
    case "error":
      return { type: e.type, message: protocolString(e.message, SHORT, maxBytes), ...(e.kind ? { kind: e.kind } : {}) };
    case "helper":
      return {
        type: e.type,
        helperId: protocolString(e.helperId, ID),
        ...(e.parentId === undefined ? {} : { parentId: protocolString(e.parentId, ID) }),
        status: e.status,
        ...(e.description === undefined ? {} : { description: protocolString(e.description, SHORT, maxBytes) }),
        ...(e.prompt === undefined ? {} : { prompt: protocolString(e.prompt, TEXT, maxBytes) }),
        ...(e.toolCalls === undefined ? {} : { toolCalls: Math.min(MAX_USAGE_CALLS, tokens(e.toolCalls)) }),
        ...(e.durationMs === undefined ? {} : { durationMs: Math.min(MAX_HELPER_MS, tokens(e.durationMs)) }),
        ...(e.usage === undefined ? {} : { usage: e.usage.slice(0, MAX_HELPER_MODELS).map(modelUsage) }),
      };
    case "helper-text":
      return { type: e.type, helperId: protocolString(e.helperId, ID), text: protocolString(e.text, TEXT, maxBytes) };
  }
}

/** Whether `event` goes out exactly as it is: nothing replaced, cut or shrunk. */
export function fitsWhole(event: HarnessEvent): boolean {
  const out = clean(event, Infinity);
  return (
    isDeepStrictEqual(out, event) &&
    jsonBytes(out) <= FRAME_BUDGET &&
    (out.type !== "question" || out.payload.kind !== "permission" || (JSON.stringify(out.payload.input) ?? "").length <= PERMISSION_INPUT)
  );
}

/**
 * `event` as events the protocol accepts, each within a frame: strings made storable and cut to
 * their maxima, long text split into several deltas. Events already valid come out unchanged.
 */
export function protocolEvents(event: HarnessEvent): HarnessEvent[] {
  if (event.type === "text" && event.delta.length > TEXT_CHUNK) {
    const pieces: HarnessEvent[] = [];
    for (let i = 0; i < event.delta.length;) {
      let end = Math.min(i + TEXT_CHUNK, event.delta.length);
      // Don't split a surrogate pair.
      if (end < event.delta.length && /[\ud800-\udbff]/.test(event.delta[end - 1]!)) end -= 1;
      // Only the first piece starts the message.
      pieces.push(clean({ type: "text", delta: event.delta.slice(i, end), ...(i === 0 && event.newMessage ? { newMessage: true } : {}) }, Infinity));
      i = end;
    }
    return pieces;
  }
  // A report of nothing is no report.
  if (event.type === "usage" && event.models.length === 0) return [];
  if (event.type === "usage" && event.models.length > USAGE_MODELS) {
    const reports: HarnessEvent[] = [];
    for (let i = 0; i < event.models.length; i += USAGE_MODELS) reports.push(clean({ ...event, models: event.models.slice(i, i + USAGE_MODELS) }, Infinity));
    return reports;
  }
  // The owner approves exactly what a permission question shows: one too large to show whole is
  // never sent cut (`claude.ts` denies such requests before asking; this is the last guard).
  if (event.type === "question" && event.payload.kind === "permission" && !fitsWhole(event)) {
    return [{ type: "error", message: "a permission prompt too large to show for approval was dropped" }];
  }
  // Each string's bound in characters can still add up past a frame: halve what each string may take until it fits.
  let out = clean(event, Infinity);
  for (let maxBytes = FRAME_BUDGET / 2; jsonBytes(out) > FRAME_BUDGET; maxBytes /= 2) out = clean(event, maxBytes);
  return [out];
}
