import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent, HelperStatus, ModelUsage } from "@dispand/runner-protocol";

/** One call's tokens as the API reports them on a message. */
type CallUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
};

type Helper = {
  taskId: string;
  /** A workflow agent's workflow: the helper it is listed under. */
  parent?: string;
  /** The run of its task this is (`run_id`): a resumed task is a new helper, its frames of an earlier run late. */
  runId?: string;
  prompt?: string;
  ended?: Exclude<HelperStatus, "running">;
  toolCalls?: number;
  durationMs?: number;
  /** Its calls' tokens by message id, each the largest the CLI reported of it, with the call's model. */
  calls: Map<string, { model: string; usage: CallUsage }>;
};

/** The task types that are helpers: a subagent, and a workflow (`claude.ts`) with its agents under it. A shell command isn't. */
const HELPER_TASK = "local_agent";
const WORKFLOW_TASK = "local_workflow";
const MAIN_SESSION = "main-session";
const ENDS: Record<string, Exclude<HelperStatus, "running">> = { completed: "completed", failed: "failed", stopped: "stopped", killed: "stopped" };
/** A workflow agent's end, by its `state` in the workflow's progress: any other state is still running. */
const AGENT_ENDS: Record<string, Exclude<HelperStatus, "running">> = { ...ENDS, done: "completed", error: "failed", cancelled: "stopped" };
/** A workflow agent as the workflow's progress tells it (`workflow_progress`): no tokens per kind, so no usage for its page. */
type WorkflowAgent = {
  agentId?: unknown;
  label?: unknown;
  state?: unknown;
  toolCalls?: unknown;
  durationMs?: unknown;
  promptPreview?: unknown;
  resultPreview?: unknown;
};
type Report = (helperId: string, helper: Helper, extra?: Partial<Extract<HarnessEvent, { type: "helper" }>>) => void;
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A helper's tokens so far, per model, as a usage report counts them. */
function usageOf(helper: Helper): ModelUsage[] {
  const byModel = new Map<string, ModelUsage>();
  for (const { model, usage: u } of helper.calls.values()) {
    const m = byModel.get(model) ?? { model, input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, calls: 0 };
    m.calls = (m.calls ?? 0) + 1;
    const writes = n(u.cache_creation_input_tokens);
    m.input += n(u.input_tokens);
    m.cacheRead += n(u.cache_read_input_tokens);
    m.cacheWrite += writes;
    m.cacheWrite1h += Math.min(writes, n(u.cache_creation?.ephemeral_1h_input_tokens));
    m.output += n(u.output_tokens);
    byModel.set(model, m);
  }
  return [...byModel.values()];
}

/** `a` with each count the larger of `a`'s and `b`'s: a streamed message repeats its usage, its output growing. */
function larger(a: CallUsage, b: CallUsage): CallUsage {
  return {
    input_tokens: Math.max(n(a.input_tokens), n(b.input_tokens)),
    output_tokens: Math.max(n(a.output_tokens), n(b.output_tokens)),
    cache_read_input_tokens: Math.max(n(a.cache_read_input_tokens), n(b.cache_read_input_tokens)),
    cache_creation_input_tokens: Math.max(n(a.cache_creation_input_tokens), n(b.cache_creation_input_tokens)),
    cache_creation: {
      ephemeral_1h_input_tokens: Math.max(n(a.cache_creation?.ephemeral_1h_input_tokens), n(b.cache_creation?.ephemeral_1h_input_tokens)),
    },
  };
}

/** A workflow's agent, as its progress tells it: listed under the workflow, its end once, then the start of its result. */
function workflowAgent(
  ctx: { helpers: Map<string, Helper>; report: Report; emit: (e: HarnessEvent) => void },
  workflowId: string,
  taskId: string,
  agent: WorkflowAgent,
) {
  const { helpers, report, emit } = ctx;
  const id = str(agent.agentId);
  if (!id) return;
  const helperId = `${workflowId}/${id}`;
  const known = helpers.get(helperId);
  if (known?.ended) return;
  const helper: Helper = known ?? { taskId, parent: workflowId, calls: new Map() };
  const before = JSON.stringify([helper.toolCalls, helper.durationMs]);
  const n0 = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined);
  const [toolCalls, durationMs] = [n0(agent.toolCalls), n0(agent.durationMs)];
  if (toolCalls !== undefined) helper.toolCalls = toolCalls;
  if (durationMs !== undefined) helper.durationMs = durationMs;
  const ended = typeof agent.state === "string" ? AGENT_ENDS[agent.state] : undefined;
  if (ended) helper.ended = ended;
  if (!known) {
    helpers.set(helperId, helper);
    const prompt = str(agent.promptPreview);
    report(helperId, helper, { parentId: workflowId, ...(str(agent.label) ? { description: str(agent.label)! } : {}), ...(prompt ? { prompt } : {}) });
  } else if (ended || before !== JSON.stringify([helper.toolCalls, helper.durationMs])) report(helperId, helper, { parentId: workflowId });
  const result = ended ? str(agent.resultPreview) : undefined;
  if (result) emit({ type: "helper-text", helperId, text: result });
}

/**
 * Claude Code's helpers (its subagents), as `helper` and `helper-text` events: from its task events, what each was asked, its
 * counts and its end; from its own frames (`forwardSubagentText`), its text and the tokens of its calls. Only for the page: what
 * they cost is already in the session's usage reports, and what they do in its checks.
 */
export function claudeHelpers(emit: (e: HarnessEvent) => void) {
  /** Each helper by its id: its task's, and its run's once the task was resumed. */
  const helpers = new Map<string, Helper>();
  /** Each task's helper now, and each helper by the `Agent` call that started it. */
  const byTask = new Map<string, string>();
  const byCall = new Map<string, string>();
  const report: Report = (helperId, helper, extra = {}) => {
    const usage = usageOf(helper);
    emit({
      type: "helper",
      helperId,
      status: helper.ended ?? "running",
      ...extra,
      ...(helper.toolCalls === undefined ? {} : { toolCalls: helper.toolCalls }),
      ...(helper.durationMs === undefined ? {} : { durationMs: helper.durationMs }),
      ...(usage.length ? { usage } : {}),
    });
  };
  /** The helper a task's frame is of: none for a frame of an earlier run of it, which is late. */
  const of = (msg: { task_id: string; run_id?: string }) => {
    const helperId = byTask.get(msg.task_id);
    const helper = helperId === undefined ? undefined : helpers.get(helperId);
    return helperId && helper && (!msg.run_id || !helper.runId || msg.run_id === helper.runId) ? { helperId, helper } : undefined;
  };
  const counts = (helper: Helper, u: { tool_uses: number; duration_ms: number } | undefined) => {
    if (!u) return false;
    const [toolCalls, durationMs] = [Math.max(0, Math.round(n(u.tool_uses))), Math.max(0, Math.round(n(u.duration_ms)))];
    if (toolCalls === helper.toolCalls && durationMs === helper.durationMs) return false;
    Object.assign(helper, { toolCalls, durationMs });
    return true;
  };
  return {
    /** The task of a helper still running, the run it is now: what `stopTask` stops. None for another task, or one gone. */
    taskOf: (helperId: string): string | undefined => {
      const helper = helpers.get(helperId);
      return helper && !helper.ended && byTask.get(helper.taskId) === helperId ? helper.taskId : undefined;
    },
    read(msg: SDKMessage) {
      if (msg.type === "system" && msg.subtype === "task_started") {
        // A backgrounded main session is a `local_agent` task too: the session itself, never a helper.
        if ((msg.task_type !== HELPER_TASK && msg.task_type !== WORKFLOW_TASK) || msg.ambient || msg.subagent_type === MAIN_SESSION) return;
        const before = of({ task_id: msg.task_id });
        // Its run again, or an earlier one (run ids sort in opening order): late.
        if (before && (!msg.run_id || (before.helper.runId !== undefined && msg.run_id <= before.helper.runId))) return;
        // The run it takes over from (paused, with no end of its own) is over: it is not left running.
        if (before && !before.helper.ended) {
          before.helper.ended = "stopped";
          report(before.helperId, before.helper);
        }
        // Each run a helper of its own, also when another process ran the first; a resume asked what the first run was when the CLI gave its own words instead.
        const helperId = msg.run_id ? `${msg.task_id}/${msg.run_id}` : msg.task_id;
        const prompt = msg.prompt ?? before?.helper.prompt;
        const helper: Helper = {
          taskId: msg.task_id,
          calls: new Map(),
          ...(msg.run_id ? { runId: msg.run_id } : {}),
          ...(prompt === undefined ? {} : { prompt }),
        };
        helpers.set(helperId, helper);
        byTask.set(msg.task_id, helperId);
        if (msg.tool_use_id) byCall.set(msg.tool_use_id, helperId);
        // An unknown parent (not a helper) is none.
        const parentId = msg.parent_task_id ? byTask.get(msg.parent_task_id) : undefined;
        // A workflow by its name, its script as what it was asked.
        const description = (msg.task_type === WORKFLOW_TASK && str((msg as { workflow_name?: unknown }).workflow_name)) || msg.description;
        report(helperId, helper, { ...(parentId ? { parentId } : {}), description, ...(prompt === undefined ? {} : { prompt }) });
      } else if (msg.type === "system" && msg.subtype === "task_progress") {
        const found = of(msg);
        if (found && !found.helper.ended && counts(found.helper, msg.usage)) report(found.helperId, found.helper);
        const progress = (msg as { workflow_progress?: unknown }).workflow_progress;
        if (found && !found.helper.ended && Array.isArray(progress))
          for (const agent of progress as WorkflowAgent[]) workflowAgent({ helpers, report, emit }, found.helperId, found.helper.taskId, agent);
      } else if (msg.type === "system" && (msg.subtype === "task_notification" || msg.subtype === "task_updated")) {
        const found = of(msg);
        if (!found) return;
        const status = ENDS[msg.subtype === "task_notification" ? msg.status : (msg.patch.status ?? "")];
        const counted = msg.subtype === "task_notification" && counts(found.helper, msg.usage);
        // Its end once; its final counts may come after it.
        if (status && !found.helper.ended) {
          found.helper.ended = status;
          // A workflow's agents end with it.
          for (const [agentId, agent] of helpers)
            if (agent.parent === found.helperId && !agent.ended) {
              agent.ended = "stopped";
              report(agentId, agent, { parentId: found.helperId });
            }
        } else if (!counted) return;
        report(found.helperId, found.helper);
      } else if (msg.type === "assistant" && msg.parent_tool_use_id !== null) {
        const helperId = byCall.get(msg.parent_tool_use_id);
        const helper = helperId === undefined ? undefined : helpers.get(helperId);
        if (!helperId || !helper || helper.ended) return;
        const { id, model, usage, content } = msg.message;
        for (const block of content) if (block.type === "text" && block.text) emit({ type: "helper-text", helperId, text: block.text });
        if (model !== "<synthetic>" && usage) {
          const before = helper.calls.get(id);
          const now = before ? larger(before.usage, usage) : usage;
          helper.calls.set(id, { model, usage: now });
          // Its tokens as they grow, so a session stopped before its next task report keeps them.
          if (!before || JSON.stringify(larger(before.usage, {})) !== JSON.stringify(larger(now, {}))) report(helperId, helper);
        }
      }
    },
  };
}
