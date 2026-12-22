import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cliLabels } from "../settings/parts.tsx";
import { usePlanText } from "../settings/PlanLimits.tsx";

type Mine = Awaited<ReturnType<typeof api.spending.mine>>;
export type Enrollment = Mine["enrollments"][number];
type Window = NonNullable<Enrollment["limits"]>["windows"][number];

const EXACT: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" };
const WHOLE: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };

/** "Claude Code on Workstation", or the CLI alone once the enrollment was removed. */
export function useEnrollmentName() {
  const { t } = useTranslation("spending");
  return (e: Pick<Enrollment, "harness" | "runnerName">) =>
    e.runnerName ? t("planLimits.account", { cli: cliLabels[e.harness], runner: e.runnerName }) : t("mine.removedName", { cli: cliLabels[e.harness] });
}

/** Limits: one block per subscription, each of its windows with what is left, when it resets, and an even-pace mark when a reset ahead is known. */
export function MyLimits({ enrollments }: { enrollments: Enrollment[] }) {
  const { t } = useTranslation("spending");
  const text = usePlanText();
  const name = useEnrollmentName();
  if (enrollments.length === 0) return <p className="text-[14px] text-muted">{t("mine.noSubscriptions")}</p>;
  return (
    <div className="space-y-5">
      {enrollments.map((e) => {
        const id = `mine-${e.enrollmentId}`;
        return (
          <section key={e.enrollmentId} aria-labelledby={id} className="rounded-2xl bg-surface p-5 shadow-card">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <h2 id={id} className="text-[16px] font-medium">
                {name(e)}
              </h2>
              <span className="text-[13px] text-muted">
                {t(`usage.provider.${e.provider}`)}
                {e.limits && ` · ${text.reported(e.limits)}`}
              </span>
            </div>
            {!e.live ? (
              <p className="mt-2 text-[14px] text-muted">{t("mine.removed")}</p>
            ) : (
              <>
                {e.signInNeeded && <p className="mt-2 text-[14px] text-warning">{t("mine.signInNeeded")}</p>}
                {!e.limits ? (
                  <p className="mt-2 text-[14px] text-muted">{t("mine.noReport")}</p>
                ) : (
                  <>
                    {text.reached(e.limits) && <p className="mt-2 text-[14px] text-danger">{t("planLimits.reached")}</p>}
                    {e.limits.windows.length === 0 && !text.reached(e.limits) && <p className="mt-2 text-[14px] text-muted">{t("mine.noWindows")}</p>}
                    <ul className="mt-2 divide-y divide-[var(--line)]">
                      {e.limits.windows.map((w) => (
                        <WindowRow key={`${w.minutes}:${w.model ?? ""}`} w={w} reportedAt={e.limits!.reportedAt} />
                      ))}
                    </ul>
                  </>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** One window: what is left, a bar with the even-pace mark, and when it resets; its exact times on expand. */
function WindowRow({ w, reportedAt }: { w: Window; reportedAt: string }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const text = usePlanText();
  const shown = text.window(w);
  const { now } = text;
  const left = Math.max(0, 100 - w.usedPercent);
  const ahead = w.resetsAt !== undefined && w.resetsAt > now ? w.resetsAt - now : undefined;
  // Only a reset ahead, inside the window, says how far through it we are.
  const pace = ahead !== undefined && ahead <= w.minutes * 60_000 ? (100 * ahead) / (w.minutes * 60_000) : undefined;
  const percent = (n: number) => format.number(n / 100, WHOLE);
  return (
    <li>
      <details className="group py-2">
        <summary className="grid min-h-11 cursor-pointer list-none grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[10rem_6rem_1fr_9rem]">
          <span className="text-[14px]">{shown.name}</span>
          <span className="text-right text-[14px] font-medium sm:text-left">
            {shown.percent === undefined ? <span className="font-normal text-muted">{shown.text}</span> : t("mine.left", { percent: percent(left) })}
          </span>
          <span aria-hidden className="relative col-span-2 h-2 rounded-full bg-active sm:col-span-1" data-slot="window-bar">
            {shown.percent !== undefined && <span className="absolute inset-y-0 left-0 rounded-full bg-[var(--accent)]" style={{ width: `${left}%` }} />}
            {shown.percent !== undefined && pace !== undefined && (
              <span data-slot="even-pace" className="absolute -inset-y-1 w-0.5 rounded-full bg-fg" style={{ left: `${pace}%` }} />
            )}
          </span>
          <span className="col-span-2 text-[13px] text-muted sm:col-span-1 sm:text-right">
            {shown.percent !== undefined && ahead !== undefined && t("mine.resets", { when: text.resets(w) })}
          </span>
        </summary>
        <div className="mt-1 space-y-1 text-[13px] text-muted">
          {shown.percent !== undefined && (
            <p>
              {pace === undefined
                ? t("mine.used", { percent: percent(w.usedPercent) })
                : t("mine.usedPace", { percent: percent(w.usedPercent), pace: percent(pace) })}
            </p>
          )}
          {w.resetsAt !== undefined && <p>{t("mine.resetsAt", { time: format.dateTime(w.resetsAt, EXACT) })}</p>}
          <p>{t("mine.reportedAt", { time: format.dateTime(reportedAt, EXACT) })}</p>
          <p>{t("mine.outside")}</p>
        </div>
      </details>
    </li>
  );
}
