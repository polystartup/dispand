import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { AgentEditor } from "../components/settings/AgentEditor.tsx";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { ExistingStart, STARTS, StartChoice, TemplateStart } from "../components/agents/NewAgentStart.tsx";

export const Route = createFileRoute("/_app/settings/agents/new")({
  validateSearch: z.object({ harness: z.string().optional(), start: z.enum(STARTS).optional(), from: z.string().max(64).optional() }),
  component: NewAgent,
});

function NewAgent() {
  const { t } = useTranslation("agents");
  const { harness, start = "scratch", from } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <>
      <PageHeader title={t("new.title")} subtitle={t("new.subtitle")} />
      <StartChoice value={start} onChange={(next) => void navigate({ search: (prev) => ({ ...prev, start: next }), replace: true })} />
      {start === "scratch" && <AgentEditor defaultHarnessId={harness} />}
      {start === "template" && <TemplateStart harnessId={harness} />}
      {start === "existing" && <ExistingStart from={from} />}
    </>
  );
}
