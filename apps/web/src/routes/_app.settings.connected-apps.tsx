import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { AccessTokens } from "../components/settings/AccessTokens.tsx";
import { ConnectedApps } from "../components/settings/ConnectedApps.tsx";

export const Route = createFileRoute("/_app/settings/connected-apps")({ component: Page });

function Page() {
  const { t } = useTranslation("settings");
  return (
    <>
      <PageHeader title={t("connectedApps.title")} subtitle={t("connectedApps.subtitle")} />
      <div className="space-y-8">
        <ConnectedApps />
        <AccessTokens />
      </div>
    </>
  );
}
