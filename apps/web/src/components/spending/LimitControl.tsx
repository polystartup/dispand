import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import type { PlanReport } from "../settings/PlanLimits.tsx";

// A limit on one plan window, as Your usage sets a person's own and Settings › Spending a runner's login's.

type Window = Pick<PlanReport["windows"][number], "minutes" | "model" | "resetsAt" | "usedPercent">;

export const EXACT: Intl.DateTimeFormatOptions = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
};
export const WHOLE: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };
const SHARES = [50, 60, 70, 80, 90];

/** What a limit is set on: the window's length, and its model for one model's own; as the server keys it (`windowKey`). */
export const windowKey = (w: Pick<Window, "minutes" | "model">) => (w.model === undefined ? String(w.minutes) : `${w.minutes}:${w.model}`);

/** Whether `w` is at or past `cap`, its reset still ahead at `now`. */
export const isPast = (w: Window, cap: number | undefined, now: number) =>
  cap !== undefined && w.resetsAt !== undefined && w.resetsAt > now && w.usedPercent >= cap;

/**
 * Saves a limit, then reads `key` again; `status` is the live region that says how it went.
 * `pick(match)`: the latest pick still saving for the window `match` accepts, so one window keeps its pick while another saves.
 */
export function useLimitSave<V extends { percent: number | null }>(mutationFn: (v: V) => Promise<unknown>, key: readonly unknown[]) {
  const { t } = useTranslation("spending");
  const client = useQueryClient();
  const [said, setSaid] = useState("");
  const mutationKey = [...key, "limit"];
  const saving = useMutationState({ filters: { mutationKey, status: "pending" }, select: (m) => m.state.variables as V });
  const save = useMutation({
    mutationKey,
    mutationFn,
    // Clearing first makes a repeated result a change the live region announces.
    onMutate: () => setSaid(""),
    // Pending until the limits are read again, so the select shows the saved share, not the old one.
    onSuccess: async (_, v) => {
      setSaid(t(v.percent === null ? "mine.limit.removed" : "mine.limit.saved"));
      await client.invalidateQueries({ queryKey: key });
    },
    onError: () => setSaid(t("mine.limit.failed")),
  });
  const status = (
    <p role="status" className="text-[13px] text-muted empty:hidden">
      {said}
    </p>
  );
  const pick = (match: (v: V) => boolean) => saving.findLast(match);
  return { save, status, pick };
}

/** A window's bar, `fill` percent of it, with one mark: its limit `cap` at `at` percent (taller and wider than the pace mark), else `pace`. */
export function WindowBar({ fill, cap, at, pace, className = "" }: { fill?: number; cap?: number; at?: number; pace?: number; className?: string }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return (
    <span className={`relative h-2 rounded-full bg-active ${className}`} data-slot="window-bar">
      {fill !== undefined && <span aria-hidden className="absolute inset-y-0 left-0 rounded-full bg-[var(--accent)]" style={{ width: `${fill}%` }} />}
      {fill !== undefined && cap !== undefined ? (
        <span
          role="img"
          aria-label={t("mine.limit.mark", { percent: format.number(cap / 100, WHOLE) })}
          data-slot="limit-mark"
          className="absolute -inset-y-2 w-1 -translate-x-1/2 rounded-sm bg-fg"
          style={{ left: `${at}%` }}
        />
      ) : (
        fill !== undefined &&
        pace !== undefined && <span aria-hidden data-slot="even-pace" className="absolute -inset-y-1 w-0.5 rounded-full bg-fg" style={{ left: `${pace}%` }} />
      )}
    </span>
  );
}

/** "Dispand stops at": the share of `w`, named `name`, picked in a select; `pending`: the pick being saved. `past`: what to say once it is reached. */
export function LimitSelect({
  id,
  w,
  name,
  cap,
  pending,
  onPick,
  past,
}: {
  id: string;
  w: Window;
  name: string;
  cap: number | undefined;
  pending: { percent: number | null } | undefined;
  onPick: (percent: number | null) => void;
  past: ReactNode;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const noReset = w.resetsAt === undefined;
  // While a save is pending the select keeps the pick, not the share still saved.
  const shown = pending ? pending.percent : (cap ?? null);
  return (
    <div className="flex flex-col gap-1 pb-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
      <label htmlFor={id} className="text-[13px] text-muted">
        {t("mine.limit.label")}
      </label>
      <select
        id={id}
        aria-label={t("mine.limit.name", { window: name })}
        disabled={noReset && cap === undefined}
        value={shown === null ? "" : String(shown)}
        onChange={(e) => onPick(e.target.value === "" ? null : Number(e.target.value))}
        className="min-h-11 rounded-lg border border-[var(--line)] bg-surface px-3 text-[14px] sm:w-32"
      >
        <option value="">{t("mine.limit.off")}</option>
        {[...new Set([...SHARES, ...(cap === undefined ? [] : [cap])])]
          .sort((a, b) => a - b)
          .map((n) => (
            <option key={n} value={n}>
              {t("mine.limit.option", { percent: format.number(n / 100, WHOLE) })}
            </option>
          ))}
      </select>
      {past && <span className="text-[13px] font-medium text-danger">{past}</span>}
      {noReset && <span className="text-[13px] text-muted">{t("mine.limit.noReset")}</span>}
    </div>
  );
}
