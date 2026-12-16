import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Empty, List } from "../settings/parts.tsx";
import { Tabs } from "../settings/Tabs.tsx";
import { useAmount } from "../spending/ThisMonth.tsx";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";

type Run = Awaited<ReturnType<typeof api.runs.list>>[number];

/** What started a run: "Manual", "Consulted by another agent", or "Scheduled for 5 Nov, 09:00" (Paris time). */
export function useTriggerText(): (trigger: Run["trigger"]) => string {
  const { t } = useTranslation("runs");
  const format = useFormat();
  return (trigger) => {
    if (trigger.type === "consult") return t("trigger.consult");
    if (trigger.type !== "schedule") return t("trigger.manual");
    return t("trigger.schedule", {
      when: format.dateTime(trigger.scheduledFor, {
        timeZone: "Europe/Paris",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    });
  };
}

const tones: Record<string, string> = {
  succeeded: "text-success",
  failed: "text-danger",
  running: "text-fg",
  waiting: "text-fg",
  // Waiting for a slot of its harness.
  queued: "text-muted",
  expired: "text-muted",
  // An untaken branch: grey, like nothing happened there.
  skipped: "text-faint",
};

/** The agent of a Job: its name as it is now, or "Order drafter (Deleted)" once deleted; undefined while the names load. */
export function jobAgent(run: Pick<Run, "agentId" | "deletedAgentName">, names: Map<string, string>): string | undefined {
  return run.agentId ? names.get(run.agentId) : (run.deletedAgentName ?? undefined);
}

/** A run, step or question status, coloured. */
export function Status({ status }: { status: string }) {
  const { t, i18n } = useTranslation();
  const word = i18n.exists(`common:status.${status}`) ? t(`status.${status}` as never) : status;
  return <span className={cn("text-[13px] font-medium capitalize", tones[status] ?? "text-muted")}>{word}</span>;
}

/** A run's status in a list, or "paused" while a step of it is, and "Paused at a checkpoint" while its root is. */
export function RunPaused({ paused, children }: { paused: "checkpoint" | "step" | null; children: ReactNode }) {
  const { t } = useTranslation("runs");
  if (paused === "checkpoint") return <span className="shrink-0 text-[13px] font-medium text-fg">{t("list.pausedCheckpoint")}</span>;
  return paused === "step" ? <Status status="paused" /> : children;
}

/** How long a loaded page of finished runs, after the first, is shown before a refetch reads it again. */
const OLDER_PAGE_MS = 60_000;

/** The runs of one workflow, or of all of them (named then), with who started each that isn't the reader's, or the reader's own (`mine`); newest first, a page at a time ("Load more"). */
export function RunList({ workflowId, mine, empty }: { workflowId?: string; mine?: true; empty?: { title: string; text: string } }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const triggerText = useTriggerText();
  const amount = useAmount();
  const client = useQueryClient();
  const input = (cursor: string | undefined) => ({ ...(workflowId ? { workflowId } : {}), ...(mine ? { mine } : {}), ...(cursor ? { cursor } : {}) });
  const pages = useInfiniteQuery({
    ...orpc.runs.list.infiniteOptions({
      input,
      initialPageParam: undefined,
      // The last run of a page carries the next page's cursor when more follow.
      getNextPageParam: (page) => page.at(-1)?.next,
    }),
    // A refetch walks every loaded page. The first one (new runs) and those holding a run still
    // going are read again; another one only after OLDER_PAGE_MS, or once a change made it stale.
    // shortcut: a new run moves every later page's cursor, so they are all read again then; give
    // `runs.list` a "newer than" read if that gets costly.
    queryFn: ({ pageParam }) =>
      client.query({
        ...orpc.runs.list.queryOptions({ input: input(pageParam) }),
        staleTime: (q) => (pageParam && q.state.data?.every((r) => r.finishedAt) ? OLDER_PAGE_MS : 0),
        // The list's own query retries.
        retry: false,
      }),
    // Follows the runs still going.
    refetchInterval: (q) => (q.state.data?.pages.some((page) => page.some((r: Run) => !r.finishedAt)) ? 5000 : false),
  });
  // A page that fails to load more keeps the pages already shown, and its button to try again.
  const runs = { error: pages.isFetchNextPageError ? null : pages.error, data: pages.data?.pages.flat() };
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: !workflowId });
  const agentNames = new Map(agents.data?.map((a) => [a.id, qualifiedName(a.plugin?.name ?? null, a.name)]));

  if (runs.error)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("list.failed")}
      </p>
    );
  if (!runs.data) return null;
  if (runs.data.length === 0) {
    return (
      <Empty title={empty?.title ?? t("list.emptyTitle")} text={empty?.text ?? t("list.emptyText")}>
        {null}
      </Empty>
    );
  }
  return (
    <List>
      {runs.data.map((r) => (
        <li key={r.id}>
          <Link
            to="/settings/workflows/runs/$runId"
            params={{ runId: r.id }}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-4 transition hover:bg-hover"
          >
            <span className="flex min-w-0 items-center gap-3">
              <RunPaused paused={r.finishedAt ? null : r.paused}>
                <Status status={r.queued && r.status === "running" ? "queued" : r.status} />
              </RunPaused>
              {!workflowId && (
                <span className="truncate text-[15px] font-medium">
                  {r.workflowId ? (r.workflowName ?? t("list.workflow")) : (jobAgent(r, agentNames) ?? t("list.job"))}
                </span>
              )}
              {/* A conversation is named by its first message, as Stem's list names it. */}
              <span className="min-w-0 truncate text-[13px] text-muted">{r.title ?? triggerText(r.trigger)}</span>
              {r.contentRemovedAt && <span className="shrink-0 text-[13px] text-muted">· {t("list.contentRemoved")}</span>}
            </span>
            <span className="shrink-0 text-[13px] text-muted">
              {r.startedBy && `${r.startedBy} · `}
              {r.spend.estimatedMicros + r.spend.subscriptionMicros > 0 && `${amount({ ...r.spend, limitCents: null }).line} · `}
              {format.dateTimeSeconds(r.createdAt)} · {r.finishedAt ? format.duration(r.createdAt, r.finishedAt) : t("stillGoing")}
            </span>
          </Link>
        </li>
      ))}
      {pages.hasNextPage && (
        <li className="flex justify-center px-5 py-4">
          <Button variant="outline" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            {t("list.loadMore")}
          </Button>
        </li>
      )}
    </List>
  );
}

/** Tabs of the workflows page: the workflows, and every workflow's runs. */
export function WorkflowsTabs() {
  const { t } = useTranslation("runs");
  return (
    <Tabs
      tabs={[
        { to: "/settings/workflows", label: t("tabs.workflows") },
        { to: "/settings/workflows/runs", label: t("tabs.runs") },
      ]}
    />
  );
}

/** Tabs of one workflow: its editor and its runs. */
export function WorkflowTabs({ id }: { id: string }) {
  const { t } = useTranslation("runs");
  return (
    <Tabs
      tabs={[
        { to: `/settings/workflows/${id}`, label: t("tabs.editor") },
        { to: `/settings/workflows/${id}/runs`, label: t("tabs.runs") },
      ]}
    />
  );
}
