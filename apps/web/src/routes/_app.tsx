import { createFileRoute, Outlet, redirect, useRouter, useRouterState } from "@tanstack/react-router";
import { Menu, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DispandWordmark } from "../components/shell/DispandWordmark.tsx";
import { usePendingQuestionsStream } from "../components/shell/NotificationsBell.tsx";
import { WhatWaitsHost } from "../components/spending/WhatWaits.tsx";
import { ChatSessionsProvider } from "../lib/chat-sessions.tsx";
import { NoWorkspace } from "../components/shell/NoWorkspace.tsx";
import { isWorkspaceSearchShortcut, WorkspaceSearch } from "../components/shell/WorkspaceSearch.tsx";
import { ProfileDialog } from "../components/shell/ProfileDialog.tsx";
import { Sidebar } from "../components/shell/Sidebar.tsx";
import { AuthCard } from "../components/auth/AuthCard.tsx";
import { Button } from "@/components/ui/button";
import { type LinkReturnProps, UserMenu } from "../components/shell/UserMenu.tsx";
import { WorkspaceSwitcherSlot } from "../components/shell/WorkspaceSwitcher.tsx";
import { forgetHandover } from "../lib/handover-notice.ts";
import { useSessionChange } from "../lib/sign-out-signal.ts";
import { forgetRefusals, safeLink, useOrganizationRefusal, type OrganizationRefusal } from "../lib/organization-refusal.ts";
import { linkReturn, withoutLinkReturn } from "../lib/link-return.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app")({
  beforeLoad: ({ context, location }) => {
    const { needsSetup, user } = context.auth;
    if (needsSetup) throw redirect({ to: "/setup" });
    // Sign-in comes back to this page's path and search; `/` is where it lands anyway.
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
  // Back from linking a provider: Your profile opens with what came of it, once, on whichever of these pages shows.
  const router = useRouter();
  const [returned, setReturned] = useState(() => linkReturn(router.state.location.searchStr, user.email));
  useEffect(() => {
    if (!returned) return;
    window.history.replaceState(null, "", withoutLinkReturn(window.location.pathname, window.location.search));
  }, [returned]);
  const link = { returned: returned ?? undefined, onReturnRead: () => setReturned(null) };
  if (replaced) return null;
  if (!workspaces.length) return <NoWorkspace user={user} {...link} />;
  return refusal ? <Refused refusal={refusal} {...link} /> : <Shell {...link} />;
}

function Refused({ refusal, ...link }: { refusal: OrganizationRefusal } & LinkReturnProps) {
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
        <UserMenu user={user} workspace={current} {...link} />
      </div>
    </AuthCard>
  );
}

function Shell({ returned, onReturnRead }: LinkReturnProps) {
  const { t } = useTranslation(["shell", "search"]);
  const { user } = Route.useRouteContext();
  // From the rendered matches, not `location`: that one changes when a navigation starts, before the next page shows.
  const assistant = useRouterState({ select: (state) => state.matches.some((match) => match.routeId === "/_app/assistant") });
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const leaveDrawerForResult = useRef(false);
  const [search, setSearch] = useState<{ opener?: HTMLElement } | null>(null);
  const openSearch = (opener: HTMLElement) => setSearch({ opener });
  const profileOpener = useRef<HTMLElement>(null);
  const [profile, setProfile] = useState(!!returned);
  const openProfile = (opener: HTMLElement) => {
    profileOpener.current = opener;
    setProfile(true);
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isWorkspaceSearchShortcut(event)) return;
      event.preventDefault();
      // Search can open from the navigation drawer. Other dialogs keep the keyboard until dismissed.
      if (document.querySelector('[data-state="open"]:is([data-slot="dialog-content"], [data-slot="sheet-content"]):not([data-navigation-drawer])')) return;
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
      />
      {/* Outside the drawer, which closes itself when a phone is rotated: the profile may be showing backup codes. */}
      <ProfileDialog
        open={profile}
        onOpenChange={(next) => {
          setProfile(next);
          if (!next) onReturnRead?.();
        }}
        returnFocus={() => profileOpener.current?.focus()}
        returned={returned}
      />
      <Sheet open={open} onOpenChange={setOpen}>
        <div className="min-h-dvh md:pl-[calc(16rem+env(safe-area-inset-left))]">
          <header
            data-sky-header
            className={`sticky top-0 z-20 box-content flex h-12 items-center pt-[var(--top-gap)] gap-2 px-3 md:hidden ${open ? "" : "spectrum-header"}`}
          >
            <SheetTrigger asChild>
              <button type="button" aria-label={t("openMenu")} className="grid size-11 place-items-center rounded-lg text-fg transition hover:bg-hover">
                <Menu size={20} aria-hidden />
              </button>
            </SheetTrigger>
            <DispandWordmark className="w-21" />
            <button
              type="button"
              onClick={(event) => openSearch(event.currentTarget)}
              aria-label={t("search:title")}
              aria-haspopup="dialog"
              className="ml-auto grid size-11 place-items-center rounded-lg text-muted hover:bg-hover"
            >
              <Search size={17} aria-hidden />
            </button>
          </header>

          <aside
            aria-label={t("sidebar")}
            className="fixed inset-y-0 left-0 z-40 hidden w-[calc(16rem+env(safe-area-inset-left))] pl-[env(safe-area-inset-left)] md:block"
          >
            <Sidebar user={user} onNavigate={() => {}} onSearch={openSearch} onProfile={openProfile} />
          </aside>

          <SheetContent
            data-navigation-drawer=""
            onCloseAutoFocus={(event) => {
              if (leaveDrawerForResult.current) event.preventDefault();
              leaveDrawerForResult.current = false;
            }}
            side="left"
            showCloseButton={false}
            data-workspace-canvas
            // Over a still page, under a light veil; it closes faster than it opens. The veil is an image: Safari would tint its bars with a color.
            overlayClassName="bg-transparent bg-[linear-gradient(rgb(28_33_56/0.19),rgb(28_33_56/0.19))] dark:bg-[linear-gradient(rgb(0_0_0/0.4),rgb(0_0_0/0.4))] data-[state=open]:duration-190 data-[state=closed]:duration-165 ease-[ease-out]"
            className="w-64 max-w-[85vw] gap-0 border-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] data-[state=open]:duration-245 data-[state=open]:ease-[cubic-bezier(.2,.8,.2,1)] data-[state=closed]:duration-175 data-[state=closed]:ease-[ease-in] md:hidden"
          >
            <SheetTitle className="sr-only">{t("menu")}</SheetTitle>
            <SheetDescription className="sr-only">{t("navigation")}</SheetDescription>
            <Sidebar user={user} onNavigate={() => setOpen(false)} onSearch={openSearch} onProfile={openProfile} />
          </SheetContent>

          <main
            tabIndex={-1}
            className={
              assistant
                ? "flex h-[calc(100dvh-3rem-var(--top-gap))] min-h-0 flex-col overflow-hidden md:h-dvh"
                : "mx-auto max-w-4xl px-5 py-8 has-[[data-wide]]:max-w-6xl has-[[data-fills-screen]]:max-w-none has-[[data-fills-screen]]:p-0 md:px-12 md:py-14"
            }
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
