import { createFileRoute, Outlet, redirect, useRouter, useRouterState } from "@tanstack/react-router";
import { Menu, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { usePendingQuestionsStream } from "../components/shell/NotificationsBell.tsx";
import { WhatWaitsHost } from "../components/spending/WhatWaits.tsx";
import { ChatSessionsProvider } from "../lib/chat-sessions.tsx";
import { NoWorkspace } from "../components/shell/NoWorkspace.tsx";
import { isWorkspaceSearchShortcut, WorkspaceSearch, type AccountAction } from "../components/shell/WorkspaceSearch.tsx";
import { Sidebar } from "../components/shell/Sidebar.tsx";
import { AuthCard } from "../components/auth/AuthCard.tsx";
import { Button } from "@/components/ui/button";
import { UserMenu } from "../components/shell/UserMenu.tsx";
import { WorkspaceSwitcherSlot } from "../components/shell/WorkspaceSwitcher.tsx";
import { forgetHandover } from "../lib/handover-notice.ts";
import { useSessionChange } from "../lib/sign-out-signal.ts";
import { forgetRefusals, safeLink, useOrganizationRefusal, type OrganizationRefusal } from "../lib/organization-refusal.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app")({
  beforeLoad: ({ context, location }) => {
    const { needsSetup, user } = context.auth;
    if (needsSetup) throw redirect({ to: "/setup" });
    // Sign-in comes back to this page's path and search; Home is where it lands anyway.
    if (!user) throw redirect({ to: "/login", search: location.pathname === "/" ? {} : { redirect: location.pathname + location.searchStr } });
    return { user };
  },
  component: AppShell,
});

/**
 * The signed-in page, or a whole page saying the install refuses the tab's organization: the shell
 * unmounts with it, so its streams, polls and queries into that organization stop.
 */
function AppShell() {
  const { workspaces, current } = useWorkspaces();
  const organizationId = current?.organizationId;
  const refusal = useOrganizationRefusal(organizationId);
  // Another organization, or this one again later, asks the server anew.
  useEffect(() => forgetRefusals, [organizationId]);
  const { user } = Route.useRouteContext();
  // Signed out in another tab: this one leaves its screen (who to contact, say) before anyone else reads it.
  const replaced = useSessionChange();
  // Handed ownership over and left with no workspace: said once, until the person has one again.
  useEffect(() => {
    if (workspaces.length) forgetHandover();
  }, [workspaces.length]);
  if (replaced) return null;
  if (!workspaces.length) return <NoWorkspace user={user} />;
  return refusal ? <Refused refusal={refusal} /> : <Shell />;
}

function Refused({ refusal }: { refusal: OrganizationRefusal }) {
  const { t } = useTranslation(["shell", "messages"]);
  const { user } = Route.useRouteContext();
  const { current } = useWorkspaces();
  const href = safeLink(refusal.link);
  return (
    <AuthCard title={t("refused.title")} subtitle={refusal.message || t("messages:organization.refused")}>
      <div className="space-y-3">
        {href && (
          <Button asChild className="w-full">
            <a href={href}>{t("refused.link")}</a>
          </Button>
        )}
        {/* Once: the shell comes back and its calls ask again. */}
        <Button type="button" variant="outline" className="w-full" onClick={forgetRefusals}>
          {t("refused.retry")}
        </Button>
        <WorkspaceSwitcherSlot />
        <UserMenu user={user} workspace={current} />
      </div>
    </AuthCard>
  );
}

function Shell() {
  const { t } = useTranslation(["shell", "search"]);
  const { user } = Route.useRouteContext();
  const assistant = useRouterState({ select: (state) => state.location.pathname === "/assistant" });
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const leaveDrawerForResult = useRef(false);
  const [search, setSearch] = useState<{ opener?: HTMLElement } | null>(null);
  const [account, setAccount] = useState<{ action: AccountAction; mobile: boolean } | null>(null);
  const openSearch = (opener: HTMLElement) => {
    setAccount(null);
    setSearch({ opener });
  };
  const clearAction = () => setAccount(null);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isWorkspaceSearchShortcut(event)) return;
      event.preventDefault();
      // Search can open from the navigation drawer. Other dialogs keep the keyboard until dismissed.
      if (document.querySelector('[data-state="open"]:is([data-slot="dialog-content"], [data-slot="sheet-content"]):not([data-navigation-drawer])')) return;
      setAccount(null);
      setSearch({});
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  usePendingQuestionsStream();

  // The sheet is a mobile-only dialog: close it when the viewport becomes desktop-sized.
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const onChange = () => {
      if (desktop.matches) setOpen(false);
      setAccount(null);
    };
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, []);

  // One Sheet around trigger and content, so Radix returns focus to the trigger on close.
  return (
    <ChatSessionsProvider key={user.email}>
      <WorkspaceSearch
        open={!!search}
        opener={search?.opener}
        onOpenChange={(next) => !next && setSearch(null)}
        person={user}
        onSelectResult={() => {
          leaveDrawerForResult.current = open;
          setOpen(false);
        }}
        onAccountAction={(action) => {
          const mobile = !window.matchMedia("(min-width: 768px)").matches;
          if (mobile) {
            leaveDrawerForResult.current = false;
            setOpen(true);
          }
          setAccount({ action, mobile });
        }}
      />
      <Sheet
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) clearAction();
        }}
      >
        <div className="min-h-dvh md:pl-64">
          <header className={`sticky top-0 z-20 flex h-12 items-center gap-2 bg-surface px-3 md:hidden ${open ? "" : "spectrum-header"}`}>
            <SheetTrigger asChild>
              <button type="button" aria-label={t("openMenu")} className="grid size-11 place-items-center rounded-lg text-fg transition hover:bg-hover">
                <Menu size={20} aria-hidden />
              </button>
            </SheetTrigger>
            <span className="flex-1 text-xl font-semibold tracking-[-0.03em] lowercase">Dispand</span>
            <button
              type="button"
              onClick={(event) => openSearch(event.currentTarget)}
              aria-label={t("search:title")}
              aria-haspopup="dialog"
              className="grid size-11 place-items-center rounded-lg text-muted hover:bg-hover"
            >
              <Search size={17} aria-hidden />
            </button>
          </header>

          <aside aria-label={t("sidebar")} className="fixed inset-y-0 left-0 z-40 hidden w-64 border-r border-line bg-surface md:block">
            <Sidebar
              user={user}
              onNavigate={() => {}}
              onSearch={openSearch}
              accountAction={account?.mobile === false ? account.action : undefined}
              clearAction={clearAction}
            />
          </aside>

          <SheetContent
            data-navigation-drawer=""
            onCloseAutoFocus={(event) => {
              if (leaveDrawerForResult.current) event.preventDefault();
              leaveDrawerForResult.current = false;
            }}
            onOpenAutoFocus={(event) => {
              if (account?.mobile) event.preventDefault();
            }}
            side="left"
            showCloseButton={false}
            className="w-64 max-w-[85vw] gap-0 border-0 p-0 md:hidden"
          >
            <SheetTitle className="sr-only">{t("menu")}</SheetTitle>
            <SheetDescription className="sr-only">{t("navigation")}</SheetDescription>
            <Sidebar
              user={user}
              onNavigate={() => setOpen(false)}
              onSearch={openSearch}
              accountAction={account?.mobile ? account.action : undefined}
              clearAction={clearAction}
            />
          </SheetContent>

          <main
            tabIndex={-1}
            className={assistant ? "flex h-[calc(100dvh-3rem)] min-h-0 flex-col overflow-hidden md:h-dvh" : "mx-auto max-w-4xl px-5 py-8 md:px-12 md:py-14"}
          >
            <WhatWaitsHost navigations={router}>
              <Outlet />
            </WhatWaitsHost>
          </main>
        </div>
      </Sheet>
    </ChatSessionsProvider>
  );
}
