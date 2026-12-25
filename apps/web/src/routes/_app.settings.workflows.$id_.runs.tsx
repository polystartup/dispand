import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { RunList, WorkflowTabs } from "../components/workflow/Runs.tsx";
import { orpc } from "../lib/api.ts";
import { usePageTitle } from "../lib/page-title.ts";
import { refused } from "../lib/run-watch.ts";

export const Route = createFileRoute("/_app/settings/workflows/$id_/runs")({ component: WorkflowRuns });

/** One workflow's latest runs. */
function WorkflowRuns() {
  const { t } = useTranslation(["workflows", "runs"]);
  const { id } = Route.useParams();
  const workflow = useQuery(orpc.workflows.get.queryOptions({ input: { id }, staleTime: Infinity }));
  // A refused read keeps the last data: nothing of a workflow that can't be shown stays in the tab's title.
  usePageTitle(refused(workflow.error) ? undefined : workflow.data && `${workflow.data.name} · ${t("runs:tabs.runs")}`);
  return (
    <>
      <Link to="/settings/workflows" className="mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted transition hover:text-fg">
        <ChevronLeft size={15} aria-hidden /> {t("editor.back")}
      </Link>
      <h1 className="mb-6 truncate text-[28px] font-semibold leading-tight tracking-tight">{workflow.data?.name ?? " "}</h1>
      <WorkflowTabs id={id} />
      <RunList workflowId={id} />
    </>
  );
}
