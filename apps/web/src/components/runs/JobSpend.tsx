import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useChosen } from "../questions/NoticeItem.tsx";
import { useResetDate } from "../spending/ThisMonth.tsx";
import { SeeWhatWaits, waitsSubject } from "../spending/WhatWaits.tsx";

/** A Job's spend and what holds it, as `spending.job` reads them. */
export type JobSpending = Awaited<ReturnType<typeof api.spending.job>>;
export type Hold = JobSpending["holds"][number];
type Budget = Extract<Hold, { period: string }>;
/** A budget the reader is told of, with its amount and reset; not a limit per Job. */
export const isBudget = (h: Hold): h is Budget => "period" in h;

/** When a budget resets, as its goes-on line says it: "at midnight" for a day, "on 1 January" for a month, its time zone named when it isn't the reader's. */
function useResetWords() {
  const { t } = useTranslation("runs");
  const resetDate = useResetDate();
  return (hold: Budget, zone: string) =>
    hold.period === "month"
      ? t("reset.on", { date: resetDate(hold.resetsAt, zone) })
      : zone === Intl.DateTimeFormat().resolvedOptions().timeZone
        ? t("reset.midnight")
        : t("reset.midnightZoned", { zone });
}

/**
 * What holds work, as lines: one "Paused: …" line per limit (a budget not spent yet says the next call needs more than is left), then, unless a call needs more than a
 * whole budget (its line says so), `goesOn` with when (`reset`, the latest of the budgets holding it)
 * or, held only at its limit per Job, with none; and what a person answered that budget's Inbox item,
 * in the item's own words (`questions:budget.chose`).
 */
export function useHoldLines() {
  const { t } = useTranslation(["runs", "questions"]);
  const format = useFormat();
  const resetWords = useResetWords();
  const chosen = useChosen();
  const line = (h: Hold) => {
    if (h.scope === "jobLimit") return t("pausedLine.jobLimit", { amount: format.money.limit(h.cents) });
    if (h.never) return t(`pausedBy.never.${h.scope}_${h.period}`, { agent: h.name ?? "", trigger: h.name ?? "" });
    if (h.short) return t(`pausedShort.${h.scope}_${h.period}`, { name: h.name ?? "", amount: format.money.limit(h.cents) });
    return t(`pausedLine.${h.scope}_${h.period}`, { name: h.name ?? "", amount: format.money.limit(h.cents) });
  };
  return (holds: Hold[], zone: string) => {
    const budgets = holds.filter(isBudget);
    const last = budgets.reduce<(typeof budgets)[number] | null>((a, b) => (!a || b.resetsAt > a.resetsAt ? b : a), null);
    return {
      lines: holds.map(line),
      goesOn: budgets.some((b) => b.never)
        ? null
        : last
          ? { reset: resetWords(last, zone), said: last.chosen ? chosen(last.chosen) : null }
          : { reset: null, said: null },
    };
  };
}

/** When held work goes on, in `what`'s words: a manager's, else a member's, then what a person chose about it. */
export function useGoesOn() {
  const { t } = useTranslation(["runs", "chat"]);
  return (
    what: "runs:goesOn" | "runs:goesOnStep" | "chat:budgetPaused",
    goesOn: NonNullable<ReturnType<ReturnType<typeof useHoldLines>>["goesOn"]>,
    manages: boolean,
  ) => {
    const { reset, said } = goesOn;
    if (!reset) return what === "chat:budgetPaused" ? null : t(`${what}.jobLimit`);
    if (manages) return t(`${what}.manager`, { reset });
    return [t(`${what}.member`, { reset }), said].filter(Boolean).join(" ");
  };
}

/**
 * A step's or a Job's hold, and when it goes on, in a manager's or a member's words (`goesOn.*` or
 * `goesOnStep.*`); then "See what waits", on every budget holding it: it leads to what waits, not to
 * raising a budget.
 */
export function HoldLines({
  holds,
  zone,
  manages,
  what,
  unpriced = false,
  live = false,
}: {
  holds: Hold[];
  zone: string;
  manages: boolean;
  what: "goesOn" | "goesOnStep";
  /** Its held call's model has no price set, on a cloud harness or a CLI's. */ unpriced?: JobSpending["unpriced"];
  /** Its lines, not the button, are a status that says when they change. */ live?: boolean;
}) {
  const { lines, goesOn } = useHoldLines()(holds, zone);
  const goesOnText = useGoesOn();
  const budgets = holds.flatMap((h, i) => (!isBudget(h) ? [] : [{ subject: waitsSubject(h.scope, h.id), period: h.period, about: lines[i] ?? "" }]));
  return (
    <>
      <div role={live ? "status" : undefined}>
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {goesOn && <p className="mt-1 text-muted">{goesOnText(`runs:${what}`, goesOn, manages)}</p>}
        {unpriced && <Unpriced unpriced={unpriced} manages={manages} />}
      </div>
      <SeeWhatWaits budgets={budgets} manages={manages} className="mt-2 w-full sm:w-auto" />
    </>
  );
}

/**
 * Held work whose call is on a model with no price set: it counts at the highest listed rate. On a
 * cloud harness, a manager gets the way to its price on Settings › Spending (setting one, or saying
 * the endpoint doesn't charge, lets the work go on), and a member is told to ask one; a CLI's prices
 * come from the list alone, which no one sets there.
 */
export function Unpriced({ unpriced, manages }: { unpriced: Exclude<JobSpending["unpriced"], false>; manages: boolean }) {
  const { t } = useTranslation("runs");
  return (
    <p className="mt-1">
      {t("unpriced.why")}
      {unpriced === "cloud" && " "}
      {unpriced === "cloud" &&
        (manages ? (
          <Link to="/settings/spending" hash="spending-prices" className="font-medium text-accent underline underline-offset-2">
            {t("unpriced.setIt")}
          </Link>
        ) : (
          t("unpriced.ask")
        ))}
    </p>
  );
}

/**
 * The Job's header lines about spend: one "Paused: …" line per limit holding it and when it goes on
 * (a manager's or a member's wording; none once a call needs more than a whole budget, which its line
 * says), then its cost by kind against its limit per Job, the models that answered, and "Included in your
 * subscription" (or its subscriber's). Subscription use is explained once, here, for the whole page.
 */
export function JobSpend({ spending, manages, holdsOnSteps = false }: { spending: JobSpending; manages: boolean; holdsOnSteps?: boolean }) {
  const { t } = useTranslation(["runs", "spending"]);
  const format = useFormat();
  const { spend, limitCents, holds } = spending;
  const kind = spend.subscriptionMicros === 0 ? "estimated" : spend.estimatedMicros === 0 ? "subscription" : "both";
  const values = {
    spent: format.money.spend(spend.estimatedMicros + spend.subscriptionMicros),
    limit: limitCents === null ? "" : format.money.limit(limitCents),
  };
  const spent = spend.estimatedMicros + spend.subscriptionMicros > 0;
  const models = [...new Set(spending.models.map((m) => m.model))];
  return (
    <>
      {/* A workflow run tells them on each paused step instead. */}
      {holds.length > 0 && !holdsOnSteps && (
        <div className="mt-3 rounded-xl bg-surface px-4 py-3 text-[14px] shadow-card">
          <HoldLines holds={holds} zone={spending.timeZone} manages={manages} what="goesOn" unpriced={spending.unpriced} />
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
      {models.length > 0 && <p className="mt-2 break-words text-[14px]">{t("model", { count: models.length, models: models.join(", ") })}</p>}
    </>
  );
}
