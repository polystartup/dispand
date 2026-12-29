import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Check, CircleAlert, LoaderCircle, MessageCircleQuestionMark, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { conversationTarget, type Conversation, useAgentAndPerson } from "../../lib/conversation-link.ts";
import { useFormat } from "../../lib/format.ts";
import { useChangedFrom } from "../../lib/changed-from.ts";
import { type ConversationFilter as ConversationFilterValue, saveFilter, savedFilter } from "../../lib/conversation-filter.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { AgentActivity } from "./AgentActivity.tsx";
import { ConversationFilter } from "./ConversationFilter.tsx";
import { cn } from "@/lib/utils";

/** How many conversations show at first, and how many more each time the person asks. */
const PAGE = 10;
/** As many as the server gives (`runs.conversations`), of the reader's own and of those others share. */
const MAX = 1000;
const MAX_OTHERS = 100;
const icons = { approval: ShieldCheck, question: MessageCircleQuestionMark, failed: CircleAlert, working: LoaderCircle, completed: Check };

function ConversationRow({ row, today, onNavigate }: { row: Conversation; today: string; onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const format = useFormat();
  // By its run: one just started on the page has no agent in its address yet.
  const open = useSearch({ strict: false, select: (search) => search.run }) === row.id;
  const Icon = icons[row.state as keyof typeof icons];
  // Seen finishing here: the spinner resolves into the check. One already done when listed just shows it.
  const resolved = useChangedFrom(row.state) === "working" && row.state === "completed";
  const status = t(`history.state.${row.state}`);
  const agent = useAgentAndPerson()(row);
  // An icon says it alone only for work under way or done.
  const inWords = row.state !== "working" && row.state !== "completed";
  const time = row.activityAt.toDateString() === today ? format.time(row.activityAt) : format.date(row.activityAt, { month: "short", day: "numeric" });
  return (
    <Link
      {...conversationTarget(row)}
      onClick={onNavigate}
      aria-current={open ? "page" : undefined}
      className={cn("block rounded-2xl px-3 py-2.5 hover:bg-hover", open && "bg-paper shadow-card")}
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="min-w-[4ch] flex-1 truncate text-[0.9375rem] font-medium leading-5 text-fg">{row.title ?? t("history.untitled")}</span>
        <time
          title={format.dateTime(row.activityAt)}
          dateTime={row.activityAt.toISOString()}
          className="ml-auto shrink-0 text-[0.8125rem] tabular-nums text-muted"
        >
          {time}
        </time>
      </span>
      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[0.8125rem] text-muted">
        <span className="min-w-0 truncate" title={agent}>
          {agent}
        </span>
        {/* The reader's own: someone else's is in the list only because it is shared. */}
        {row.scope === "personal" && row.shared && <span className="shrink-0">{t("history.shared")}</span>}
        <span className="inline-flex max-w-[75%] shrink-0 items-center gap-1">
          <span className="grid shrink-0 *:[grid-area:1/1]">
            {resolved && (
              <LoaderCircle
                aria-hidden
                size={13}
                data-resolving=""
                className="ease-[cubic-bezier(.16,1,.3,1)] motion-safe:animate-out motion-safe:fade-out motion-safe:zoom-out-45 motion-safe:duration-125 motion-safe:fill-mode-forwards motion-reduce:hidden"
              />
            )}
            {Icon && (
              <Icon
                aria-hidden
                size={13}
                className={cn(
                  row.state === "failed" && "text-danger",
                  row.state === "working" && "motion-safe:animate-spin",
                  resolved &&
                    "ease-[cubic-bezier(.16,1,.3,1)] motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-72 motion-safe:duration-165 motion-safe:delay-60 motion-safe:fill-mode-backwards",
                )}
              />
            )}
          </span>
          <span className={inWords ? "min-w-0 [overflow-wrap:anywhere]" : "sr-only"}>{status}</span>
        </span>
      </span>
    </Link>
  );
}

/** The rows of one audience; `more` shows more of them, the first of those taking the focus. */
function Audience({ rows, today, onNavigate, more }: Readonly<{ rows: Conversation[]; today: string; onNavigate: () => void; more?: () => void }>) {
  const { t } = useTranslation("shell");
  const group = useRef<HTMLDivElement>(null);
  // Where the rows asked for begin: the first one takes the focus once there, as the button may be gone by then.
  const from = useRef<number | null>(null);
  useEffect(() => {
    if (from.current === null || rows.length <= from.current) return;
    group.current?.querySelectorAll("a")[from.current]?.focus();
    from.current = null;
  }, [rows.length]);
  return (
    <div ref={group}>
      {rows.map((row) => (
        <ConversationRow key={row.id} row={row} today={today} onNavigate={onNavigate} />
      ))}
      {more && (
        <button
          type="button"
          onClick={() => {
            from.current = rows.length;
            more();
          }}
          className="min-h-11 rounded-xl px-3 text-[0.8125rem] font-medium text-accent hover:underline"
        >
          {t("history.showMore")}
        </button>
      )}
    </div>
  );
}

/**
 * Whose conversations the sidebar shows, as the person last chose it on this device: their own (the default), those others
 * share, or one agent's work, of those they may open. An agent they can no longer open, or deleted, falls back to their own.
 */
function useFilter(workspaceId: string, agents: { id: string }[] | undefined, failed: boolean) {
  const [chosen, setChosen] = useState<{ workspaceId: string; filter: ConversationFilterValue }>(() => ({ workspaceId, filter: savedFilter(workspaceId) }));
  // Another workspace: its own choice.
  const filter = chosen.workspaceId === workspaceId ? chosen.filter : savedFilter(workspaceId);
  const agentId = filter.startsWith("agent:") ? filter.slice("agent:".length) : null;
  // Unread agents leave the person's own to show, and the choice kept; an agent no longer theirs to open is forgotten too.
  const gone = !!agentId && (failed || (!!agents && !agents.some((a) => a.id === agentId)));
  const forgotten = gone && !failed;
  useEffect(() => {
    if (forgotten) saveFilter(workspaceId, "personal");
  }, [forgotten, workspaceId]);
  return {
    filter: gone ? ("personal" as const) : filter,
    agentId: gone ? null : agentId,
    choose: (next: ConversationFilterValue) => {
      saveFilter(workspaceId, next);
      setChosen({ workspaceId, filter: next });
    },
  };
}

export function SidebarConversations({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const region = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (!region.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(region.current);
    return () => observer.disconnect();
  }, []);
  const workspaceId = useWorkspaces().current?.workspaceId ?? "";
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: visible });
  // The agents at work: their running and waiting runs the person may open, one page of them.
  const atWork = useQuery({ ...orpc.runs.list.queryOptions({ input: { underWay: true } }), enabled: visible, refetchInterval: 30_000 });
  const { filter, agentId, choose } = useFilter(workspaceId, agents.data, agents.isError);
  const [shown, setShown] = useState(PAGE);
  const [shownOthers, setShownOthers] = useState(PAGE);
  // One past those shown says whether there are more.
  const own = Math.min(shown + 1, MAX);
  const others = Math.min(shownOthers + 1, MAX_OTHERS);
  const feed = useQuery({
    ...orpc.runs.conversations.queryOptions({
      input: filter === "workspace" ? { own: 1, others } : { own },
      enabled: visible && !agentId,
      refetchInterval: 30_000,
    }),
    placeholderData: keepPreviousData,
    // The day those rows are read on: the query's own time is 0 while the previous rows stand in for more.
    select: (rows) => ({ rows, today: new Date().toDateString() }),
  });
  // A refused or failed read leaves nothing of the last one.
  const all = (!feed.isError && feed.data?.rows) || [];
  const scope = filter === "workspace" ? "workspace" : "personal";
  const rows = all.filter((row) => row.scope === scope);
  const count = new Map<string, number>();
  for (const run of atWork.data ?? []) if (run.agentId) count.set(run.agentId, (count.get(run.agentId) ?? 0) + 1);
  const choices = (agents.data ?? []).map((a) => ({ id: a.id, name: a.name, atWork: count.get(a.id) ?? 0 }));
  const agent = agentId ? choices.find((a) => a.id === agentId) : undefined;
  const limit = scope === "personal" ? shown : shownOthers;
  const more =
    rows.length > limit || feed.isPlaceholderData ? () => (scope === "personal" ? setShown(shown + PAGE) : setShownOthers(shownOthers + PAGE)) : undefined;
  return (
    <section ref={region} aria-label={t("history.heading")} className="mt-6">
      <h2 className="px-3 pb-1 text-[0.9375rem] font-semibold text-fg">{t("history.heading")}</h2>
      <div className="pb-1">
        <ConversationFilter value={filter} agents={choices} more={!!atWork.data?.at(-1)?.next} onChange={choose} />
      </div>
      {agent ? (
        <AgentActivity key={agent.id} agent={agent} visible={visible} onNavigate={onNavigate} />
      ) : (
        <>
          {feed.isError ? (
            <div className="px-3 text-[0.8125rem] text-muted">
              <p role="status">{t("history.failed")}</p>
              <button type="button" onClick={() => void feed.refetch()} className="min-h-11 text-accent hover:underline">
                {t("history.retry")}
              </button>
            </div>
          ) : feed.isPending ? (
            <p role="status" className="px-3 py-2 text-[0.8125rem] text-muted">
              {t("history.loading")}
            </p>
          ) : (
            !rows.length && <p className="px-3 pb-2 text-[0.8125rem] text-faint">{t(scope === "personal" ? "history.empty" : "history.noneShared")}</p>
          )}
          <Audience rows={rows.slice(0, limit)} today={feed.data?.today ?? ""} onNavigate={onNavigate} more={more} />
          {/* Under the reader's own: Your work lists no one else's. */}
          {scope === "personal" && (
            <Link
              to="/work"
              onClick={onNavigate}
              className="inline-flex min-h-11 items-center rounded-xl px-3 text-[0.8125rem] font-medium text-accent hover:underline"
            >
              {t("history.viewAll")}
            </Link>
          )}
        </>
      )}
    </section>
  );
}
