import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Empty, List } from "../components/settings/parts.tsx";
import { PluginRow } from "../components/settings/PluginRow.tsx";
import { SetupExportButton } from "../components/settings/SetupExportDialog.tsx";
import { PluginTabs } from "../components/settings/ResourceTabs.tsx";
import { ReleaseNotesBox } from "../components/settings/ReleaseNotesBox.tsx";
import { useWorkspaces } from "../lib/workspace.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";

export const Route = createFileRoute("/_app/settings/plugins/installed")({
  component: Installed,
  validateSearch: z.object({ plugin: z.string().max(100).optional() }),
});

function Installed() {
  const { t } = useTranslation("plugins");
  const { plugin: selectedId } = Route.useSearch();
  const plugins = useQuery(orpc.plugins.list.queryOptions());
  const role = useWorkspaces().current?.role;
  return (
    <>
      <PluginTabs />
      <div className="flex flex-wrap items-start justify-between gap-x-4">
        <PageHeader title={t("installedPage.title")} subtitle={t("installedPage.subtitle")} />
        <SetupExportButton />
      </div>
      <ReleaseNotesBox manages={role === "owner" || role === "manager"} />
      {plugins.error && !plugins.data && (
        <p role="alert" className="text-[14px] text-danger">
          {t("installedPage.failed")}
        </p>
      )}
      {plugins.data?.length === 0 && (
        <Empty title={t("installedPage.emptyTitle")} text={t("installedPage.emptyText")}>
          <Button asChild>
            <Link to="/settings/plugins">{t("installedPage.discover")}</Link>
          </Button>
        </Empty>
      )}
      {plugins.data && plugins.data.length > 0 && (
        <List>
          {plugins.data.map((p) => (
            <PluginRow key={p.id} plugin={p} selected={p.id === selectedId} />
          ))}
        </List>
      )}
    </>
  );
}
