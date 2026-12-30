import { isRestricted, ownersAlone } from "@dispand/domain/access/settings";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Bot, Plus } from "lucide-react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { StemMark } from "../components/assistant/StemMark.tsx";
import { ClosedAgents } from "../components/agents/ClosedAgents.tsx";
import { AgentSaved } from "../components/settings/AgentEditor.tsx";
import { Empty, List } from "../components/settings/parts.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";
import { useTranslation } from "react-i18next";
import { qualifiedName } from "@dispand/domain/plugins/names";

export const Route = createFileRoute("/_app/settings/agents/")({
  // `saved`: an agent was just created, so the list offers the next step.
  validateSearch: z.object({ saved: z.boolean().optional() }),
  component: Agents,
});

function Agents() {
  const { t } = useTranslation("agents");
  const { saved } = Route.useSearch();
  const agents = useQuery(orpc.agents.list.queryOptions());
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const loaded = agents.data && harnesses.data;
  const harnessName = new Map(harnesses.data?.map((h) => [h.id, h.name]));

  const create = (
    <Button asChild>
      <Link to="/settings/agents/new">
        <Plus /> {t("list.new")}
      </Link>
    </Button>
  );

  return (
    <>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-4 [&>header]:mb-0">
        <PageHeader title={t("list.title")} subtitle={t("list.subtitle")} />
        {loaded && agents.data.length > 0 && create}
      </div>
      {saved && <AgentSaved />}
      {(agents.error || harnesses.error) && !loaded && (
        <p role="alert" className="text-[14px] text-danger">
          {agents.error ? t("list.agentsFailed") : t("list.harnessesFailed")}
        </p>
      )}
      {loaded && agents.data.length === 0 && (
        <Empty title={t("list.emptyTitle")} text={t("list.emptyText")}>
          {harnesses.data.length === 0 ? (
            <Button asChild>
              <Link to="/settings/harnesses">{t("list.harnessFirst")}</Link>
            </Button>
          ) : (
            create
          )}
        </Empty>
      )}
      {loaded && agents.data.length > 0 && (
        <List>
          {agents.data.map((a) => (
            <li key={a.id}>
              <Link to="/settings/agents/$id" params={{ id: a.id }} className="flex items-center gap-3 px-5 py-4 transition hover:bg-hover">
                <span className="grid size-10 shrink-0 place-items-center">
                  {a.builtIn === "assistant" ? <StemMark size={24} /> : <Bot size={24} className="text-accent" aria-hidden />}
                </span>
                <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
                  <span className="truncate font-semibold">{qualifiedName(a.plugin?.name ?? null, a.name)}</span>
                  {isRestricted(a) && <span className="shrink-0 text-sm text-muted">{t(ownersAlone(a) ? "access.private" : "access.custom")}</span>}
                  <span className="truncate text-sm text-muted">{harnessName.get(a.harnessId)}</span>
                </span>
              </Link>
            </li>
          ))}
        </List>
      )}
      <ClosedAgents />
    </>
  );
}
