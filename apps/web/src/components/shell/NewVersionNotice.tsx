import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { buildWatch } from "../../lib/build-watch.ts";
import { Button } from "../ui/button.tsx";

/** Shown when the tab is behind the server's build and didn't reload by itself (`lib/build-watch.ts`). */
export function NewVersionNotice() {
  const { t } = useTranslation("shell");
  const shown = useSyncExternalStore(buildWatch.subscribe, buildWatch.noticed, () => false);
  if (!shown) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-md items-center justify-between gap-3 rounded-xl bg-surface p-3 text-[14px] shadow-pop"
    >
      <span>{t("newVersion.message")}</span>
      <Button size="sm" onClick={() => location.reload()}>
        {t("newVersion.reload")}
      </Button>
    </div>
  );
}
