import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { LoadCopy } from "../components/settings/LoadCopy.tsx";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app/settings/people_/load")({ component: LoadCopyPage });

/** Where the organization's owner loads an encrypted copy into the tab's workspace. */
function LoadCopyPage() {
  const { t } = useTranslation("settings");
  const { current } = useWorkspaces();
  const router = useRouter();
  return (
    <div className="max-w-2xl">
      <Link to="/settings/people" className="mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted transition hover:text-fg">
        <ChevronLeft size={15} aria-hidden /> {t("transfer.back")}
      </Link>
      <PageHeader title={t("transfer.row.title")} />
      {current?.role === "owner" ? (
        // The root holds the workspace's name, which the copy gives.
        <LoadCopy key={current.workspaceId} workspace={current} onLoaded={() => void router.invalidate()} />
      ) : (
        <p>{t("transfer.ownerOnly")}</p>
      )}
    </div>
  );
}
