import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";

/** Said when the person's role in the workspace is no longer the one the page opened with: it stays as it is, with what they typed, until they reload. */
export function RoleChangedNotice({ workspace, role }: { workspace: string; role: "owner" | "manager" | "member" | "reader" }) {
  const { t } = useTranslation(["shell", "settings"]);
  return (
    <div
      role="status"
      className="fixed inset-x-4 top-[max(1rem,env(safe-area-inset-top))] z-50 mx-auto flex max-w-md items-center justify-between gap-3 rounded-xl bg-surface p-3 text-[14px] shadow-pop"
    >
      <span>{t(role === "reader" ? "shell:roleChanged.lost" : "shell:roleChanged.gained", { workspace, role: t(`settings:people.role.${role}`) })}</span>
      <Button size="sm" onClick={() => location.reload()}>
        {t("shell:roleChanged.reload")}
      </Button>
    </div>
  );
}
