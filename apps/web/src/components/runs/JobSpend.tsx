import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useResetDate } from "../spending/ThisMonth.tsx";

/** A Job's spend and what holds it, as `spending.job` reads them. */
export type JobSpending = Awaited<ReturnType<typeof api.spending.job>>;
type Hold = JobSpending["holds"][number];

/** When a budget resets, as its goes-on line says it: "at midnight" for a day, "on 1 January" for a month, its time zone named when it isn't the reader's. */
function useResetWords() {
  const { t } = useTranslation("runs");
  const resetDate = useResetDate();
  return (hold: Extract<Hold, { period: string }>, zone: string) =>
    hold.period === "month"
      ? t("reset.on", { date: resetDate(hold.resetsAt, zone) })
      : zone === Intl.DateTimeFormat().resolvedOptions().timeZone
        ? t("reset.midnight")
        : t("reset.midnightZoned", { zone });
}

/**
 * The Job's header lines about spend: one "Paused: …" line per limit holding it and when it goes on
 * (a manager's or a member's wording; none once a call needs more than a whole budget, which its line
 * says), then its cost by kind against its limit per Job, and "Included in your subscription" (or its
 * subscriber's). Subscription use is explained once, here, for the whole page.
 */
export function JobSpend({ spending, manages }: { spending: JobSpending; manages: boolean }) {
  const { t } = useTranslation(["runs", "spending"]);
  const format = useFormat();
  const resetWords = useResetWords();
  const resetDate = useResetDate();
  const { spend, limitCents, holds } = spending;
  // To a member, whom the budget's Inbox item went to, and whether they chose to wait; with none, any manager.
  const goesOn = (b: Extract<Hold, { period: string }>) => {
    const reset = resetWords(b, spending.timeZone);
    if (manages) return t("goesOn.manager", { reset });
    if (!b.told?.name) return t("goesOn.member", { reset });
    const until = b.period === "month" ? t("until.date", { date: resetDate(b.resetsAt, spending.timeZone) }) : t("until.midnight");
    return t(b.told.waited ? "goesOn.memberWaited" : "goesOn.memberTold", { reset, person: b.told.name, until });
  };
  const budgets = holds.filter((h): h is Extract<Hold, { period: string }> => h.scope !== "jobLimit");
  const never = budgets.some((b) => b.never);
  // It goes on once the last budget holding it resets.
  const last = budgets.reduce<(typeof budgets)[number] | null>((a, b) => (!a || b.resetsAt > a.resetsAt ? b : a), null);
  const kind = spend.subscriptionMicros === 0 ? "estimated" : spend.estimatedMicros === 0 ? "subscription" : "both";
  const values = {
    spent: format.money.spend(spend.estimatedMicros + spend.subscriptionMicros),
    limit: limitCents === null ? "" : format.money.limit(limitCents),
  };
  const spent = spend.estimatedMicros + spend.subscriptionMicros > 0;
  return (
    <>
      {holds.length > 0 && (
        <div className="mt-3 rounded-xl bg-surface px-4 py-3 text-[14px] shadow-card">
          {holds.map((h) => (
            <p key={JSON.stringify(h)}>
              {h.scope === "jobLimit"
                ? t("pausedLine.jobLimit", { amount: format.money.limit(h.cents) })
                : h.never
                  ? t(`pausedBy.never.${h.scope}_${h.period}`, { agent: h.name ?? "", trigger: h.name ?? "" })
                  : t(`pausedLine.${h.scope}_${h.period}`, { name: h.name ?? "", amount: format.money.limit(h.cents) })}
            </p>
          ))}
          {!never && <p className="mt-1 text-muted">{last ? goesOn(last) : t("goesOn.jobLimit")}</p>}
        </div>
      )}
      {spending.subscription && (
        <p className="mt-2 text-[14px] text-muted">
          {spending.subscription.yours ? t("cost.yourSubscription") : t("cost.theirSubscription", { person: spending.subscription.name ?? t("formerMember") })}
        </p>
      )}
      {(spent || limitCents !== null) && (
        <div className="mt-2 text-[14px]">
          <p>{limitCents === null ? t(`spending:month.${kind}`, values) : t(`cost.${kind}Of`, values)}</p>
          {kind === "both" && (
            <p className="text-[13px] text-muted">
              {t("spending:month.split", { estimated: format.money.spend(spend.estimatedMicros), subscription: format.money.spend(spend.subscriptionMicros) })}
            </p>
          )}
          {spend.subscriptionMicros > 0 && <p className="mt-1 text-[12px] text-faint">{t("spending:subscriptionUse")}</p>}
        </div>
      )}
    </>
  );
}
