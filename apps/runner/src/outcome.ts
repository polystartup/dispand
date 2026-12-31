// What every CLI session shares, whatever its harness: questions to the owner, `submit_outputs`
// (and its confirmation) and what a turn's end means for the session (turn-end, reminder, result).
import { randomUUID } from "node:crypto";
import {
  type Answer,
  approvalRequest,
  askRequest,
  REQUEST_APPROVAL,
  type ChoiceQuestion,
  consultAnswer,
  consultFailure,
  type HarnessEvent,
  type OutputField,
  type QuestionPayload,
  type SessionStart,
  type SessionToolPermissions,
  TEXT,
  MAX_OUTPUTS_BYTES,
  TOOL_TEXTS,
} from "@dispand/runner-protocol";
import { protocolEvents, protocolString } from "./sanitize.ts";
import { Told } from "./failure.ts";

/** A running CLI session, as `Sessions` drives it. */
export type HarnessSession = {
  /** Sends the owner's next message; `n`: its input number (protocol 43). */
  send(text: string, n?: number): void;
  /**
   * Steers: `text` joins turn `turnId` if it runs and the CLI takes it, else it is sent as the next
   * message, exactly once. Settles once the CLI showed which. Absent: the CLI can't steer.
   */
  steer?(turnId: string, text: string, n?: number): Promise<"steered" | "queued">;
  commands?(): Promise<import("@dispand/runner-protocol").HarnessCommand[]>;
  narrowPermissions?(servers: SessionToolPermissions[]): void;
  /** Stops one of its helpers still running (protocol 70): the session goes on. Absent: its CLI's helpers aren't reported. */
  stopHelper?(helperId: string): Promise<void>;
  /** Answers a question the session emitted. */
  answer(questionId: string, answer: Answer, n?: number): void;
  interrupt(turnId?: string): Promise<"requested" | "stale" | "failed" | void>;
  /**
   * The server holds the session (protocol 42): its running turn is cut, no other turn starts,
   * and a `held` turn-end says so once no call is in flight, at once when no turn runs.
   */
  hold(): Promise<void>;
  /** Ends the session: the CLI exits once its current turn is done. */
  close(): void;
  /** Ends the session now with an `error` event: the CLI is stopped, queued work dropped. */
  stop(message: string): void;
  /** Held: ends the session with no error once its cut turn has, and says so (true); else nothing. */
  endHeld(): boolean;
  /** Ends the session now without any event (the runner is stopping; it can be resumed): the CLI is stopped. */
  abort(): void;
  /** Settles when the CLI has exited. */
  done: Promise<void>;
  /** Tool calls started and not finished yet, its subagents' included (their names are kept until their result). */
  toolsInFlight(): number;
  /**
   * Whether it works outside the turn the runner saw start and end: a turn being started, or a subagent's turn that outlives the
   * session's own (Codex). A drain waits for it as for a running turn. Absent: only the session's own turns, as the runner sees them.
   */
  working?(): boolean;
};

/** `bypassPermissions` asked for while the machine's config doesn't allow it. */
export class BypassRefused extends Told {
  override name = "BypassRefused";
  constructor() {
    super("bypassPermissions is not allowed by this runner's config (allowBypass)");
  }
}

/**
 * The size of messages sent to a session whose turn hasn't ended yet (read by the CLI or not), on top of the
 * one running: past it, a send is refused. They are held in the runner's memory, which other sessions share.
 */
export const MAX_WAITING_BYTES = 4 * 1024 * 1024;
/**
 * What a message waiting counts for at least: each costs the runner its own bookkeeping, whatever its text, so a flood of tiny
 * ones fills the bound too (about 4,000 of them), which no person typing reaches.
 */
export const MIN_WAITING_BYTES = 1024;

/** The size a message waiting counts for (`MAX_WAITING_BYTES`). */
export const waitingSize = (text: string) => Math.max(Buffer.byteLength(text), MIN_WAITING_BYTES);

/** Questions the session asked the owner and is waiting on, by question id. */
export function ownerQuestions(emit: (e: HarnessEvent) => void) {
  const pending = new Map<string, (answer: Answer) => void>();
  return {
    /** Asks the owner; null once `signal` withdraws the question (a late answer then finds nothing). */
    ask: (payload: QuestionPayload, signal?: AbortSignal): Promise<Answer | null> => {
      // Withdrawn before it was asked (its turn ended meanwhile): an abort listener would never fire.
      if (signal?.aborted) return Promise.resolve(null);
      const questionId = randomUUID();
      return new Promise((resolve) => {
        pending.set(questionId, resolve);
        signal?.addEventListener("abort", () => {
          pending.delete(questionId);
          resolve(null);
        });
        emit({ type: "question", questionId, payload });
      });
    },
    /** Whether the answer reached its question, still open. */
    answer: (questionId: string, answer: Answer): boolean => {
      const resolve = pending.get(questionId);
      pending.delete(questionId);
      resolve?.(answer);
      return resolve !== undefined;
    },
    /** How many questions wait for their answer. */
    waiting: () => pending.size,
    /** The session ended: every question still open is denied. */
    endAll() {
      for (const resolve of pending.values()) resolve({ kind: "permission", decision: "deny", message: "The session ended." });
      pending.clear();
    },
  };
}

export type { ChoiceQuestion };

/**
 * Asks the agent's questions as one `choice` question. The owner sees (and answers under) the
 * questions as the protocol carries them, maybe cut; the answers come back per question, in the
 * agent's own labels (anything else, free text, as written). "indistinct" when the cut made
 * questions, or options of one, identical (or left some out): the owner answers only what they
 * can tell apart, so nothing is asked. Null when the question wasn't answered.
 */
export async function askChoices(
  ask: (payload: QuestionPayload, signal?: AbortSignal) => Promise<Answer | null>,
  questions: ChoiceQuestion[],
  signal?: AbortSignal,
  to?: string,
): Promise<(string[] | undefined)[] | "indistinct" | null> {
  const [shown] = protocolEvents({ type: "question", questionId: "", payload: { kind: "choice", questions } });
  const shownQuestions = shown?.type === "question" && shown.payload.kind === "choice" ? shown.payload.questions : [];
  const distinct = (texts: string[]) => new Set(texts).size === texts.length;
  if (
    shownQuestions.length !== questions.length ||
    !distinct(shownQuestions.map((q) => q.question)) ||
    shownQuestions.some((q, i) => q.options.length !== (questions[i]?.options.length ?? 0) || !distinct(q.options.map((o) => o.label)))
  ) {
    return "indistinct";
  }
  const answer = await ask({ kind: "choice", questions: shownQuestions, ...(to === undefined ? {} : { to }) }, signal);
  if (answer?.kind !== "choice") return null;
  return questions.map((q, i) => {
    const shownQ = shownQuestions[i]!;
    const a = answer.answers[shownQ.question];
    if (a === undefined) return undefined;
    // Labels back to the agent's own text, as the question text is.
    const original = (label: string) => q.options[shownQ.options.findIndex((o) => o.label === label)]?.label ?? label;
    return (Array.isArray(a) ? a : [a]).map(original);
  });
}

/** How a turn ended, as the CLI reported it. */
export type TurnEnd = {
  /** Cut short: interrupted from Dispand, or aborted by the CLI. */
  interrupted: boolean;
  /** Why the turn failed (ignored for a cut turn). */
  error?: string;
  /** The turn's final text. */
  text: string;
  /** Messages are still queued: their turns run next. */
  queued: boolean;
  /** Cut by a hold: the session starts no other turn (`queued`: the CLI still has one to cut). */
  held?: boolean;
};

/**
 * The session's outcome: `submit_outputs` hands the agent's results back (confirmed by the owner
 * in an interactive session), and each turn's end decides whether the session waits for the owner,
 * reminds the agent once, or finishes with a result or an error.
 */
export function sessionOutcome(
  start: { expectedOutputs: OutputField[]; interactive: boolean },
  io: {
    emit: (e: HarnessEvent) => void;
    ask: (payload: QuestionPayload, signal?: AbortSignal) => Promise<Answer | null>;
    /** The session's last event. */
    finish: (e: HarnessEvent) => void;
    /** Queues a message to the agent. */
    say: (text: string) => void;
    /** Background work (helpers, a workflow) still runs: an unattended session hands its outputs back once it ends. */
    working?: () => boolean;
  },
) {
  let accepted = false;
  let reminded = false;
  /** Outputs accepted while background work ran, unattended: their event would complete the step and end that work. */
  let pending: Record<string, string> | undefined;
  /** The session's last event, its outputs' event first when they waited. */
  const finish = (e: HarnessEvent) => {
    if (pending) io.emit({ type: "outputs-accepted", values: pending });
    pending = undefined;
    io.finish(e);
  };
  const result = (text: string) => finish({ type: "result", text });
  return {
    /** `submit_outputs` with the agent's arguments: the text returned to it as the tool's result. */
    async submit(given: Record<string, unknown>, signal: AbortSignal): Promise<string> {
      // Only the expected fields, each a string: what isn't there is asked for again.
      const missing = start.expectedOutputs.filter((f) => typeof given[f.name] !== "string").map((f) => f.name);
      if (missing.length > 0) return TOOL_TEXTS.missingOutputs(missing);
      const raw = Object.fromEntries(start.expectedOutputs.map((f) => [f.name, given[f.name] as string]));
      // Cutting outputs would change them: the agent shortens them instead.
      if (Object.values(raw).some((v) => v.length > TEXT) || Buffer.byteLength(JSON.stringify(raw)) > MAX_OUTPUTS_BYTES) {
        return TOOL_TEXTS.outputsTooLarge;
      }
      const values = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, protocolString(v, TEXT)]));
      if (start.interactive && start.expectedOutputs.length > 0) {
        // Withdrawn when the call is cancelled or its turn interrupted: a late answer finds nothing to resolve.
        const answer = await io.ask({ kind: "confirm-outputs", values }, signal);
        if (answer === null) return "Interrupted before the owner confirmed these values.";
        if (answer.kind !== "confirm-outputs" || !answer.confirmed) {
          const feedback = answer?.kind === "confirm-outputs" ? answer.feedback : undefined;
          return feedback || TOOL_TEXTS.notConfirmed;
        }
      }
      accepted = true;
      if (!start.interactive && io.working?.()) pending = values;
      else {
        // A later submission replaces one that waited.
        pending = undefined;
        io.emit({ type: "outputs-accepted", values });
      }
      return TOOL_TEXTS.confirmed;
    },

    turnEnded(turn: TurnEnd) {
      // Held: the work goes on later, in a new session, so the turn's end fails nothing and reminds of nothing.
      if (turn.held) {
        if (accepted) return result(turn.text);
        return turn.queued ? undefined : io.emit({ type: "turn-end", held: true });
      }
      if (turn.interrupted) {
        if (accepted) return result(turn.text);
        // Interactive: it waits for the owner's next message, like any turn end, unless a follow-up
        // is still queued (it runs next, so the session isn't idle). No reminder either way.
        if (start.interactive) return turn.queued ? undefined : io.emit({ type: "turn-end" });
        return finish({ type: "error", message: "interrupted" });
      }
      if (turn.error !== undefined) return finish({ type: "error", message: turn.error });
      // More messages are queued: their turns run next, so the session isn't waiting yet.
      if (turn.queued && !accepted) return;
      // A session that expects no outputs is done when a non-interactive turn ends.
      if (accepted || (!start.interactive && start.expectedOutputs.length === 0)) return result(turn.text);
      if (start.interactive) return io.emit({ type: "turn-end" });
      if (reminded) return finish({ type: "error", message: "the agent finished without its outputs" });
      reminded = true;
      io.say(TOOL_TEXTS.reminder(start.expectedOutputs));
    },
  };
}

/**
 * Asks the owner to approve `args.message` and gives the tool's answer: "Approved.", or the
 * denial with the owner's reason. Each request asks: nothing is ever allowed for the session,
 * whatever the permission mode. `ok: false` when the request itself can't be shown.
 */
export async function requestApproval(
  ask: (payload: QuestionPayload, signal?: AbortSignal) => Promise<Answer | null>,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string; approved: boolean }> {
  const request = approvalRequest(args);
  if ("error" in request) return { ok: false, approved: false, text: request.error };
  const answer = await ask(
    {
      kind: "permission",
      toolName: REQUEST_APPROVAL,
      input: { ...request, message: protocolString(request.message, TEXT) },
      canAlwaysAllow: false,
    },
    signal,
  );
  if (answer?.kind !== "permission") return { ok: false, approved: false, text: "The request was not answered." };
  if (answer.decision === "deny") return { ok: true, approved: false, text: TOOL_TEXTS.deniedApproval(answer.message) };
  return { ok: true, approved: true, text: TOOL_TEXTS.approved };
}

/**
 * `ask` (`@dispand/runner-protocol`'s `ask.ts`): to an agent, Dispand answers with that agent's
 * Job; to a person, or to nobody named, it is a question Dispand routes to a person. Gives the
 * tool's answer, or why there is none (`ok: false`).
 */
export async function askTool(
  ask: (payload: QuestionPayload, signal?: AbortSignal) => Promise<Answer | null>,
  args: Record<string, unknown>,
  start: Pick<SessionStart, "askTargets" | "escalate" | "preferAgents" | "restricted">,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  const request = askRequest(args, start);
  if ("error" in request) return { ok: false, text: request.error };
  if (request.kind === "choice") {
    const chosen = await askChoices(ask, request.questions, signal, request.to);
    if (chosen === "indistinct") return { ok: false, text: TOOL_TEXTS.questionsTooLong };
    if (chosen === null) return { ok: false, text: TOOL_TEXTS.notAnswered };
    return { ok: true, text: request.questions.map((q, i) => `${q.question}\n${chosen[i]?.join(", ") ?? "(no answer)"}`).join("\n\n") };
  }
  const answer = await ask({ ...request.payload, question: protocolString(request.payload.question, TEXT) }, signal);
  if (answer?.kind !== "consult") return { ok: false, text: TOOL_TEXTS.notAnswered };
  // The consulted side's words, a reason included: data to this session (`data-block.ts`).
  if (answer.outcome === "failed") return { ok: false, text: consultFailure(answer.text) };
  return { ok: true, text: consultAnswer(request.target.name, answer.text) };
}
