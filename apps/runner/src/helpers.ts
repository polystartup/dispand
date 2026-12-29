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
  /** The run of its task this is (`run_id`): a resumed task is a new helper, its frames of an earlier run late. */
  runId?: string;
  prompt?: string;
  ended?: Exclude<HelperStatus, "running">;
  toolCalls?: number;
  durationMs?: number;
  /** Its calls' tokens by message id, each the largest the CLI reported of it, with the call's model. */
  calls: Map<string, { model: string; usage: CallUsage }>;
};

/** The task types that are helpers: a subagent. A workflow (off, `claude.ts`) and a shell command aren't. */
const HELPER_TASK = "local_agent";
const MAIN_SESSION = "main-session";
const ENDS: Record<string, Exclude<HelperStatus, "running">> = { completed: "completed", failed: "failed", stopped: "stopped", killed: "stopped" };

/** How many helpers work at once in a session, and how deep they start one another: the runner's caps, not the model's. */
export const MAX_WORKING_HELPERS = 8;
export const MAX_HELPER_DEPTH = 2;
export const HELPERS_BUSY = `${MAX_WORKING_HELPERS} helpers are already working: wait for one to finish, or do this part yourself.`;
export const HELPERS_TOO_DEEP = "A helper started by another helper starts no helper of its own: do this part yourself.";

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
  /** Each task's depth: 1 for one the session started, one more for each helper between. */
  const depths = new Map<string, number>();
  /** The `Agent` calls let through whose task hasn't started yet, with their caller's task and the depth they start at: they count toward the cap until it does. */
  const starting = new Map<string, { caller: string | undefined; depth: number }>();
  const report = (helperId: string, helper: Helper, extra: Partial<Extract<HarnessEvent, { type: "helper" }>> = {}) => {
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
    /**
     * Why an `Agent` call of `agentId` (a helper's task, none for the session itself) may not start another helper: past
     * the caps. One let through counts as working from then on (`toolUseId`).
     */
    refusal: (agentId: string | undefined, toolUseId: string | undefined): string | undefined => {
      // A helper this tracker never saw started is one level down: the cap on how many still holds.
      const depth = agentId === undefined ? 0 : (depths.get(agentId) ?? 1);
      if (depth >= MAX_HELPER_DEPTH) return HELPERS_TOO_DEEP;
      if (toolUseId !== undefined && starting.has(toolUseId)) return undefined;
      let working = starting.size;
      // A paused one counts: the CLI may resume it by itself, with no call to check.
      for (const [helperId, helper] of helpers) if (!helper.ended && byTask.get(helper.taskId) === helperId) working++;
      if (working >= MAX_WORKING_HELPERS) return HELPERS_BUSY;
      if (toolUseId !== undefined) starting.set(toolUseId, { caller: agentId, depth: depth + 1 });
      return undefined;
    },
    read(msg: SDKMessage) {
      // A call let through that ended without starting one (refused after, or failed) lets go of it; the turn's end, of the session's own
      // (a background helper's go on past it).
      if (msg.type === "result") for (const [id, r] of starting) if (r.caller === undefined) starting.delete(id);
      if (msg.type === "user" && Array.isArray(msg.message.content))
        for (const block of msg.message.content) if (block.type === "tool_result") starting.delete(block.tool_use_id);
      if (msg.type === "system" && msg.subtype === "task_started") {
        // A backgrounded main session is a `local_agent` task too: the session itself, never a helper.
        if (msg.task_type !== HELPER_TASK || msg.ambient || msg.subagent_type === MAIN_SESSION) return;
        const reserved = msg.tool_use_id ? starting.get(msg.tool_use_id) : undefined;
        if (msg.tool_use_id) starting.delete(msg.tool_use_id);
        const parentDepth = msg.parent_task_id ? depths.get(msg.parent_task_id) : undefined;
        // A resumed task keeps its depth; with no ancestry in the frame, its call's says it.
        depths.set(msg.task_id, msg.spawn_depth ?? depths.get(msg.task_id) ?? (parentDepth === undefined ? (reserved?.depth ?? 1) : parentDepth + 1));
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
        report(helperId, helper, { ...(parentId ? { parentId } : {}), description: msg.description, ...(prompt === undefined ? {} : { prompt }) });
      } else if (msg.type === "system" && msg.subtype === "task_progress") {
        const found = of(msg);
        if (found && !found.helper.ended && counts(found.helper, msg.usage)) report(found.helperId, found.helper);
      } else if (msg.type === "system" && (msg.subtype === "task_notification" || msg.subtype === "task_updated")) {
        const found = of(msg);
        if (!found) return;
        const status = ENDS[msg.subtype === "task_notification" ? msg.status : (msg.patch.status ?? "")];
        const counted = msg.subtype === "task_notification" && counts(found.helper, msg.usage);
        // Its end once; its final counts may come after it.
        if (status && !found.helper.ended) {
          found.helper.ended = status;
          // An ended helper starts no more: its calls still waiting let go of their slots.
          for (const [id, r] of starting) if (r.caller === found.helper.taskId) starting.delete(id);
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
