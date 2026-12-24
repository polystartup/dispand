import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { ReleaseWorkspace } from "./ReleaseWorkspace.tsx";

/** At the top of every page while the tab's workspace is held, or gets ready to be: that it is, and what waits; since which export, once it was exported to move, which its owner may take back. */
export function HeldNotice() {
  const { t } = useTranslation("messages");
  const format = useFormat();
  const { current } = useWorkspaces();
  // Asked again on its own: a hold begins and ends while a page stays open.
  const { data } = useQuery({ ...orpc.workspace.held.queryOptions(), refetchInterval: 30_000 });
  if (!(data?.held || data?.readying) || !current) return null;
  if (!data.exportedAt)
    return (
      <p role="status" className="border-b border-line bg-surface px-5 py-2.5 text-center text-[14px] wrap-anywhere">
        {t(data.held ? "workspace.held" : "workspace.readying", { workspace: current.name })}
      </p>
    );
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-b border-line bg-surface px-5 py-2.5 text-center text-[14px]">
      <p role="status" className="min-w-0 wrap-anywhere">
        {t("workspace.exportedNotice", { workspace: current.name, date: format.date(data.exportedAt) })}
      </p>
      {current.role === "owner" && <ReleaseWorkspace workspace={current} />}
    </div>
  );
}
