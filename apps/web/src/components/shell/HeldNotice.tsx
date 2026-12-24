import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { AutomationsNotice, useHeld } from "./AutomationsHold.tsx";

/**
 * At the top of every page while the tab's workspace is held: that it is, and what can still be done; else, while its
 * automations are on hold, that they are. Its height is kept in `--notice-height`, for the pages that fill the screen.
 */
export function HeldNotice() {
  const { t } = useTranslation("messages");
  const { current } = useWorkspaces();
  const { data } = useHeld();
  const box = useRef<HTMLDivElement>(null);
  const shown = !!current && !!data && (data.held || !!data.automationsHeldAt);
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
  return (
    <div ref={box}>
      {data.held ? (
        <p role="status" className="border-b border-line bg-surface px-5 py-2.5 text-center text-[14px] wrap-anywhere">
          {t("workspace.heldNotice", { workspace: current.name })}
        </p>
      ) : (
        <AutomationsNotice held={data} />
      )}
    </div>
  );
}
