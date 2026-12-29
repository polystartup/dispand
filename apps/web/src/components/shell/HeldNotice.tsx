import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { AutomationsNotice, useHeld } from "./AutomationsHold.tsx";
import { ReleaseWorkspace } from "./ReleaseWorkspace.tsx";

/**
 * At the top of every page while the tab's workspace is held, or gets ready to be: that it is, and what waits, or since which export,
 * once it was exported to move, with the webhook deliveries its file lacks. Its owner may release a held one either way: an export
 * refused leaves it held. Else, while its automations are on hold, that they are. Its height is kept in `--notice-height`, for the
 * pages that fill the screen.
 */
export function HeldNotice() {
  const { t } = useTranslation(["messages", "settings"]);
  const format = useFormat();
  const { current } = useWorkspaces();
  const { data } = useHeld();
  const box = useRef<HTMLDivElement>(null);
  const shown = !!current && !!data && (data.held || data.readying || !!data.automationsHeldAt);
  useEffect(() => {
    if (!shown || !box.current) return;
    const root = document.documentElement.style;
    const observer = new ResizeObserver(([entry]) => root.setProperty("--notice-height", `${entry!.target.getBoundingClientRect().height}px`));
    observer.observe(box.current);
    return () => {
      observer.disconnect();
      root.removeProperty("--notice-height");
    };
  }, [shown]);
  if (!shown) return null;
  const { held, readying, exportedAt, late } = data;
  return (
    <div ref={box}>
      {held || readying ? (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-b border-line bg-surface px-5 py-2.5 text-center text-[14px]">
          <p role="status" className="min-w-0 wrap-anywhere">
            {exportedAt
              ? t("workspace.exportedNotice", { workspace: current.name, date: format.date(exportedAt) })
              : t(held ? "workspace.held" : "workspace.readying", { workspace: current.name })}
            {late > 0 && ` ${t("settings:release.late", { count: late })}`}
          </p>
          {held && current.role === "owner" && <ReleaseWorkspace workspace={current} />}
        </div>
      ) : (
        <AutomationsNotice held={data} />
      )}
    </div>
  );
}
