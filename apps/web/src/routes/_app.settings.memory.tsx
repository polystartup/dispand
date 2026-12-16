import { z } from "zod";
import { createFileRoute } from "@tanstack/react-router";
import { MemoryPanel, PrivateMemory } from "../components/memory/MemoryPanel.tsx";
import { useTranslation } from "react-i18next";
import { DataTabs } from "../components/settings/ResourceTabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";

export const Route = createFileRoute("/_app/settings/memory")({ component: WorkspaceMemory, validateSearch: z.object({ memory: z.string().optional() }) });

function WorkspaceMemory() {
  const { t } = useTranslation(["settings", "memory"]);
  const { memory } = Route.useSearch();
  const navigate = Route.useNavigate();
  const dismiss = () => navigate({ search: (prev) => ({ ...prev, memory: undefined }), replace: true });
  return (
    <>
      <DataTabs />
      <PageHeader title={t("memory.title")} subtitle={t("memory.subtitle")} />
      <PrivateMemory selectedId={memory} onDismissLink={dismiss} />
      <section aria-labelledby="workspace-memory">
        <h2 id="workspace-memory" className="px-1 text-[17px] font-semibold tracking-tight">
          {t("memory:workspace.title")}
        </h2>
        <p className="mb-4 px-1 text-[14px] text-muted">{t("memory:workspace.description")}</p>
        <MemoryPanel where={{ scope: "workspace" }} selectedId={memory} onDismissLink={dismiss} />
      </section>
    </>
  );
}
