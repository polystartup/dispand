import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cliLabels } from "../settings/parts.tsx";
import { usePlanText } from "../settings/PlanLimits.tsx";

type Mine = Awaited<ReturnType<typeof api.spending.mine>>;
export type Enrollment = Mine["enrollments"][number];
type Vars = { enrollmentId: string; window: string; percent: number | null };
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
  const client = useQueryClient();
  const [said, setSaid] = useState("");
  const save = useMutation({
    mutationFn: (v: Vars) => api.spending.setPlanLimit(v),
    // Clearing first makes a repeated result a change the live region announces.
    onMutate: () => setSaid(""),
    // Pending until Your usage is read again, so the select shows the saved share, not the old one.
    onSuccess: async (_, v) => {
      setSaid(t(v.percent === null ? "mine.limit.removed" : "mine.limit.saved"));
      await client.invalidateQueries({ queryKey: orpc.spending.mine.key() });
    },
    onError: () => setSaid(t("mine.limit.failed")),
  });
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
                        <WindowRow key={`${w.minutes}:${w.model ?? ""}`} w={w} enrollmentId={e.enrollmentId} cap={e.caps[windowKey(w)]} save={save} />
                      ))}
                    </ul>
                  </>
                )}
              </>
            )}
          </section>
        );
      })}
      {enrollments.some((e) => e.live && e.limits) && <p className="text-[13px] text-muted">{t("mine.limit.note")}</p>}
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {said}
      </p>
    </div>
  );
}

/** What a limit is set on: the window's length, and its model for one model's own; as the server keys it (`windowKey`). */
const windowKey = (w: Pick<Window, "minutes" | "model">) => (w.model === undefined ? String(w.minutes) : `${w.minutes}:${w.model}`);
const SHARES = [50, 60, 70, 80, 90];

/** One window: what is left, a bar with the even-pace mark, and when it resets; on expand its exact times, its own report's included. */
function WindowRow({
  w,
  enrollmentId,
  cap,
  save,
}: {
  w: Window;
  enrollmentId: string;
  cap: number | undefined;
  save: { mutate: (v: Vars) => void; isPending: boolean; variables: Vars | undefined };
}) {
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
  const noReset = w.resetsAt === undefined;
  // While a save is pending the select keeps the pick, not the share still saved.
  const pending = save.isPending && save.variables?.enrollmentId === enrollmentId && save.variables.window === windowKey(w) ? save.variables : undefined;
  const shownShare = pending ? pending.percent : (cap ?? null);
  const past = cap !== undefined && w.resetsAt !== undefined && w.resetsAt > now && w.usedPercent >= cap;
  return (
    <li>
      <details className="group py-2">
        <summary className="grid min-h-11 cursor-pointer list-none grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[10rem_6rem_1fr_9rem]">
          <span className="text-[14px]">{shown.name}</span>
          <span className="text-right text-[14px] font-medium sm:text-left">
            {shown.percent === undefined ? <span className="font-normal text-muted">{shown.text}</span> : t("mine.left", { percent: percent(left) })}
          </span>
          <span className="relative col-span-2 h-2 rounded-full bg-active sm:col-span-1" data-slot="window-bar">
            {shown.percent !== undefined && (
              <span aria-hidden className="absolute inset-y-0 left-0 rounded-full bg-[var(--accent)]" style={{ width: `${left}%` }} />
            )}
            {/* One mark: the limit where the row has one (taller and wider than the pace mark), else the even pace. */}
            {shown.percent !== undefined && cap !== undefined ? (
              <span
                role="img"
                aria-label={t("mine.limit.mark", { percent: percent(cap) })}
                data-slot="limit-mark"
                className="absolute -inset-y-2 w-1 -translate-x-1/2 rounded-sm bg-fg"
                style={{ left: `${100 - cap}%` }}
              />
            ) : (
              shown.percent !== undefined &&
              pace !== undefined && (
                <span aria-hidden data-slot="even-pace" className="absolute -inset-y-1 w-0.5 rounded-full bg-fg" style={{ left: `${pace}%` }} />
              )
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
          <p>{t("mine.reportedAt", { time: format.dateTime(w.reportedAt, EXACT) })}</p>
          <p>{t("mine.outside")}</p>
        </div>
      </details>
      <div className="flex flex-col gap-1 pb-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
        <label htmlFor={`limit-${enrollmentId}-${windowKey(w)}`} className="text-[13px] text-muted">
          {t("mine.limit.label")}
        </label>
        <select
          id={`limit-${enrollmentId}-${windowKey(w)}`}
          aria-label={t("mine.limit.name", { window: shown.name })}
          disabled={noReset && cap === undefined}
          value={shownShare === null ? "" : String(shownShare)}
          onChange={(e) => save.mutate({ enrollmentId, window: windowKey(w), percent: e.target.value === "" ? null : Number(e.target.value) })}
          className="min-h-11 rounded-lg border border-[var(--line)] bg-surface px-3 text-[14px] sm:w-32"
        >
          <option value="">{t("mine.limit.off")}</option>
          {[...new Set([...SHARES, ...(cap === undefined ? [] : [cap])])]
            .sort((a, b) => a - b)
            .map((n) => (
              <option key={n} value={n}>
                {t("mine.limit.option", { percent: percent(n) })}
              </option>
            ))}
        </select>
        {past && <span className="text-[13px] font-medium text-danger">{t("mine.limit.past", { reset: format.dateTime(w.resetsAt!, EXACT) })}</span>}
        {noReset && <span className="text-[13px] text-muted">{t("mine.limit.noReset")}</span>}
      </div>
    </li>
  );
}
