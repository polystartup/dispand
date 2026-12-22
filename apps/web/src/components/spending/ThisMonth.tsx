import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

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
