import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

/** At the top of every page while the tab's workspace is held: that it is, and what can still be done. */
export function HeldNotice() {
  const { t } = useTranslation("messages");
  const { current } = useWorkspaces();
  // Asked again on its own: a hold begins and ends while a page stays open.
  const { data } = useQuery({ ...orpc.workspace.held.queryOptions(), refetchInterval: 30_000 });
  if (!data?.held || !current) return null;
  return (
    <p role="status" className="border-b border-line bg-surface px-5 py-2.5 text-center text-[14px] wrap-anywhere">
      {t("workspace.heldNotice", { workspace: current.name })}
    </p>
  );
}
