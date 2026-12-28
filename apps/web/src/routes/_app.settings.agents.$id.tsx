import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { z } from "zod";
import { Tabs as TabsPrimitive } from "radix-ui";
import { type ComponentProps, useState } from "react";
import { CaseList } from "../components/cases/CaseList.tsx";
import { JobList } from "../components/agents/JobList.tsx";
import { Duplicate, TemplateWell } from "../components/agents/AgentTemplate.tsx";
import { PrivateCopy } from "../components/agents/PrivateCopy.tsx";
import { TriggerList } from "../components/agents/TriggerList.tsx";
import { RecordTab } from "../components/agents/RecordTab.tsx";
import { MemoryPanel } from "../components/memory/MemoryPanel.tsx";
import { AgentEditor } from "../components/settings/AgentEditor.tsx";
import { StateTabs } from "../components/settings/Tabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";
import { useTranslation } from "react-i18next";
import { visibleText } from "@dispand/domain/visible-text";

const TABS = ["settings", "triggers", "jobs", "record", "cases", "memory"] as const;

/** How a Job ended, as the Record tab counts them. */
const ENDS = ["finished", "failed", "stopped"] as const;

/** The address with no filter on the Jobs tab. */
const NO_FILTER = { status: undefined, jobsOnly: undefined, triggerId: undefined, from: undefined, to: undefined };

export const Route = createFileRoute("/_app/settings/agents/$id")({
  component: EditAgent,
  // `status`, `jobsOnly`, `triggerId`, `from` and `to` filter the Jobs tab: the Record tab's counts link there.
  validateSearch: z.object({
    tab: z.enum(TABS).optional(),
    memory: z.string().optional(),
    status: z.enum(ENDS).optional(),
    jobsOnly: z.boolean().optional(),
    triggerId: z.string().optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
  }),
});

/** The form, from its first successful read (never from what an earlier visit left in the cache), then kept: a later failed read must not drop the draft. */
function EditorOnceRead({ agent, read, onUnsaved }: ComponentProps<typeof AgentEditor> & { read: boolean }) {
  const [started, setStarted] = useState(read);
  if (read && !started) setStarted(true);
  return started && <AgentEditor agent={agent} onUnsaved={onUnsaved} />;
}

function EditAgent() {
  const { t } = useTranslation("agents");
  const { id } = Route.useParams();
  // Named one by one: the rest is the root's (`w`).
  const { tab, memory, status, jobsOnly, triggerId, from, to } = Route.useSearch();
  const navigate = Route.useNavigate();
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id } }));
  const [unsaved, setUnsaved] = useState(false);
  // The form starts again on an unlink made here alone: one made elsewhere leaves a draft as it is, and its save is refused as changed since read.
  const [unlinks, setUnlinks] = useState(0);
  const [unlinked, setUnlinked] = useState<{ name: string; plugin: string } | null>(null);
  return (
    <>
      <PageHeader title={agent.data ? agent.data.name : t("page.fallbackTitle")} subtitle={t("page.subtitle")} />
      {agent.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("page.failed")}
        </p>
      )}
      {agent.data && (
        <>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-[14px]">
            <Link to="/inbox" search={{ actor: agent.data.id }} className="inline-flex min-h-11 items-center text-accent hover:underline">
              {t("page.inbox")}
            </Link>
            <div className="flex flex-wrap items-center gap-2">
              {!agent.data.template && <Duplicate agent={agent.data} />}
              <PrivateCopy key={agent.data.id} agent={agent.data} unsaved={unsaved} />
            </div>
          </div>
          <TemplateWell
            agent={agent.data}
            unsaved={unsaved}
            onUnlinked={(plugin) => {
              setUnlinked({ name: agent.data.name, plugin });
              setUnlinks((n) => n + 1);
            }}
          />
          {unlinked && (
            <p role="status" className="mb-4 rounded-xl bg-stripe p-4 text-[14px]">
              {t("template.unlinked", { name: visibleText(unlinked.name), plugin: unlinked.plugin })}
            </p>
          )}
          <StateTabs
            label={t("page.tabs")}
            tabs={TABS.map((tab) => [tab, t(`page.tab.${tab}`)] as const)}
            selected={tab ?? "settings"}
            onSelect={(next) =>
              void navigate({
                search: (prev) => ({ ...prev, tab: next, memory: undefined, ...NO_FILTER }),
              })
            }
          >
            {/* Kept mounted: switching tabs must not drop an unsaved draft. Keyed: moving between two agents (history) must not keep the previous one's. */}
            <TabsPrimitive.Content value="settings" forceMount className="data-[state=inactive]:hidden">
              <EditorOnceRead
                key={`${agent.data.id}:${unlinks}`}
                agent={agent.data}
                read={agent.isFetchedAfterMount && agent.isSuccess}
                onUnsaved={setUnsaved}
              />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="triggers">
              <TriggerList agentId={agent.data.id} />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="jobs">
              <JobList
                agentId={agent.data.id}
                filter={{ status, jobsOnly, triggerId, from, to }}
                onClear={() => void navigate({ search: (prev) => ({ ...prev, ...NO_FILTER }) })}
              />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="record">
              <RecordTab agentId={agent.data.id} />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="cases">
              <CaseList agent={agent.data} />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="memory">
              <MemoryPanel
                key={agent.data.id}
                where={{ scope: "agent", agentId: agent.data.id }}
                selectedId={memory}
                onDismissLink={() => navigate({ search: (prev) => ({ ...prev, memory: undefined }), replace: true })}
              />
            </TabsPrimitive.Content>
          </StateTabs>
        </>
      )}
    </>
  );
}
