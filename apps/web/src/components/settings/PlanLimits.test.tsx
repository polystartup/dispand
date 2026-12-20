// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { runnerRow } from "../../test/fixtures.ts";
import { PlanLimitsLine, type PlanReport } from "./PlanLimits.tsx";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const HOUR = 3_600_000;
const time = (ms: number) => new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(ms);
const dated = (ms: number) =>
  new Intl.DateTimeFormat("en", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(ms);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function line(report?: PlanReport) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const runner = { ...runnerRow(), planLimits: report ? { "claude-code": report } : {} };
  return render(<PlanLimitsLine runner={runner} kind="claude-code" />).container;
}

test("a plan's windows: each one's use and reset, nothing on its age while fresh", () => {
  line({
    windows: [
      { minutes: 300, usedPercent: 82, resetsAt: NOW + 3 * HOUR },
      { minutes: 10080, usedPercent: 24, resetsAt: NOW + 5 * 24 * HOUR, model: "Opus" },
    ],
    reached: false,
    reportedAt: new Date(NOW - 60_000).toISOString(),
  });
  expect(screen.getByText(/^Plan:/).textContent).toBe(
    `Plan: 5-hour 82% used, resets in 3 hours · Weekly · Opus 24% used, resets ${dated(NOW + 5 * 24 * HOUR)}`,
  );
});

test("a limit reached says so first; a reset since the report replaces the old percent; an old report says its age", () => {
  line({
    windows: [{ minutes: 300, usedPercent: 100, resetsAt: NOW - HOUR }],
    reached: true,
    reportedAt: new Date(NOW - 2 * HOUR).toISOString(),
  });
  expect(screen.getByText("Limit reached ·", { exact: false })).toBeTruthy();
  expect(screen.getByText(/^Plan:/).textContent).toBe(`Plan: Limit reached · 5-hour reset at ${time(NOW - HOUR)} · updated 2 hours ago`);
});

test("no report (a key login, or no run yet) shows nothing", () => {
  expect(line().textContent).toBe("");
});
