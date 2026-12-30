import { createFileRoute, Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { RunList, WorkflowsTabs } from "../components/workflow/Runs.tsx";
import { ClosedRuns } from "../components/workflow/ClosedRuns.tsx";
import { usePageTitle } from "../lib/page-title.ts";

export const Route = createFileRoute("/_app/settings/workflows/runs/")({ component: AllRuns });

/** The workspace's latest runs, whoever started them, and the way to Your work, where the reader's own are. */
function AllRuns() {
  const { t } = useTranslation(["workflows", "runs"]);
  // Its heading is the workflows' list's.
  usePageTitle(t("runs:tabs.runs"));
  return (
    <>
      <PageHeader title={t("list.title")} subtitle={t("list.subtitle")} />
      <WorkflowsTabs />
      <p className="mb-4 text-[14px]">
        <Link to="/work" className="inline-flex min-h-11 items-center text-accent hover:underline">
          {t("runs:work.link")}
        </Link>
      </p>
      <RunList />
      <div className="mt-4 empty:hidden">
        <ClosedRuns />
      </div>
    </>
  );
}
