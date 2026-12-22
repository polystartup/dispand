import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { MAX_PLAN_WINDOWS, type PlanLimits, type PlanWindow } from "@dispand/runner-protocol";
import type { GetAccountRateLimitsResponse } from "./codex/protocol/v2/GetAccountRateLimitsResponse.ts";
import type { RateLimitWindow } from "./codex/protocol/v2/RateLimitWindow.ts";

// Each CLI's own answer about its plan's windows, cut down to the protocol's allowlist (`PlanLimits`): window lengths,
// percents, resets and a model's display name. Nothing else of either answer (account ids, upsells, spend) goes out.

const FIVE_HOURS = 5 * 60;
const WEEK = 7 * 24 * 60;

/** `value` clamped to a percent, or undefined when the CLI didn't say (unknown is never 0%). */
function percent(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined;
}

function at(ms: number): number | undefined {
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined;
}

function window(minutes: number, used: number | null | undefined, resetsAt: number | undefined, model?: string): PlanWindow | undefined {
  const usedPercent = percent(used);
  if (usedPercent === undefined) return undefined;
  return { minutes, usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(model ? { model: model.slice(0, 100) } : {}) };
}

type ClaudeWindow = { utilization: number | null; resets_at: string | null } | null | undefined;

/**
 * Claude Code's plan windows, from the SDK's usage answer (`query.usage_EXPERIMENTAL_…`). Null when its login has no plan
 * limits (a key, a cloud provider). `reached`: the turn's last rate-limit event refused the request.
 */
export function claudePlanLimits(usage: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">, reached: boolean): PlanLimits | null {
  const limits = usage.rate_limits;
  if (!usage.rate_limits_available || !limits) return null;
  const claude = (minutes: number, w: ClaudeWindow, model?: string) =>
    w && window(minutes, w.utilization, w.resets_at ? at(Date.parse(w.resets_at)) : undefined, model);
  const windows = [
    claude(FIVE_HOURS, limits.five_hour),
    claude(WEEK, limits.seven_day),
    claude(WEEK, limits.seven_day_opus, "Opus"),
    claude(WEEK, limits.seven_day_sonnet, "Sonnet"),
    ...(limits.model_scoped ?? []).map((w) => claude(WEEK, w, w.display_name)),
  ].filter((w): w is PlanWindow => !!w);
  return { windows: windows.slice(0, MAX_PLAN_WINDOWS), reached };
}

/** The windows a Claude rate-limit event names, by its type: the others (overage) are no plan window. */
const EVENT_WINDOWS: Partial<Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, { minutes: number; model?: string }>> = {
  five_hour: { minutes: FIVE_HOURS },
  seven_day: { minutes: WEEK },
  seven_day_opus: { minutes: WEEK, model: "Opus" },
  seven_day_sonnet: { minutes: WEEK, model: "Sonnet" },
};

/**
 * The one window a Claude Code rate-limit event tells of, from the headers of the response it came with: a personal
 * session's only source, as it asks its provider nothing of its own. `utilization` is a fraction there (above 1 past
 * the cap), `resetsAt` in seconds. Sparse: the others keep their last word (`withKeptWindows`).
 */
export function claudeEventLimits(info: SDKRateLimitInfo): PlanLimits | null {
  const kind = info.rateLimitType && EVENT_WINDOWS[info.rateLimitType];
  const w =
    kind &&
    window(
      kind.minutes,
      info.utilization === undefined ? undefined : info.utilization * 100,
      info.resetsAt === undefined ? undefined : at(info.resetsAt * 1000),
      kind.model,
    );
  const reached = info.status === "rejected";
  // A refusal without its figure still says so: the other windows keep their last word.
  return w ? { windows: [w], reached } : kind && reached ? { windows: [], reached } : null;
}

/** Codex's plan windows, from `account/rateLimits/read` or `account/rateLimits/updated`. Named by their length, never by which slot they came in. */
export function codexPlanLimits(read: Pick<GetAccountRateLimitsResponse, "rateLimits" | "ordinaryUsageAllowed">): PlanLimits {
  const snapshot = read.rateLimits;
  const codex = (w: RateLimitWindow | null) =>
    w?.windowDurationMins && window(w.windowDurationMins, w.usedPercent, w.resetsAt === null ? undefined : at(w.resetsAt * 1000));
  const windows = [codex(snapshot.primary), codex(snapshot.secondary)].filter((w): w is PlanWindow => !!w);
  return { windows, reached: snapshot.rateLimitReachedType != null || read.ordinaryUsageAllowed === false };
}

/** A sparse update (Codex's) over what was last reported: a window it leaves out keeps its last word. */
export function withKeptWindows(update: PlanLimits, previous: PlanLimits | undefined): PlanLimits {
  const kept = (previous?.windows ?? []).filter((old) => !update.windows.some((w) => w.minutes === old.minutes && w.model === old.model));
  return { ...update, windows: [...update.windows, ...kept].slice(0, MAX_PLAN_WINDOWS) };
}
