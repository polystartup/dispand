import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { FileText, House, Search, SquarePen } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { NEW_CONVERSATION, useChatSessions } from "../../lib/chat-sessions-context.ts";
import type { Language } from "../../lib/i18n.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { InboxRow } from "./NotificationsBell.tsx";
import { SidebarConversations } from "./SidebarConversations.tsx";
import { UserMenu } from "./UserMenu.tsx";

const row = "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-[14px] text-fg transition hover:bg-hover";
const active = { className: `${row} bg-active font-medium`, "aria-current": "page" } as const;

export function Sidebar({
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
  const sessions = useChatSessions();
  const navigate = useNavigate();
  const pagesHeading = useId(); // the phone's drawer holds a second sidebar
  return (
    <div className="flex h-full flex-col px-3 pb-3 pt-4">
      <div className="spectrum-header relative mb-2 flex items-center justify-between px-3 pb-3">
        <span className="text-xl font-semibold tracking-[-0.03em] lowercase">Dispand</span>
        <button
          type="button"
          onClick={(event) => onSearch(event.currentTarget)}
          aria-label={t("search:title")}
          title={t("search:title")}
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+k Meta+k"
          className="grid size-11 place-items-center rounded-lg text-muted hover:bg-hover"
        >
          <Search size={17} aria-hidden />
        </button>
      </div>
      <nav aria-label={t("main")} className="-m-1.5 min-h-0 flex-1 overflow-y-auto p-1.5">
        <button
          type="button"
          className={`${row} mb-1 font-medium`}
          onClick={() => {
            sessions.newAssistantConversation();
            onNavigate();
            void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION } });
          }}
        >
          <SquarePen size={17} className="text-accent" aria-hidden />
          {t("assistant:newConversation")}
        </button>
        <Link to="/" activeOptions={{ exact: true }} className={row} activeProps={active} onClick={onNavigate}>
          <House size={17} className="text-accent" aria-hidden />
          {t("nav.home")}
        </Link>
        <InboxRow onNavigate={onNavigate} />
        {pinned && pinned.length > 0 && (
          <section aria-labelledby={pagesHeading} className="mt-4 border-t border-line pt-4">
            <h2 id={pagesHeading} className="px-3 pb-1 text-[13px] font-semibold text-fg">
              {t("nav.pages")}
            </h2>
            {pinned.map((p) => (
              <Link key={p.id} to="/p/$pageId" params={{ pageId: p.id }} className={row} activeProps={active} onClick={onNavigate}>
                <FileText size={17} className="shrink-0 text-accent" aria-hidden />
                <span className="truncate">{p.title}</span>
              </Link>
            ))}
          </section>
        )}
        <SidebarConversations onNavigate={onNavigate} />
      </nav>
      <div className="border-t border-line pt-2">
        <UserMenu onSearch={onSearch} user={user} workspace={current} onNavigate={onNavigate} />
      </div>
    </div>
  );
}
