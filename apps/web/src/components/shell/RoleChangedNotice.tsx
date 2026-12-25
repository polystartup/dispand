import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";

/** Said when the person's role in the workspace is no longer the one the page opened with: it stays as it is, with what they typed, until they reload. `lost`: a change of theirs was refused for it. */
export function RoleChangedNotice({ workspace, lost }: { workspace: string; lost: boolean }) {
  const { t } = useTranslation(["shell", "settings"]);
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 top-[max(3.5rem,env(safe-area-inset-top))] z-60 pointer-events-none mx-auto sm:top-[max(1rem,env(safe-area-inset-top))] flex max-w-md items-center justify-between gap-3 rounded-xl bg-surface p-3 text-[14px] shadow-pop"
    >
      <span>{lost ? t("shell:roleChanged.lost", { workspace, role: t("settings:people.role.reader") }) : t("shell:roleChanged.changed", { workspace })}</span>
      <Button size="sm" className="pointer-events-auto" onClick={() => location.reload()}>
        {t("shell:roleChanged.reload")}
      </Button>
    </div>
  );
}
