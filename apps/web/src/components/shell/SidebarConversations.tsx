import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronRight, CircleAlert, LoaderCircle, MessageCircleQuestionMark, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { conversationTarget, type Conversation, useAgentAndPerson } from "../../lib/conversation-link.ts";
import { useFormat } from "../../lib/format.ts";
import { useChangedFrom } from "../../lib/changed-from.ts";
import { cn } from "@/lib/utils";

/** How many of the reader's own conversations show at first, and how many more each time they ask. */
const PAGE = 10;
/** As many as the server gives (`runs.conversations`). */
const MAX = 1000;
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

/** One group of the list, gone when it has nothing; `more` shows more of it. */
function Audience({
  scope,
  all,
  today,
  onNavigate,
  more,
}: Readonly<{ scope: Conversation["scope"]; all: Conversation[]; today: string; onNavigate: () => void; more?: () => void }>) {
  const { t } = useTranslation("shell");
  const rows = all.filter((row) => row.scope === scope);
  const [expanded, setExpanded] = useState(true);
  const group = useRef<HTMLDivElement>(null);
  // Where the rows asked for begin: the first one takes the focus once there, as the button may be gone by then.
  const from = useRef<number | null>(null);
  useEffect(() => {
    if (from.current === null || rows.length <= from.current) return;
    group.current?.querySelectorAll("a")[from.current]?.focus();
    from.current = null;
  }, [rows.length]);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  if (!rows.length) return null;
  return (
    <div ref={group}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-11 w-full items-center gap-1 rounded-xl px-3 text-left text-[0.8125rem] font-medium text-muted hover:bg-hover"
      >
        <Chevron size={14} aria-hidden />
        {t(`history.${scope}`)}
      </button>
      {expanded && rows.map((row) => <ConversationRow key={row.id} row={row} today={today} onNavigate={onNavigate} />)}
      {expanded && more && (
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
  const [shown, setShown] = useState(PAGE);
  // One past those shown says whether there are more.
  const own = Math.min(shown + 1, MAX);
  const feed = useQuery({
    ...orpc.runs.conversations.queryOptions({ input: { own }, enabled: visible, refetchInterval: 30_000 }),
    placeholderData: keepPreviousData,
    // The day those rows are read on: the query's own time is 0 while the previous rows stand in for more.
    select: (rows) => ({ rows, today: new Date().toDateString() }),
  });
  // A refused or failed read leaves nothing of the last one.
  const all = (!feed.isError && feed.data?.rows) || [];
  const mine = all.filter((row) => row.scope === "personal");
  const group = { today: feed.data?.today ?? "", onNavigate };
  return (
    <section ref={region} aria-label={t("history.heading")} className="mt-6">
      <h2 className="px-3 pb-1 text-[0.9375rem] font-semibold text-fg">{t("history.heading")}</h2>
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
        !feed.data.rows.length && <p className="px-3 pb-2 text-[0.8125rem] text-faint">{t("history.empty")}</p>
      )}
      <Audience
        scope="personal"
        all={mine.slice(0, shown)}
        more={mine.length > shown || feed.isPlaceholderData ? () => setShown(shown + PAGE) : undefined}
        {...group}
      />
      {/* Under the reader's own: Your work lists no one else's. */}
      <Link
        to="/work"
        onClick={onNavigate}
        className="inline-flex min-h-11 items-center rounded-xl px-3 text-[0.8125rem] font-medium text-accent hover:underline"
      >
        {t("history.viewAll")}
      </Link>
      <Audience scope="workspace" all={all} {...group} />
    </section>
  );
}
