import { z } from "zod";
import { id, json, PERMISSION_INPUT, record, short, string, text } from "./bounds.ts";
import { MAX_CLI_RULE_LENGTH } from "./rules.ts";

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

/** What a harness session reports while it runs. */
export const HarnessEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("cli-session"), cliSessionId: id() }),
  // `newMessage`: the first delta of an assistant message of its own (after a message the CLI took mid-turn, its reply is one).
  z.object({ type: z.literal("text"), delta: text(), newMessage: z.literal(true).optional() }),
  z.object({ type: z.literal("tool"), name: id(), status: z.enum(["started", "done"]) }),
  z.object({ type: z.literal("question"), questionId: id(), payload: QuestionPayload }),
  z.object({ type: z.literal("turn-start"), turnId: id().min(1), interruptible: z.boolean() }),
  z.object({ type: z.literal("turn-end"), turnId: id().min(1).optional() }),
  // A steered message joined turn `turnId` (`steered`), or went as an ordinary message (`queued`).
  z.object({ type: z.literal("steer-result"), requestId: id().min(1), turnId: id().min(1), outcome: z.enum(["steered", "queued"]) }),
  z.object({ type: z.literal("interrupt-result"), requestId: id().min(1), turnId: id().min(1), outcome: z.enum(["requested", "stale", "failed"]) }),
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
