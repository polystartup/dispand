import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { RunList } from "../components/workflow/Runs.tsx";

export const Route = createFileRoute("/_app/work")({ component: YourWork });

/** Your work: every run of yours in this workspace, of every kind, newest first, found without searching a chat. */
function YourWork() {
  const { t } = useTranslation("runs");
  return (
    <div data-wide>
      <PageHeader title={t("work.title")} subtitle={t("work.subtitle")} />
      <RunList mine empty={{ title: t("work.emptyTitle"), text: t("work.emptyText") }} />
    </div>
  );
}
