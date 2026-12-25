import shell from "#web-shell";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FileText, Search, SquarePen, Table2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useChangedFrom } from "../../lib/changed-from.ts";
import { NEW_CONVERSATION, useChatSessions } from "../../lib/chat-sessions-context.ts";
import type { Language } from "../../lib/i18n.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { isReader } from "../../lib/roles.ts";
import { DispandWordmark } from "./DispandWordmark.tsx";
import { InboxRow } from "./NotificationsBell.tsx";
import { ShellPlace, useShellText } from "./ShellPlace.tsx";
import { SidebarConversations } from "./SidebarConversations.tsx";
import { UserMenu } from "./UserMenu.tsx";

const row = "flex min-h-11 w-full items-center gap-3 rounded-2xl px-3 py-2 text-left text-[0.96875rem] font-medium text-fg transition hover:bg-hover";
const active = { className: `${row} bg-paper shadow-card`, "aria-current": "page" } as const;

/** What a Read-only person sees: Data and Pages, and their account menu. Nothing here asks the server for what a reader is refused. */
function ReaderSidebar({ user, onNavigate }: { user: SidebarProps["user"]; onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const { current } = useWorkspaces();
  return (
    <div className="flex h-full flex-col px-4 pb-3 pt-4">
      <div className="spectrum-header relative mb-5 flex items-center justify-between px-3 pb-3">
        <DispandWordmark className="w-26 md:w-36" />
      </div>
      <nav aria-label={t("main")} className="-m-1.5 min-h-0 flex-1 overflow-y-auto p-1.5">
        <Link to="/settings/data" className={`${row} mt-1`} activeProps={active} onClick={onNavigate}>
          <Table2 size={18} className="shrink-0 text-fg" aria-hidden />
          {t("nav.data")}
        </Link>
        <Link to="/settings/pages" className={`${row} mt-1`} activeProps={active} onClick={onNavigate}>
          <FileText size={18} className="shrink-0 text-fg" aria-hidden />
          {t("nav.pages")}
        </Link>
      </nav>
      <div className="pt-2">
        <UserMenu user={user} workspace={current} onNavigate={onNavigate} />
      </div>
    </div>
  );
}

type SidebarProps = {
  user: { name: string; email: string; language: Language | null };
  onNavigate: () => void;
  onSearch: (opener: HTMLElement) => void;
};

export function Sidebar(props: SidebarProps) {
  const { current } = useWorkspaces();
  return isReader(current?.role) ? <ReaderSidebar user={props.user} onNavigate={props.onNavigate} /> : <FullSidebar {...props} />;
}

function FullSidebar({
  user,
  onNavigate,
  onSearch,
}: {
  user: { name: string; email: string; language: Language | null };
  onNavigate: () => void;
  onSearch: (opener: HTMLElement) => void;
}) {
  const { t } = useTranslation(["shell", "assistant", "search"]);
  const { current } = useWorkspaces();
  const pages = useQuery(orpc.pages.list.queryOptions());
  const pinned = pages.data?.flatMap((p) => (p.pinnedAt ? [{ ...p, pinnedAt: p.pinnedAt }] : [])).sort((a, b) => a.pinnedAt.getTime() - b.pinnedAt.getTime());
  // Pinned since this sidebar loaded them: it opens a space for the page. Those there at first just show.
  const pinnedBefore = useChangedFrom(pinned?.map((p) => p.id).join(" "));
  const sessions = useChatSessions();
  const shellText = useShellText();
  const Notice = shell.notice;
  return (
    <div className="flex h-full flex-col px-4 pb-3 pt-4">
      <div className="spectrum-header relative mb-5 flex items-center justify-between px-3 pb-3">
        <DispandWordmark className="w-26 md:w-36" />
        <button
          type="button"
          onClick={(event) => onSearch(event.currentTarget)}
          aria-label={t("search:title")}
          title={t("search:title")}
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+k Meta+k"
          className="grid size-11 place-items-center rounded-lg text-muted hover:bg-hover"
        >
          <Search size={18} aria-hidden />
        </button>
      </div>
      {Notice && (
        <ShellPlace fallback={() => null}>
          <Notice t={shellText} />
        </ShellPlace>
      )}
      <nav aria-label={t("main")} className="-m-1.5 min-h-0 flex-1 overflow-y-auto p-1.5">
        {/* A link, not a button: a click before the page is hydrated still goes there. */}
        <Link
          to="/assistant"
          search={{ run: NEW_CONVERSATION }}
          className={`${row} mb-1 inset-ring inset-ring-fg/25`}
          onClick={(event) => {
            // A click that opens another tab leaves this one's draft alone.
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            sessions.newAssistantConversation();
            onNavigate();
          }}
        >
          <SquarePen size={18} className="text-fg" aria-hidden />
          {t("assistant:newConversation")}
        </Link>
        <InboxRow onNavigate={onNavigate} />
        {pinned?.map((p) => (
          <Link
            key={p.id}
            to="/p/$pageId"
            params={{ pageId: p.id }}
            className={`${row} mt-1 ${pinnedBefore !== undefined && !pinnedBefore.split(" ").includes(p.id) ? "overflow-hidden motion-safe:animate-[row-open_230ms_cubic-bezier(.16,1,.3,1)_100ms_backwards]" : ""}`}
            activeProps={active}
            onClick={onNavigate}
          >
            <FileText size={18} className="shrink-0 text-fg" aria-hidden />
            <span className="truncate">{p.title}</span>
          </Link>
        ))}
        <SidebarConversations onNavigate={onNavigate} />
      </nav>
      <div className="pt-2">
        <UserMenu onSearch={onSearch} user={user} workspace={current} onNavigate={onNavigate} />
      </div>
    </div>
  );
}
