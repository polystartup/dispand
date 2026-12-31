import type { HarnessEvent, HelperStatus, ModelUsage } from "@dispand/runner-protocol";

type Ended = Exclude<HelperStatus, "running">;
type CodexHelper = { startedAt: number; toolCalls: number; ended?: Ended; durationMs?: number; prompted?: boolean };

/** A subagent's turn's end, as its helper's: cut by an interrupt (a hold, a stop) it was stopped. */
const ENDS: Record<string, Ended> = { completed: "completed", failed: "failed", interrupted: "stopped" };

/**
 * Codex's helpers (its subagents' threads), as `helper` events for their Job's page: each told once as it starts, with
 * what it was asked when Codex says it, then its tool calls, its tokens so far and its end, once, at its first turn's end.
 * Only for the page: what they cost is already in the session's usage reports, and what they do in its checks.
 */
export function codexHelpers(emit: (e: HarnessEvent) => void, usageOf: (threadId: string) => ModelUsage | undefined) {
  const helpers = new Map<string, CodexHelper>();
  const report = (helperId: string, helper: CodexHelper, extra: Partial<Extract<HarnessEvent, { type: "helper" }>> = {}) => {
    const usage = usageOf(helperId);
    emit({
      type: "helper",
      helperId,
      status: helper.ended ?? "running",
      ...extra,
      toolCalls: helper.toolCalls,
      durationMs: helper.durationMs ?? Math.max(0, Date.now() - helper.startedAt),
      ...(usage ? { usage: [usage] } : {}),
    });
  };
  const live = (threadId: string) => {
    const helper = helpers.get(threadId);
    return helper && !helper.ended ? helper : undefined;
  };
  return {
    /** A subagent the session started: from its spawn call (its prompt), or its activity (its path, newer Codex), whichever comes first; the prompt also when it comes after. */
    started(threadId: string, parentId: string | undefined, description: string | undefined, prompt: string | undefined) {
      const known = helpers.get(threadId);
      if (known) {
        if (prompt && !known.prompted) {
          known.prompted = true;
          report(threadId, known, { prompt });
        }
        return;
      }
      const helper: CodexHelper = { startedAt: Date.now(), toolCalls: 0, ...(prompt ? { prompted: true } : {}) };
      helpers.set(threadId, helper);
      report(threadId, helper, {
        ...(parentId && helpers.has(parentId) ? { parentId } : {}),
        ...(description ? { description } : {}),
        ...(prompt ? { prompt } : {}),
      });
    },
    /** One of its tool calls started. */
    call(threadId: string) {
      const helper = live(threadId);
      if (!helper) return;
      helper.toolCalls++;
      report(threadId, helper);
    },
    /** Its thread's tokens were counted: told even after its end, as they may come later. */
    used(threadId: string) {
      const helper = helpers.get(threadId);
      if (helper) report(threadId, helper);
    },
    /** Its turn ended: its end, once. A later turn Codex gives it leaves it listed as it ended. */
    turnEnded(threadId: string, status: string) {
      const helper = live(threadId);
      if (!helper) return;
      helper.ended = ENDS[status] ?? "failed";
      helper.durationMs = Math.max(0, Date.now() - helper.startedAt);
      report(threadId, helper);
    },
    /** Whether a helper by this id is still running: what `stopHelper` may stop. */
    running: (helperId: string) => live(helperId) !== undefined,
  };
}
