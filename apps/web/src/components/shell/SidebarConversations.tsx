import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronRight, CircleAlert, LoaderCircle, MessageCircleQuestionMark, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { conversationTarget, type Conversation, useAgentAndPerson } from "../../lib/conversation-link.ts";
import { useFormat } from "../../lib/format.ts";
import { cn } from "@/lib/utils";

const icons = { approval: ShieldCheck, question: MessageCircleQuestionMark, failed: CircleAlert, working: LoaderCircle, completed: Check };

function ConversationRow({ row, today, onNavigate }: { row: Conversation; today: string; onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const format = useFormat();
  // By its run: one just started on the page has no agent in its address yet.
  const open = useSearch({ strict: false, select: (search) => search.run }) === row.id;
  const Icon = icons[row.state as keyof typeof icons];
  const status = t(`history.state.${row.state}`);
  const agent = useAgentAndPerson()(row);
  const needsAttention = row.state === "approval" || row.state === "question" || row.state === "failed";
  const time = row.activityAt.toDateString() === today ? format.time(row.activityAt) : format.date(row.activityAt, { month: "short", day: "numeric" });
  return (
    <Link
      {...conversationTarget(row)}
      onClick={onNavigate}
      aria-current={open ? "page" : undefined}
      className={cn("block rounded-lg px-3 py-2 hover:bg-hover", open && "bg-active")}
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="min-w-[4ch] flex-1 truncate text-sm leading-5 text-fg">{row.title ?? t("history.untitled")}</span>
        <time title={format.dateTime(row.activityAt)} dateTime={row.activityAt.toISOString()} className="ml-auto shrink-0 text-xs tabular-nums text-muted">
          {time}
        </time>
      </span>
      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted">
        <span className="min-w-0 truncate" title={agent}>
          {agent}
        </span>
        {/* The reader's own: someone else's is in the list only because it is shared. */}
        {row.scope === "personal" && row.shared && <span className="shrink-0">{t("history.shared")}</span>}
        <span className="inline-flex max-w-[75%] shrink-0 items-center gap-1">
          {Icon && (
            <Icon
              aria-hidden
              size={13}
              className={`shrink-0 ${row.state === "failed" ? "text-danger" : ""} ${row.state === "working" ? "motion-safe:animate-spin" : ""}`}
            />
          )}
          <span className={needsAttention ? "min-w-0 [overflow-wrap:anywhere]" : "sr-only"}>{status}</span>
        </span>
      </span>
    </Link>
  );
}

/** One group of the list, gone when it has nothing. */
function Audience({ scope, all, today, onNavigate }: Readonly<{ scope: Conversation["scope"]; all: Conversation[]; today: string; onNavigate: () => void }>) {
  const { t } = useTranslation("shell");
  const rows = all.filter((row) => row.scope === scope);
  const [expanded, setExpanded] = useState(true);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  if (!rows.length) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-9 w-full items-center gap-1 rounded-lg px-3 text-left text-xs font-medium text-muted hover:bg-hover"
      >
        <Chevron size={14} aria-hidden />
        {t(`history.${scope}`)}
      </button>
      {expanded && rows.map((row) => <ConversationRow key={row.id} row={row} today={today} onNavigate={onNavigate} />)}
    </div>
  );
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
  const feed = useQuery(orpc.runs.conversations.queryOptions({ input: {}, enabled: visible, refetchInterval: 30_000 }));
  // A refused or failed read leaves nothing of the last one.
  const group = { all: (!feed.isError && feed.data) || [], today: new Date(feed.dataUpdatedAt).toDateString(), onNavigate };
  return (
    <section ref={region} aria-label={t("history.heading")} className="mt-4 border-t border-line pt-4">
      <h2 className="px-3 pb-1 text-[13px] font-semibold text-fg">{t("history.heading")}</h2>
      {feed.isError ? (
        <div className="px-3 text-xs text-muted">
          <p role="status">{t("history.failed")}</p>
          <button type="button" onClick={() => void feed.refetch()} className="min-h-9 text-accent hover:underline">
            {t("history.retry")}
          </button>
        </div>
      ) : feed.isPending ? (
        <p role="status" className="px-3 py-2 text-xs text-muted">
          {t("history.loading")}
        </p>
      ) : (
        !feed.data.length && <p className="px-3 pb-2 text-xs text-faint">{t("history.empty")}</p>
      )}
      <Audience scope="personal" {...group} />
      {/* Under the reader's own: Your work lists no one else's. */}
      <Link to="/work" onClick={onNavigate} className="inline-flex min-h-9 items-center rounded-lg px-3 text-xs font-medium text-accent hover:underline">
        {t("history.viewAll")}
      </Link>
      <Audience scope="workspace" {...group} />
    </section>
  );
}
