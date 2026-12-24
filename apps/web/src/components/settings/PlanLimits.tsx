import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import type { Runner } from "./HarnessSheet.tsx";

export type CliKind = "claude-code" | "codex";
export type PlanReport = NonNullable<Runner["planLimits"][CliKind]>;
type PlanWindow = PlanReport["windows"][number];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Past this, a report says how old it is wherever it shows. */
export const OLD_REPORT_MS = HOUR;

/** A window's name: "5-hour", "Weekly · Opus". */
export function useWindowName() {
  const { t } = useTranslation("harnesses");
  return (w: Pick<PlanWindow, "minutes" | "model">) => {
    const length =
      w.minutes === 300
        ? t("planLimits.fiveHour")
        : w.minutes === 10_080
          ? t("planLimits.weekly")
          : w.minutes % 1440 === 0
            ? t("planLimits.days", { count: w.minutes / 1440 })
            : w.minutes % 60 === 0
              ? t("planLimits.hours", { count: w.minutes / 60 })
              : t("planLimits.minutes", { count: w.minutes });
    return w.model ? t("planLimits.ofModel", { window: length, model: w.model }) : length;
  };
}

/**
 * A plan's windows in words: each one's name ("5-hour", "Weekly · Opus"), how much is used and when it resets ("in 3
 * hours", "Fri 25 Dec, 23:00"). A window whose reset passed since the report says so instead of its old percent.
 */
export function usePlanText() {
  const { t } = useTranslation("harnesses");
  const format = useFormat();
  // Resets and ages are told from now, which moves on each minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const relative = (ms: number) => {
    const minutes = Math.round(ms / 60_000);
    if (Math.abs(minutes) < 60) return format.relative(minutes, "minute");
    if (Math.abs(ms) < DAY) return format.relative(Math.round(ms / HOUR), "hour");
    return format.relative(Math.round(ms / DAY), "day");
  };
  const name = useWindowName();
  /** When `w` resets: relative within a day, else its date and time; undefined when the CLI didn't say. */
  const resets = (w: PlanWindow) => {
    if (w.resetsAt === undefined) return undefined;
    const left = w.resetsAt - now;
    return left < DAY ? relative(left) : format.dateTime(w.resetsAt, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  };
  const window = (w: PlanWindow) => {
    const percent = format.number(w.usedPercent / 100, { style: "percent", maximumFractionDigits: 0 });
    if (w.resetsAt !== undefined && w.resetsAt <= now)
      return { name: name(w), percent: undefined, text: t("planLimits.wasReset", { time: format.time(w.resetsAt) }) };
    const when = resets(w);
    return { name: name(w), percent, text: when ? t("planLimits.usedResets", { percent, when }) : t("planLimits.used", { percent }) };
  };
  /** How long ago `report` came. */
  const reported = (report: PlanReport) => t("planLimits.asOf", { when: relative(Date.parse(report.reportedAt) - now) });
  /** The same, once that is past `OLD_REPORT_MS`. */
  const age = (report: PlanReport) => (now - Date.parse(report.reportedAt) > OLD_REPORT_MS ? reported(report) : undefined);
  /** Whether the CLI still refuses work: its last turn was refused, and not every full window (any window, when none shows full) has reset since. */
  const reached = (report: PlanReport) => {
    const passed = (w: PlanReport["windows"][number]) => w.resetsAt !== undefined && w.resetsAt <= now;
    const full = report.windows.filter((w) => w.usedPercent >= 100);
    return report.reached && (full.length > 0 ? !full.every(passed) : !report.windows.some(passed));
  };
  return { window, reached, age, reported, resets, name, relative, now };
}

/** Under a CLI harness: its plan's windows, as its runner last reported them for that CLI. Nothing for a key login or before a report. */
export function PlanLimitsLine({ runner, kind }: { runner?: Runner; kind: CliKind }) {
  const { t } = useTranslation("harnesses");
  const text = usePlanText();
  const report = runner?.planLimits[kind];
  if (!report || (report.windows.length === 0 && !text.reached(report))) return null;
  const reached = text.reached(report);
  // Only the parts there are, so no separator stands alone (a refusal without windows, a fresh report).
  const parts = [
    ...report.windows.map((w) => {
      const shown = text.window(w);
      return `${shown.name} ${shown.text}`;
    }),
    text.age(report),
  ].filter((part) => part !== undefined);
  return (
    <p className="px-5 pb-4 text-[13px] text-muted">
      {t("planLimits.label")} {reached && <span className="font-medium text-danger">{t("planLimits.reached")}</span>}
      {reached && parts.length > 0 && " · "}
      {parts.join(" · ")}
    </p>
  );
}
