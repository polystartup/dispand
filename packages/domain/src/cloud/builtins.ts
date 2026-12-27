import {
  approvalRequest,
  ASK,
  ASK_INPUT_SCHEMA,
  askDescription,
  askRequest,
  HarnessEvent,
  type OutputField,
  type QuestionPayload,
  REQUEST_APPROVAL,
  REQUEST_APPROVAL_DESCRIPTION,
  REQUEST_APPROVAL_INPUT_SCHEMA,
  type SessionStart,
  TEXT,
  MAX_OUTPUTS_BYTES,
  TOOL_TEXTS,
} from "@dispand/runner-protocol";
import type { ToolSpec } from "./model-client.ts";

// The tools a cloud session answers itself, with the shapes and texts of the runner's Claude
// sessions (`apps/runner/src/claude.ts`), so both harnesses behave alike for the engine and the owner.

export const ASK_USER = "ask_user";
export const SUBMIT_OUTPUTS = "submit_outputs";
export { REQUEST_APPROVAL };
export const READ_SKILL = "read_skill";
/** The tool name of the Approval a cloud session asks at `MAX_CALLS_PER_TURN` (a `permission` question with no tool call). */
export const TURN_LIMIT = "turn_limit";

const strictObject = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** Same shape as Claude Code's `AskUserQuestion`. */
export const askUserSpec: ToolSpec = {
  name: ASK_USER,
  description:
    "Ask the owner one or more questions, each with options to pick from (they may also answer in their own words). Use it when you need their decision.",
  inputSchema: strictObject({
    questions: {
      type: "array",
      items: strictObject({
        question: { type: "string", description: "The question, ending with a question mark" },
        header: { type: "string", description: "A short label for the question" },
        options: {
          type: "array",
          items: strictObject({ label: { type: "string" }, description: { type: "string", description: "What this option means (may be empty)" } }),
        },
        multiSelect: { type: "boolean", description: "Whether several options may be picked" },
      }),
    },
  }),
};

export function submitOutputsSpec(fields: OutputField[]): ToolSpec {
  return {
    name: SUBMIT_OUTPUTS,
    description: TOOL_TEXTS.submitOutputsDescription,
    inputSchema: strictObject(Object.fromEntries(fields.map((f) => [f.name, { type: "string", description: f.description ?? f.name }]))),
  };
}

/** Makes text storable in Postgres (no U+0000, no lone surrogate), as the runner does with every protocol string. */
export function storableText(s: string): string {
  return s.replaceAll("\u0000", "�").toWellFormed();
}

/** A question event, if the protocol carries it as is (the owner sees exactly what was asked). */
export function questionEvent(questionId: string, payload: QuestionPayload): HarnessEvent | null {
  const parsed = HarnessEvent.safeParse({ type: "question", questionId, payload });
  return parsed.success ? parsed.data : null;
}

/** `ask_user` arguments as a choice question, or the error the model gets back. */
export function askUserPayload(args: unknown): { payload: QuestionPayload } | { error: string } {
  const questions = (args as { questions?: unknown })?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return { error: "ask_user needs at least one question." };
  const shaped = questions.map((q: { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown }) => ({
    question: q?.question,
    header: q?.header,
    options: Array.isArray(q?.options)
      ? q.options.map((o: { label?: unknown; description?: unknown }) => ({
          label: o?.label,
          ...(typeof o?.description === "string" && o.description !== "" ? { description: o.description } : {}),
        }))
      : q?.options,
    multiSelect: q?.multiSelect ?? false,
  }));
  const payload = { kind: "choice", questions: shaped } as QuestionPayload;
  if (!questionEvent("", payload)) return { error: TOOL_TEXTS.questionsTooLong };
  // Answers are keyed by question text, and options picked by label: both must be distinct.
  const distinct = (texts: string[]) => new Set(texts).size === texts.length;
  const choice = payload as Extract<QuestionPayload, { kind: "choice" }>;
  if (!distinct(choice.questions.map((q) => q.question)) || choice.questions.some((q) => !distinct(q.options.map((o) => o.label)))) {
    return { error: TOOL_TEXTS.questionsTooLong };
  }
  return { payload };
}

/** `submit_outputs` arguments as the expected values, or the error the model gets back. */
export function outputValues(args: unknown, fields: OutputField[]): { values: Record<string, string> } | { error: string } {
  const given = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const missing = fields.filter((f) => typeof given[f.name] !== "string").map((f) => f.name);
  if (missing.length > 0) return { error: TOOL_TEXTS.missingOutputs(missing) };
  const raw = Object.fromEntries(fields.map((f) => [f.name, given[f.name] as string]));
  if (Object.values(raw).some((v) => v.length > TEXT) || Buffer.byteLength(JSON.stringify(raw)) > MAX_OUTPUTS_BYTES) {
    return { error: TOOL_TEXTS.outputsTooLarge };
  }
  return { values: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, storableText(v)])) };
}

export const requestApprovalSpec: ToolSpec = {
  name: REQUEST_APPROVAL,
  description: REQUEST_APPROVAL_DESCRIPTION,
  inputSchema: REQUEST_APPROVAL_INPUT_SCHEMA,
};

/** `request_approval` arguments as the words to show (and the proposal they ask for), or the error the model gets back. */
export function approvalMessage(args: unknown): { message: string; proposal?: string } | { error: string } {
  const request = approvalRequest(args);
  return "error" in request ? request : { ...request, message: storableText(request.message) };
}

type AskStart = Pick<SessionStart, "askTargets" | "escalate" | "preferAgents" | "restricted">;

/** `ask` (`@dispand/runner-protocol`'s `ask.ts`): only in a Job's session that `offersAsk`. */
export function askSpec(start: AskStart): ToolSpec {
  return { name: ASK, description: askDescription(start), inputSchema: ASK_INPUT_SCHEMA };
}

/** `read_skill`: a file of one of the session's skills. Only in a session whose agent has skills. */
export const readSkillSpec: ToolSpec = {
  name: READ_SKILL,
  description:
    "Read a file of one of your skills (listed in your instructions): its SKILL.md first, then the files it points to, by their path inside the skill's folder.",
  inputSchema: strictObject({
    skill: { type: "string", description: "The skill's name, as listed" },
    path: { type: "string", description: "The file's path inside the skill's folder: SKILL.md, or a file it names (references/setup.md)" },
  }),
};

/** `ask` arguments as the question to send (to an agent, a consult; to a person, a choice), or the error the model gets back. */
export function askPayload(args: unknown, start: AskStart): { payload: QuestionPayload } | { error: string } {
  const request = askRequest(args, start);
  if ("error" in request) return request;
  if (request.kind === "consult") return { payload: { ...request.payload, question: storableText(request.payload.question) } };
  const asked = askUserPayload({ questions: request.questions });
  if ("error" in asked || request.to === undefined) return asked;
  return { payload: { ...asked.payload, to: request.to } as QuestionPayload };
}

/** What the cloud loop answers the model: the texts every harness shares (`TOOL_TEXTS`), and its own. */
export const TEXTS = {
  ...TOOL_TEXTS,
  wentOn: "The person let you go on: continue the task.",
  restarted: "This call was cut while it was running, by a restart or a move of the workspace: it may or may not have run. Check before retrying.",
  waiting: "Not run: this Job was waiting (jobs_wait). Call it again now if it is still needed.",
  invalidArgs: (name: string) => `The arguments for ${name} weren't valid JSON: call it again with valid JSON.`,
  cutArgs: (name: string) =>
    `Your answer was cut off before this call to ${name} was surely complete, so it didn't run. Call it again with shorter arguments: split the work into several smaller calls.`,
  unknownTool: (name: string) => `There is no tool named ${name}.`,
  changedTool: (name: string) =>
    `${name} wasn't called: its address, account or tool changed since the owner was asked. Call it again if it is still needed: the owner is asked again.`,
};
