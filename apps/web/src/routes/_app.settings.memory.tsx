import { z } from "zod";
import { createFileRoute } from "@tanstack/react-router";
import { MemoryPanel } from "../components/memory/MemoryPanel.tsx";
import { useTranslation } from "react-i18next";
import { DataTabs } from "../components/settings/ResourceTabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";

export const Route = createFileRoute("/_app/settings/memory")({ component: WorkspaceMemory, validateSearch: z.object({ memory: z.string().optional() }) });

function WorkspaceMemory() {
  const { t } = useTranslation("settings");
  const { memory } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <>
      <DataTabs />
      <PageHeader title={t("memory.title")} subtitle={t("memory.subtitle")} />
      <MemoryPanel
        where={{ scope: "workspace" }}
        selectedId={memory}
        onDismissLink={() => void navigate({ search: (prev) => ({ ...prev, memory: undefined }), replace: true })}
      />
    </>
  );
}
