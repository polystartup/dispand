import { useEffect, useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Status, useRunPages, useTriggerText } from "../workflow/Runs.tsx";

type Run = Awaited<ReturnType<typeof api.runs.list>>[number];

/** How many of an agent's ended runs show at first, and how many more each time the person asks. */
const PAGE = 10;

/** One run of the agent's: what it is, when, its state and what started it; it opens on its page, live. */
function RunRow({ run, names, today, onNavigate }: Readonly<{ run: Run; names: Map<string, string>; today: string; onNavigate: () => void }>) {
  const { t } = useTranslation(["shell", "runs", "agents"]);
  const format = useFormat();
  const triggerText = useTriggerText();
  const open = useParams({ strict: false, select: (params) => params.runId }) === run.id;
  const at = run.finishedAt ?? run.createdAt;
  const time = at.toDateString() === today ? format.time(at) : format.date(at, { month: "short", day: "numeric" });
  // What started it: the agent that consulted it, its workflow, its trigger by name while the person may open it, else its kind.
  const origin = run.consultedBy
    ? t("runs:consultedBy", { agent: run.consultedBy })
    : (run.workflowName ?? (run.triggerId && names.get(run.triggerId)) ?? triggerText(run.trigger));
  const status = run.queued && run.status === "running" ? "queued" : run.status;
  return (
    <Link
      to="/settings/workflows/runs/$runId"
      params={{ runId: run.id }}
      onClick={onNavigate}
      aria-current={open ? "page" : undefined}
      className={cn("block rounded-2xl px-3 py-2.5 hover:bg-hover", open && "bg-paper shadow-card")}
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="min-w-[4ch] flex-1 truncate text-[0.9375rem] font-medium leading-5 text-fg">{run.title ?? origin}</span>
        <time title={format.dateTime(at)} dateTime={at.toISOString()} className="ml-auto shrink-0 text-[0.8125rem] tabular-nums text-muted">
          {time}
        </time>
      </span>
      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[0.8125rem] text-muted">
        <Status status={status} />
        <span className="min-w-0 truncate">
          · {run.waitingOn ? t("agents:jobs.waitingOn", { agent: run.waitingOn }) : origin}
          {/* Whose it is, when it isn't the reader's. */}
          {run.startedBy && ` · ${run.startedBy}`}
        </span>
      </span>
    </Link>
  );
}

function Group({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <h3 id={id} className="px-3 pb-0.5 pt-2.5 text-[0.75rem] font-semibold text-muted">
        {label}
      </h3>
      {children}
    </div>
  );
}

/**
 * One agent's work that the reader may open (`runs.list` keeps those, conversations and Jobs alike): what runs, what waits,
 * then what ended, newest first. Read again every few seconds while something is under way and the list is on screen.
 */
export function AgentActivity({ agent, visible, onNavigate }: Readonly<{ agent: { id: string; name: string }; visible: boolean; onNavigate: () => void }>) {
  const { t } = useTranslation("shell");
  const underWay = useQuery({
    ...orpc.runs.list.queryOptions({ input: { agentId: agent.id, underWay: true } }),
    enabled: visible,
    refetchInterval: (q) => (q.state.data?.length ? 5000 : 30_000),
    select: (rows) => ({ rows, today: new Date().toDateString() }),
  });
  const recent = useRunPages({ agentId: agent.id }, { visible });
  const names = new Map(useQuery(orpc.triggers.list.queryOptions({ input: { agentId: agent.id } })).data?.map((tr) => [tr.id, tr.name]));
  const [shown, setShown] = useState(PAGE);
  // What starts or ends shows among the ended ones at once.
  const ids = underWay.data?.rows.map((r) => r.id).join();
  useEffect(() => {
    if (ids !== undefined) void recent.pages.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again when the work under way changes, not on each render
  }, [ids]);
  // shortcut: one page (50) of the work under way; page it too if an agent ever has more at once.
  const rows = underWay.data?.rows ?? [];
  const running = rows.filter((r) => r.status === "running" && !r.queued);
  const waiting = rows.filter((r) => !running.includes(r));
  const ended = (recent.data ?? []).filter((r) => r.finishedAt);
  const loaded = !!underWay.data && !!recent.data;
  // Said to a screen reader as the list opens on this agent, and as what runs or waits changes.
  const said = loaded ? t("history.agent.summary", { agent: agent.name, running: running.length, waiting: waiting.length }) : "";
  const today = underWay.data?.today ?? "";
  const row = (run: Run) => <RunRow key={run.id} run={run} names={names} today={today} onNavigate={onNavigate} />;
  const failed = underWay.isError || (!!recent.error && !recent.data);
  return (
    <div>
      <p role="status" className="sr-only">
        {said}
      </p>
      {failed ? (
        <div className="px-3 text-[0.8125rem] text-muted">
          <p role="status">{t("history.failed")}</p>
          <button type="button" onClick={() => void Promise.all([underWay.refetch(), recent.pages.refetch()])} className="min-h-11 text-accent hover:underline">
            {t("history.retry")}
          </button>
        </div>
      ) : !loaded ? (
        <p role="status" className="px-3 py-2 text-[0.8125rem] text-muted">
          {t("history.loading")}
        </p>
      ) : !rows.length && !ended.length ? (
        <p className="px-3 pb-2 text-[0.8125rem] text-muted">
          {t("history.agent.empty", { agent: agent.name })}{" "}
          <Link to="/settings/agents/$id" params={{ id: agent.id }} onClick={onNavigate} className="font-medium text-accent hover:underline">
            {t("history.agent.open")}
          </Link>
        </p>
      ) : (
        <>
          {!!running.length && <Group label={t("history.agent.running")}>{running.map(row)}</Group>}
          {!!waiting.length && <Group label={t("history.agent.waiting")}>{waiting.map(row)}</Group>}
          {/* A first page all under way still leads to the ended ones past it. */}
          {(!!ended.length || recent.pages.hasNextPage) && (
            <Group label={t("history.agent.recent")}>
              {ended.slice(0, shown).map(row)}
              {(ended.length > shown || recent.pages.hasNextPage) && (
                <button
                  type="button"
                  disabled={recent.pages.isFetchingNextPage}
                  onClick={() => {
                    setShown(shown + PAGE);
                    if (ended.length <= shown + PAGE && recent.pages.hasNextPage) void recent.pages.fetchNextPage();
                  }}
                  className="min-h-11 rounded-xl px-3 text-[0.8125rem] font-medium text-accent hover:underline"
                >
                  {t("history.showMore")}
                </button>
              )}
            </Group>
          )}
        </>
      )}
    </div>
  );
}
