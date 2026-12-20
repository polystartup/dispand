import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { Budgets, JobLimits } from "../components/spending/BudgetTables.tsx";
import { ByAgent, ByModel } from "../components/spending/Breakdowns.tsx";
import { PlanLimits } from "../components/spending/PlanLimits.tsx";
import { Prices } from "../components/spending/Prices.tsx";
import { ThisMonth } from "../components/spending/ThisMonth.tsx";
import { ThisWorkspace, TimeZoneAsk } from "../components/spending/ThisWorkspace.tsx";
import { orpc } from "../lib/api.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app/settings/spending")({ component: Spending });

/** Settings › Spending: what the workspace spends, and its limits. Every member reads it; its managers change it. */
function Spending() {
  const { t } = useTranslation("spending");
  const { current } = useWorkspaces();
  const spending = useQuery(orpc.spending.workspace.queryOptions());
  const month = useQuery(orpc.spending.month.queryOptions());
  const prices = useQuery(orpc.spending.prices.queryOptions());
  const manages = current !== undefined && current.role !== "member";
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {spending.error && !spending.data && (
        <p role="alert" className="text-[14px] text-danger">
          {t("failed")}
        </p>
      )}
      {spending.data && (
        <div className="space-y-6">
          {manages && !spending.data.timeZoneSet && <TimeZoneAsk />}
          <ThisMonth spending={spending.data} />
          {((month.error && !month.data) || (prices.error && !prices.data)) && (
            <p role="alert" className="text-[14px] text-danger">
              {t("partFailed")}
            </p>
          )}
          {month.data && (
            <>
              <ByAgent month={month.data} />
              <ByModel byModel={month.data.byModel} prices={prices.data ?? []} />
              <Budgets budgets={month.data.budgets} timeZone={spending.data.timeZone} manages={manages} />
              <JobLimits limits={month.data.jobLimits} />
            </>
          )}
          <PlanLimits />
          <ThisWorkspace spending={spending.data} manages={manages} />
          {prices.data && <Prices prices={prices.data} manages={manages} />}
        </div>
      )}
    </>
  );
}
