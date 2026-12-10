import { useTranslation } from "react-i18next";
import { dataResourceTabs, pluginResourceTabs } from "../shell/workspace-destinations.ts";
import { Tabs } from "./Tabs.tsx";

export function PluginTabs() {
  const { t } = useTranslation("plugins");
  const { t: shell } = useTranslation("shell");
  return (
    <Tabs
      tabs={[
        { to: "/settings/plugins", label: t("tabs.discover") },
        { to: "/settings/plugins/installed", label: t("tabs.installed") },
        ...pluginResourceTabs.map(({ to, label }) => ({ to, label: shell(label) })),
      ]}
    />
  );
}

export function DataTabs() {
  const { t } = useTranslation("shell");
  return <Tabs tabs={dataResourceTabs.map(({ to, label }) => ({ to, label: t(label) }))} />;
}
