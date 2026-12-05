import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { SpendAmount, useResetDate } from "./ThisMonth.tsx";
import { cell, SpendingSection, SpendingTable } from "./Table.tsx";
import { SeeWhatWaits, waitsSubject } from "./WhatWaits.tsx";

/** This month's reads, as `spending.month` gives them. */
export type MonthReads = Awaited<ReturnType<typeof api.spending.month>>;
type BudgetRow = MonthReads["budgets"][number];
type JobLimitRow = MonthReads["jobLimits"][number];

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** A trigger as a table names it: "New invoice, a trigger of Invoice clerk", or "Old mail (Deleted)" once it is gone. */
function useTriggerName() {
  const { t } = useTranslation("spending");
  return (row: { name: string; deleted: boolean; agentName: string | null }) =>
    row.deleted || row.agentName === null ? t("deleted", { name: row.name }) : t("triggerOf", { name: row.name, agent: row.agentName });
}

/**
 * The Budgets table: every budget at every scope, in its own period, with its state in words. A
 * manager's edit button, named for its subject, opens the budget where it lives: the workspace's
 * and Stem's below, an agent's and a trigger's on its agent's page. A deleted trigger's has none.
 * A reached one, deleted trigger's too, offers "See what waits" to every reader.
 */
export function Budgets({ budgets, timeZone, manages }: { budgets: BudgetRow[]; timeZone: string; manages: boolean }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const resetDate = useResetDate();
  const triggerName = useTriggerName();
  const reset = (row: Exclude<BudgetRow, { scope: "stem" }>) =>
    row.period === "month"
      ? resetDate(row.resetsAt, timeZone)
      : timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone
        ? t("budgets.midnight")
        : t("budgets.midnightZoned", { zone: timeZone });
  const state = (row: BudgetRow) => {
    if (row.scope === "stem") return row.heldPeople ? t(`budgets.stemReached_${row.period}`, { count: row.heldPeople }) : t("budgets.stemUnder");
    if (row.limitMicros === null) return "";
    if (!row.reached) return t("budgets.under");
    if (!row.reachedAt) return t("budgets.reached", { reset: reset(row) });
    // A day's budget was reached today; a month's, on a day of it.
    const time =
      row.period === "day" ? format.time(row.reachedAt) : format.dateTime(row.reachedAt, { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
    return t("budgets.reachedAt", { time, reset: reset(row) });
  };
  const subject = (row: BudgetRow) =>
    row.scope === "workspace" ? t("budgets.workspace") : row.scope === "stem" ? t("budgets.stem") : row.scope === "agent" ? row.name : triggerName(row);
  const edit = (row: BudgetRow) => {
    const link = (label: string, to: ReactElement) => (
      <Button asChild variant="outline" size="sm" aria-label={label}>
        {to}
      </Button>
    );
    if (row.scope === "workspace") return link(t("budgets.editWorkspace"), <a href="#spending-budget">{t("budgets.edit")}</a>);
    if (row.scope === "stem") return link(t("budgets.editStem"), <a href="#spending-stem">{t("budgets.edit")}</a>);
    const agentId = row.scope === "agent" ? row.agentId : row.deleted ? null : row.agentId;
    if (agentId === null) return null;
    return link(
      t("budgets.editOf", { name: row.name }),
      <Link to="/settings/agents/$id" params={{ id: agentId }} search={{ tab: row.scope === "agent" ? "settings" : "triggers" }}>
        {t("budgets.edit")}
      </Link>,
    );
  };
  return (
    <SpendingSection id="spending-budgets" title={t("budgets.title")}>
      <SpendingTable
        labelledBy="spending-budgets"
        head={[
          t("budgets.subject"),
          t("budgets.period"),
          t("spend"),
          t("budgets.limit"),
          t("budgets.state"),
          ...(manages ? [{ hidden: t("budgets.change") }] : []),
        ]}
      >
        {budgets.map((row) => (
          <tr key={row.scope === "agent" ? row.agentId : row.scope === "trigger" ? row.triggerId : row.scope}>
            <th scope="row" className={`${cell} font-normal`}>
              {subject(row)}
            </th>
            <td className={cell}>{t(`budgets.${row.period}`)}</td>
            <td className={cell}>{row.scope === "stem" ? "—" : <SpendAmount spend={row.spend} />}</td>
            <td className={cell}>
              {row.scope === "stem"
                ? format.money.limit(row.limitCents)
                : row.limitMicros === null
                  ? t("budgets.none")
                  : format.money.limit(row.limitMicros / MICROS_PER_CENT)}
            </td>
            <td className={cell}>
              {state(row)}
              {row.scope !== "stem" && row.reached && (
                <SeeWhatWaits
                  manages={manages}
                  budgets={[
                    {
                      subject: waitsSubject(row.scope, row.scope === "agent" ? row.agentId : row.scope === "trigger" ? row.triggerId : null),
                      period: row.period,
                      // Its name, not its state, which a stop may change while the sheet is open.
                      about: subject(row),
                    },
                  ]}
                  label={row.scope === "workspace" ? t("waits.seeWorkspace") : t("waits.seeOf", { name: row.name })}
                  className="mt-1 flex"
                />
              )}
            </td>
            {manages && <td className={cell}>{edit(row)}</td>}
          </tr>
        ))}
      </SpendingTable>
    </SpendingSection>
  );
}

/** The Limits per Job table: the workspace's default, each agent's and trigger's own, and the Jobs paused at each now. */
export function JobLimits({ limits }: { limits: JobLimitRow[] }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const triggerName = useTriggerName();
  return (
    <SpendingSection id="spending-job-limits" title={t("jobLimits.title")}>
      <SpendingTable labelledBy="spending-job-limits" head={[t("jobLimits.subject"), t("jobLimits.limit"), t("jobLimits.paused")]}>
        {limits.map((row) => (
          <tr key={row.scope === "agent" ? row.agentId : row.scope === "trigger" ? row.triggerId : row.scope}>
            <th scope="row" className={`${cell} font-normal`}>
              {row.scope === "workspace" ? t("jobLimits.workspace") : row.scope === "agent" ? row.name : triggerName(row)}
            </th>
            <td className={cell}>{format.money.limit(row.cents)}</td>
            <td className={cell}>{format.number(row.paused)}</td>
          </tr>
        ))}
      </SpendingTable>
    </SpendingSection>
  );
}
