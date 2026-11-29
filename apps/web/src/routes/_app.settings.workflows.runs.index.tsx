import { createFileRoute, Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { RunList, WorkflowsTabs } from "../components/workflow/Runs.tsx";

export const Route = createFileRoute("/_app/settings/workflows/runs/")({ component: AllRuns });

/** Every workflow's latest runs, and the way to Your work, where they are with every Job and chat. */
function AllRuns() {
  const { t } = useTranslation(["workflows", "runs"]);
  return (
    <>
      <PageHeader title={t("list.title")} subtitle={t("list.subtitle")} />
      <WorkflowsTabs />
      <p className="mb-4 text-[14px]">
        <Link to="/work" className="text-accent hover:underline">
          {t("runs:work.link")}
        </Link>
      </p>
      <RunList />
    </>
  );
}
