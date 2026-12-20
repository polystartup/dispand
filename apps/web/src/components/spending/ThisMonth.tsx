import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cn } from "@/lib/utils";

/** The workspace's limits and month, as `spending.workspace` reads them. */
export type WorkspaceSpending = Awaited<ReturnType<typeof api.spending.workspace>>;

/**
 * An amount by kind, as every surface shows one: "Estimated: $9.84 of $10", "Subscription use: …",
 * or, holding both, the sum, then its split. Without a limit: "Estimated cost: $0.19".
 */
export function useAmount() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return ({ estimatedMicros, subscriptionMicros, limitCents }: { estimatedMicros: number; subscriptionMicros: number; limitCents: number | null }) => {
    const values = { spent: format.money.spend(estimatedMicros + subscriptionMicros), limit: limitCents === null ? "" : format.money.limit(limitCents) };
    const kind = subscriptionMicros === 0 ? "estimated" : estimatedMicros === 0 ? "subscription" : "both";
    return {
      line: limitCents === null ? t(`month.${kind}`, values) : t(`month.${kind}Of`, values),
      split:
        kind === "both" ? t("month.split", { estimated: format.money.spend(estimatedMicros), subscription: format.money.spend(subscriptionMicros) }) : null,
    };
  };
}

/** Spend in millionths of a dollar, by kind, as the reads give it. */
export type Spend = { estimatedMicros: number; subscriptionMicros: number };

/** A Spend cell: its sum, and under it, once it holds subscription use, the split by kind. */
export function SpendAmount({ spend }: { spend: Spend }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return (
    <>
      {format.money.spend(spend.estimatedMicros + spend.subscriptionMicros)}
      {spend.subscriptionMicros > 0 && (
        <span className="block text-[12px] text-muted">
          {t("month.split", { estimated: format.money.spend(spend.estimatedMicros), subscription: format.money.spend(spend.subscriptionMicros) })}
        </span>
      )}
    </>
  );
}

/** A date as a reset or a start names it: "January 1". */
const dayMonth: Intl.DateTimeFormatOptions = { day: "numeric", month: "long" };

/** A budget's next reset as a date in its time zone, "1 January", which is named when it isn't the reader's. */
export function useResetDate() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return (at: Date, zone: string) => {
    const date = format.date(at, { ...dayMonth, timeZone: zone });
    return zone === Intl.DateTimeFormat().resolvedOptions().timeZone ? date : t("zoned", { date, zone });
  };
}

/** This month: what the workspace spent by kind, against its budget, what is left and when it resets. */
export function ThisMonth({ spending }: { spending: WorkspaceSpending }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const amount = useAmount();
  const resetDate = useResetDate();
  const { month, timeZone } = spending;
  const date = resetDate(month.end, timeZone);
  const { line, split } = amount({
    estimatedMicros: month.estimatedMicros,
    subscriptionMicros: month.subscriptionMicros,
    limitCents: month.limitMicros === null ? null : month.limitMicros / 10_000,
  });
  const monthName: Intl.DateTimeFormatOptions = { month: "long", timeZone };
  return (
    <section aria-labelledby="spending-month" className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id="spending-month" className="text-[17px] font-medium tracking-tight first-letter:uppercase">
        {format.date(month.start, monthName)}
      </h2>
      {month.since && <p className="text-[13px] text-muted">{t("month.since", { date: format.date(month.since, { ...dayMonth, timeZone }) })}</p>}
      {month.spentMicros === 0 ? (
        <p className="mt-2 text-[15px]">{t("month.nothing")}</p>
      ) : (
        <>
          <p className="mt-2 text-[20px] font-medium">{line}</p>
          {split && <p className="text-[13px]">{split}</p>}
        </>
      )}
      {month.limitMicros !== null && (
        // The words above carry the state; the bar only repeats it.
        <div aria-hidden="true" data-slot="spending-bar" className="mt-2 h-1.5 overflow-hidden rounded-full bg-active">
          {/* The same node across reads: a new total moves the bar from the previous one, the first read sets it. */}
          <div
            data-slot="spending-fill"
            className={cn(
              "h-full transition-[width] duration-[335ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              month.reached ? "bg-danger" : "bg-primary",
            )}
            style={{ width: `${Math.min(100, Math.round((month.spentMicros / Math.max(month.limitMicros, 1)) * 100))}%` }}
          />
        </div>
      )}
      <p className="mt-1 text-[13px] text-muted">
        {month.limitMicros === null
          ? t("month.noBudget")
          : month.reached
            ? t("month.reached", { date })
            : t("month.left", { left: format.money.spend(month.leftMicros ?? 0), date })}
      </p>
      <p className="mt-3 text-[12px] text-faint">{t("counted")}</p>
      {month.subscriptionMicros > 0 && <p className="mt-1 text-[12px] text-faint">{t("subscriptionUse")}</p>}
    </section>
  );
}
