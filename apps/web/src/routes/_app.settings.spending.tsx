import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { useEditing } from "../components/spending/BudgetEditor.tsx";
import { HoldAutomations } from "../components/shell/AutomationsHold.tsx";
import { AgentsAndTriggers, JobLimits, PauseAlerts } from "../components/spending/BudgetTables.tsx";
import { Prices } from "../components/spending/Prices.tsx";
import { ThisWorkspace, TimeZoneAsk } from "../components/spending/ThisWorkspace.tsx";
import { WorkspaceBudget } from "../components/spending/WorkspaceBudget.tsx";
import { SubscriptionUsage } from "../components/spending/SubscriptionUsage.tsx";
import { WorkspaceUsage } from "../components/spending/WorkspaceUsage.tsx";
import { orpc } from "../lib/api.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { managesWorkspace } from "../lib/roles.ts";

export const Route = createFileRoute("/_app/settings/spending")({ component: Spending });

/**
 * Settings › Spending: what holds work first, then the workspace budget, each agent's and trigger's
 * spend beside its budget, the shared plans' limits, then Job limits and settings, and model prices.
 * Every member reads it; its managers change it.
 */
function Spending() {
  const { t } = useTranslation("spending");
  const { current } = useWorkspaces();
  const spending = useQuery(orpc.spending.workspace.queryOptions());
  const month = useQuery(orpc.spending.month.queryOptions());
  const prices = useQuery(orpc.spending.prices.queryOptions());
  const edit = useEditing();
  const manages = managesWorkspace(current?.role);
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      <div className="mb-6 empty:hidden">
        <HoldAutomations />
      </div>
      {spending.error && !spending.data && (
        <p role="alert" className="text-[14px] text-danger">
          {t("failed")}
        </p>
      )}
      {spending.data && (
        <div className="space-y-6">
          {manages && !spending.data.timeZoneSet && <TimeZoneAsk />}
          {month.data && (
            <PauseAlerts budgets={month.data.budgets} timeZone={spending.data.timeZone} monthEnd={spending.data.month.end} manages={manages} edit={edit} />
          )}
          <WorkspaceBudget spending={spending.data} month={month.data} prices={prices.data ?? []} manages={manages} edit={edit} />
          <WorkspaceUsage timeZone={spending.data.timeZone} />
          {((month.error && !month.data) || (prices.error && !prices.data)) && (
            <p role="alert" className="text-[14px] text-danger">
              {t("partFailed")}
            </p>
          )}
          {month.data && (
            <AgentsAndTriggers month={month.data} timeZone={spending.data.timeZone} monthEnd={spending.data.month.end} manages={manages} edit={edit} />
          )}
          <SubscriptionUsage timeZone={spending.data.timeZone} manages={manages} />
          <ThisWorkspace spending={spending.data} manages={manages} jobLimits={month.data && <JobLimits limits={month.data.jobLimits} />} />
          {prices.data && <Prices prices={prices.data} manages={manages} />}
        </div>
      )}
    </>
  );
}
