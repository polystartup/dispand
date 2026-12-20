import { PlanLimits } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { claudePlanLimits, codexPlanLimits } from "./plan-limits.ts";

test("Claude's windows: lengths by name, percents as given, unknown windows left out, nothing else of the answer", () => {
  const limits = claudePlanLimits(
    {
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 24, utilization_precise: 23.4, resets_at: "2026-12-25T22:00:00+00:00" },
        seven_day_opus: { utilization: null, resets_at: null },
        model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-12-25T22:00:00+00:00" }],
        // Not on the allowlist: never sent.
        extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
      } as never,
    },
    false,
  );
  expect(limits).toEqual({
    windows: [
      { minutes: 10080, usedPercent: 24, resetsAt: Date.parse("2026-12-25T22:00:00Z") },
      { minutes: 10080, usedPercent: 0, resetsAt: Date.parse("2026-12-25T22:00:00Z"), model: "Fable" },
    ],
    reached: false,
  });
  expect(PlanLimits.parse(limits)).toEqual(limits);
});

test("a Claude login without plan limits (a key) reports none", () => {
  expect(claudePlanLimits({ rate_limits_available: false, rate_limits: null }, false)).toBeNull();
});

test("Codex's windows are named by their length, not their slot, and a refusal marks the limit reached", () => {
  const snapshot = {
    limitId: "codex",
    primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1798324246 },
    secondary: null,
    rateLimitReachedType: null,
  };
  expect(codexPlanLimits({ ordinaryUsageAllowed: true, rateLimits: snapshot as never })).toEqual({
    windows: [{ minutes: 10080, usedPercent: 12, resetsAt: 1798324246000 }],
    reached: false,
  });
  expect(codexPlanLimits({ ordinaryUsageAllowed: false, rateLimits: snapshot as never }).reached).toBe(true);
  expect(
    codexPlanLimits({
      ordinaryUsageAllowed: null,
      rateLimits: { ...snapshot, primary: { usedPercent: 140, windowDurationMins: 300, resetsAt: null }, rateLimitReachedType: "rate_limit_reached" } as never,
    }),
  ).toEqual({ windows: [{ minutes: 300, usedPercent: 100 }], reached: true });
});

test("a sparse Codex update keeps the windows it leaves out", () => {
  const both = codexPlanLimits({
    ordinaryUsageAllowed: true,
    rateLimits: {
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: null },
      rateLimitReachedType: null,
    } as never,
  });
  const update = { primary: { usedPercent: 45, windowDurationMins: 300, resetsAt: null }, secondary: null, rateLimitReachedType: null };
  expect(codexPlanLimits({ ordinaryUsageAllowed: null, rateLimits: update as never }, both).windows).toEqual([
    { minutes: 300, usedPercent: 45 },
    { minutes: 10080, usedPercent: 10 },
  ]);
});
