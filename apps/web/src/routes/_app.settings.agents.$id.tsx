import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { z } from "zod";
import { useState } from "react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { JobList } from "../components/agents/JobList.tsx";
import { TriggerList } from "../components/agents/TriggerList.tsx";
import { RecordTab } from "../components/agents/RecordTab.tsx";
import { MemoryPanel } from "../components/memory/MemoryPanel.tsx";
import { AgentEditor } from "../components/settings/AgentEditor.tsx";
import { StateTabs } from "../components/settings/Tabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { orpc } from "../lib/api.ts";
import { useTranslation } from "react-i18next";
import { qualifiedName } from "@dispand/domain/plugins/names";

const TABS = ["settings", "triggers", "jobs", "record", "memory"] as const;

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

function EditAgent() {
  const { t } = useTranslation("agents");
  const { id } = Route.useParams();
  // Named one by one: the rest is the root's (`w`).
  const { tab, memory, status, jobsOnly, triggerId, from, to } = Route.useSearch();
  const navigate = Route.useNavigate();
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id } }));
  // Bumped when a field goes back to its plugin's value: the form starts again from the agent as it is now.
  const [resets, setResets] = useState(0);
  return (
    <>
      <PageHeader
        title={agent.data ? qualifiedName(agent.data.plugin?.name ?? null, agent.data.name) : t("page.fallbackTitle")}
        subtitle={t("page.subtitle")}
      />
      {agent.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("page.failed")}
        </p>
      )}
      {agent.data && (
        <>
          <p className="mb-4 text-[14px]">
            <Link to="/inbox" search={{ actor: agent.data.id }} className="inline-flex min-h-11 items-center text-accent hover:underline">
              {t("page.inbox")}
            </Link>
          </p>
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
              <AgentEditor key={`${agent.data.id}:${resets}`} agent={agent.data} onReset={() => setResets((n) => n + 1)} />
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
