import { z } from "zod";
import { id, json, PERMISSION_INPUT, record, short, string, text } from "./bounds.ts";
import { MAX_CLI_RULE_LENGTH } from "./rules.ts";
import { MAX_TOOL_ARGS, ToolArg } from "./tool-args.ts";

/** A value the agent must hand back with `submit_outputs`. */
export const OutputField = z.object({
  // A plain identifier, never one an object's own prototype machinery answers to.
  name: id()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
    .refine((n) => !["__proto__", "constructor", "prototype"].includes(n), "reserved name"),
  description: short().optional(),
  type: z.literal("string"),
});
export type OutputField = z.infer<typeof OutputField>;

/** What the agent asks the owner. */
export const QuestionPayload = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("choice"),
    questions: z
      .array(
        z.object({
          question: short(),
          header: short(),
          options: z.array(z.object({ label: short(), description: short().optional() })).max(50),
          multiSelect: z.boolean(),
        }),
      )
      .max(20),
    /** An ask to a person (`ask.ts`): the listed person named, which the server takes as a pick and never stores. */
    to: id().optional(),
  }),
  z.object({
    kind: z.literal("permission"),
    toolName: id(),
    input: json(PERMISSION_INPUT),
    canAlwaysAllow: z.boolean(),
    /** A runner-checked native rule matching this call, for a server-resolved approval offer. */
    remembers: string(MAX_CLI_RULE_LENGTH).optional(),
  }),
  z.object({
    kind: z.literal("confirm-outputs"),
    values: record(text(), 100),
  }),
  // A question to another agent (a consult): Dispand answers it with that agent's Job, never a person.
  z.object({
    kind: z.literal("consult"),
    agentId: id(),
    question: text(),
  }),
]);
export type QuestionPayload = z.infer<typeof QuestionPayload>;

/** The owner's answer to a question, of the same kind. */
export const Answer = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("choice"),
      // Keyed by question text, so keys take the question's own limit.
      answers: record(z.union([short(), z.array(short()).max(50)]), 20, short()),
    })
    .strict(),
  z.object({
    kind: z.literal("permission"),
    decision: z.enum(["allow", "allow-always", "deny"]),
    message: short().optional(),
    remember: z.enum(["run", "always"]).optional(),
  }),
  z
    .object({
      kind: z.literal("confirm-outputs"),
      confirmed: z.boolean(),
      feedback: text().optional(),
    })
    .strict(),
  // The consulted agent's answer, or why there is none.
  z
    .object({
      kind: z.literal("consult"),
      outcome: z.enum(["answered", "failed"]),
      text: text(),
    })
    .strict(),
]);
export type Answer = z.infer<typeof Answer>;

/**
 * Why a session failed, where the engine acts on it rather than only showing the message:
 * the runner doesn't have the session (`not-running`), a start named one it still runs
 * (`already-running`), or its CLI transcript can't be resumed (`cannot-resume`).
 */
export const FailureKind = z.enum(["not-running", "already-running", "cannot-resume"]);
export type FailureKind = z.infer<typeof FailureKind>;

/** The `error` events the runner sends about the session itself rather than its work. */
export const SESSION_NOT_RUNNING = { type: "error", kind: "not-running", message: "the session is not running on this runner" } as const;
export const SESSION_ALREADY_RUNNING = { type: "error", kind: "already-running", message: "the session is already running" } as const;
/**
 * The words of the `error` a personal session ends with when its grant ended (`grant.end`, its
 * deadline passed on the runner, or a start whose grant was already over), whatever kind it is marked
 * with: the engine pauses its action rather than failing it.
 */
export const GRANT_ENDED = "this action's personal grant ended";
/**
 * The words of the `error` a session ends with when a provider refused (401) the runner's own model
 * key, by provider: the engine says it with the runner's name and what to run there.
 */
export const MODEL_KEY_REFUSED = {
  anthropic: "anthropic refused this runner's model key: set it again with `dispand-runner model-key anthropic`, then restart the runner",
  openai: "openai refused this runner's model key: set it again with `dispand-runner model-key openai`, then restart the runner",
} as const;

/** The most tokens one count of a usage report holds. */
export const MAX_USAGE_TOKENS = 1_000_000_000_000;
/** A model id as a CLI names it: letters, digits and `._:/@+[]-`, so never words. */
export const USAGE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]*$/;
export const MAX_USAGE_MODEL = 100;
/** The most calls one model's usage in a report sums. */
export const MAX_USAGE_CALLS = 1_000_000;
const Tokens = z.int().min(0).max(MAX_USAGE_TOKENS);

/** One model's tokens since the session's last report: counts only. */
export const ModelUsage = z
  .object({
    model: string(MAX_USAGE_MODEL).regex(USAGE_MODEL),
    /** Input read neither from nor into the cache. */
    input: Tokens,
    cacheRead: Tokens,
    cacheWrite: Tokens,
    /** Of `cacheWrite`, the writes kept for an hour (the others for 5 minutes). */
    cacheWrite1h: Tokens,
    /** Reasoning included. */
    output: Tokens,
    /**
     * How many calls these tokens sum (protocol 50), so a long-context rate is judged per call: the
     * calls the runner saw, never more. Absent, one (an older runner's report is priced as one call).
     */
    calls: z.int().min(1).max(MAX_USAGE_CALLS).optional(),
  })
  .refine((u) => u.cacheWrite1h <= u.cacheWrite, "1-hour cache writes are some of the cache writes");
export type ModelUsage = z.infer<typeof ModelUsage>;

/** How the CLI reached its models: an API key or a cloud's credentials (`key`), or a subscription's plan (`plan`). */
export const UsageLogin = z.enum(["key", "plan"]);
export type UsageLogin = z.infer<typeof UsageLogin>;

/** Why the server holds a session (`session.interrupt`'s `hold`): a budget reached, or its Job's limit. */
export const HoldReason = z.enum(["budget", "jobLimit"]);
export type HoldReason = z.infer<typeof HoldReason>;

/**
 * A session's input number (protocol 43): the server numbers a session's start, chat messages and
 * answers 1, 2, 3… in the order it writes them, across its restarts, and the runner takes each once,
 * in that order (`inputs.ts`).
 */
export const InputNumber = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Where a helper is: still going, or how it ended. */
export const HelperStatus = z.enum(["running", "completed", "failed", "stopped"]);
export type HelperStatus = z.infer<typeof HelperStatus>;
/** A helper's time, at most a week. */
export const MAX_HELPER_MS = 7 * 24 * 3600 * 1000;
/** The models one helper's usage names at most. */
export const MAX_HELPER_MODELS = 5;
/** The first version whose runners stop one helper (`session.stopHelper`): the server sends it only to one. */
export const HELPER_STOP_PROTOCOL = 70;

/** The most input numbers one `answered` event lists: a turn that answered more reports them in several. */
export const MAX_ANSWERED = 1000;

/** What a harness session reports while it runs. */
export const HarnessEvent = z.discriminatedUnion("type", [
  // The session took every input numbered up to `n` into its own ordered queue (protocol 43): what makes
  // a start, a chat message or an answer delivered. It goes before the events those inputs cause.
  z.object({ type: z.literal("received"), n: InputNumber }),
  // The session's CLI answered the inputs numbered `n` in a turn it finished (protocol 62): they are in its
  // transcript, which a resume of that CLI session has. One taken whose turn never ended isn't listed.
  z.object({ type: z.literal("answered"), n: z.array(InputNumber).min(1).max(MAX_ANSWERED) }),
  z.object({ type: z.literal("cli-session"), cliSessionId: id() }),
  // `newMessage`: the first delta of an assistant message of its own (after a message the CLI took mid-turn, its reply is one).
  z.object({ type: z.literal("text"), delta: text(), newMessage: z.literal(true).optional() }),
  // `args`: what a started call was given (protocol 48), the secrets the runner gave the session masked (`sessions.ts`). An
  // older runner's calls, and their `done`, have none.
  z.object({ type: z.literal("tool"), name: id(), status: z.enum(["started", "done"]), args: z.array(ToolArg).max(MAX_TOOL_ARGS).optional() }),
  z.object({ type: z.literal("question"), questionId: id(), payload: QuestionPayload }),
  z.object({ type: z.literal("turn-start"), turnId: id().min(1), interruptible: z.boolean() }),
  // `held`: the session took a hold (protocol 42). The turn it cut is over, or none ran: no call of its turns is in flight,
  // and it starts no other turn, interactive or not. Background work its CLI runs on its own is asked to stop, not waited
  // for: what it used comes with a later report. A `session.stop` then ends it with `session-ended` alone.
  z.object({ type: z.literal("turn-end"), turnId: id().min(1).optional(), held: z.literal(true).optional() }),
  // The tokens the session's CLI calls used since its last report, per model (protocol 42), before the turn's end they
  // belong to. `estimated`: a call the CLI never reported (cut by an interrupt), sized by the runner.
  z.object({ type: z.literal("usage"), login: UsageLogin, estimated: z.literal(true).optional(), models: z.array(ModelUsage).min(1).max(20) }),
  // A steered message joined turn `turnId` (`steered`), or went as an ordinary message (`queued`).
  z.object({ type: z.literal("steer-result"), requestId: id().min(1), turnId: id().min(1), outcome: z.enum(["steered", "queued"]) }),
  z.object({ type: z.literal("interrupt-result"), requestId: id().min(1), turnId: id().min(1), outcome: z.enum(["requested", "stale", "failed"]) }),
  // A helper the session's CLI started inside it (Claude Code's `Agent`, protocol 69), as it goes: its first report has what it
  // was asked, each later one its counts so far, and the last its end. Its calls go through the session's checks like any other;
  // `usage` is its own share of the session's usage reports, for its page only, never metered again.
  z.object({
    type: z.literal("helper"),
    helperId: id(),
    /** The helper that started this one; none when the session's own agent did. */
    parentId: id().optional(),
    status: HelperStatus,
    description: short().optional(),
    prompt: text().optional(),
    toolCalls: z.int().min(0).max(MAX_USAGE_CALLS).optional(),
    durationMs: z.int().min(0).max(MAX_HELPER_MS).optional(),
    usage: z.array(ModelUsage).max(MAX_HELPER_MODELS).optional(),
  }),
  // A piece of what a helper wrote (protocol 69), whole blocks in order.
  z.object({ type: z.literal("helper-text"), helperId: id(), text: text() }),
  // The process exited (or is absent): its transcript is safe to resume in a new session.
  z.object({ type: z.literal("session-ended") }),
  z.object({ type: z.literal("outputs-accepted"), values: record(text(), 100) }),
  z.object({ type: z.literal("result"), text: text() }),
  z.object({ type: z.literal("error"), message: short(), kind: FailureKind.optional() }),
]);
export type HarnessEvent = z.infer<typeof HarnessEvent>;

/** Claude's private SDK naming at the MCP boundary; Codex keeps the server-local name. */
export function mcpActionName(action: string, harness?: string): string {
  if (harness !== "claude-code") return action;
  const safe = action.replace(/[^a-zA-Z0-9_-]/g, "_");
  return action.startsWith("claude.ai ") ? safe.replace(/_+/g, "_").replace(/^_|_$/g, "") : safe;
}
