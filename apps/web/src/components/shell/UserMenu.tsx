import shell from "#web-shell";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowLeftRight, ChevronsUpDown, CircleHelp, LogOut, UserRound } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { signOut } from "../../lib/auth-call.ts";
import { forgetHandover } from "../../lib/handover-notice.ts";
import { unsubscribeDevice } from "../../lib/push.ts";
import type { Language } from "../../lib/i18n.ts";
import type { ShellWorkspace } from "../../shell/contract.ts";
import { LanguageChoice } from "./LanguageChoice.tsx";
import { ProfileDialog } from "./ProfileDialog.tsx";
import { ShellPlace, useShellText } from "./ShellPlace.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { hasWorkspacePicker, WorkspacePickerDialog } from "./WorkspaceSwitcher.tsx";
import { visibleWorkspaceDestinations } from "./workspace-destinations.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { isWorkspaceSearchShortcut, type AccountAction } from "./WorkspaceSearch.tsx";

/** One entry of a shell's account menu: a plain link, opened with a full page load. */
function ShellItem({ href, children }: { href: string; children: ReactNode }) {
  return (
    <DropdownMenuItem asChild>
      <a href={href}>{children}</a>
    </DropdownMenuItem>
  );
}

/** The build's shell's entries (`accountMenu`), in a section of their own; none without a tab's workspace, or when they fail. */
function ShellEntries({ workspace, person }: { workspace: ShellWorkspace | undefined; person: { name: string; email: string } }) {
  const t = useShellText();
  const { accountMenu: Place } = shell;
  if (!Place || !workspace) return null;
  return (
    <ShellPlace fallback={() => null}>
      <div className="my-1 border-t border-line pt-1 empty:hidden">
        <Place workspace={workspace} person={person} Item={ShellItem} t={t} />
      </div>
    </ShellPlace>
  );
}

function WorkspaceEntries({ workspace, onNavigate, onSwitch }: { workspace: ShellWorkspace; onNavigate: () => void; onSwitch: () => void }) {
  const { t } = useTranslation("shell");
  const { workspaces } = useWorkspaces();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <>
      <DropdownMenuSeparator />
      {hasWorkspacePicker(workspaces.length) ? (
        <DropdownMenuItem onSelect={onSwitch} aria-label={t("workspace.switch", { name: workspace.name })}>
          <span className="min-w-0 flex-1 truncate font-medium">{workspace.name}</span>
          <ArrowLeftRight aria-hidden />
        </DropdownMenuItem>
      ) : (
        <DropdownMenuLabel className="truncate">{workspace.name}</DropdownMenuLabel>
      )}
      {visibleWorkspaceDestinations(workspace.role !== "member").map((item) => {
        const selected = [item, ...item.aliases].some(({ to }) => pathname === to || pathname.startsWith(to + "/"));
        return (
          <DropdownMenuItem key={item.to} asChild onSelect={onNavigate}>
            <Link to={item.to} aria-current={selected ? "page" : undefined} className={selected ? "bg-active font-medium" : undefined}>
              {t(item.label)}
            </Link>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

/** Signed-in user at the bottom of the sidebar: theme and language overrides, and sign out. `workspace`: the tab's, for a shell's entries. */
export function UserMenu({
  user,
  workspace,
  onNavigate,
  request,
  clearRequest,
  onSearch,
}: {
  user: { name: string; email: string; language: Language | null };
  workspace?: ShellWorkspace;
  onNavigate?: () => void;
  request?: AccountAction;
  clearRequest?: () => void;
  onSearch?: (opener: HTMLElement) => void;
}) {
  const { t } = useTranslation("shell");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [error, setError] = useState(false);
  const [profile, setProfile] = useState(false);

  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const openingSearch = useRef(false);
  const accountTrigger = useRef<HTMLButtonElement>(null);
  const menuRequest = request === "theme" || request === "language" || request === "signOut";
  const returnFocus = () => accountTrigger.current?.focus();

  return (
    <>
      <DropdownMenu
        open={menu || menuRequest}
        onOpenChange={(open) => {
          setMenu(open);
          setError(false);
          if (!open && menuRequest) clearRequest?.();
        }}
      >
        <DropdownMenuTrigger
          ref={accountTrigger}
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition hover:bg-hover data-[state=open]:bg-hover"
        >
          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-[13px] font-semibold text-accent-foreground">
            {user.name.slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{user.name}</span>
          <span className="sr-only">{t("account.menu")}</span>
          <ChevronsUpDown size={14} className="text-faint" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onKeyDownCapture={(event) => {
            if (!onSearch || !accountTrigger.current || !isWorkspaceSearchShortcut(event.nativeEvent)) return;
            event.preventDefault();
            event.stopPropagation();
            openingSearch.current = true;
            setMenu(false);
            clearRequest?.();
            onSearch(accountTrigger.current);
          }}
          onCloseAutoFocus={(event) => {
            if (openingSearch.current) event.preventDefault();
            openingSearch.current = false;
          }}
          onFocus={(event) => {
            if (!menuRequest || event.target !== event.currentTarget) return;
            const item = event.currentTarget.querySelector<HTMLElement>(`[data-account-target="${request}"]`);
            if (!item) return;
            event.preventDefault();
            item.focus();
            if (request !== "signOut") item.click();
          }}
          side="top"
          align="start"
          className="w-60 rounded-xl border-0 p-2 shadow-pop"
        >
          <DropdownMenuLabel className="pb-2 font-normal">
            <div className="truncate text-[13px] font-medium">{user.name}</div>
            <div className="truncate text-xs text-muted-foreground">{user.email}</div>
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => setProfile(true)}>
            <UserRound aria-hidden /> {t("account.profile")}
          </DropdownMenuItem>
          <div className="flex items-center gap-1">
            <ThemeToggle />
            <LanguageChoice saved={user.language} />
          </div>
          {workspace && onNavigate && <WorkspaceEntries workspace={workspace} onNavigate={onNavigate} onSwitch={() => setPicker(true)} />}
          <ShellEntries workspace={workspace} person={{ name: user.name, email: user.email }} />
          <DropdownMenuSeparator />
          {onNavigate && (
            <DropdownMenuItem asChild onSelect={onNavigate}>
              <Link to="/help">
                <CircleHelp aria-hidden />
                {t("nav.help")}
              </Link>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            data-account-target="signOut"
            onSelect={async (event) => {
              event.preventDefault(); // stay open to show a failure, and to retry
              setError(false);
              try {
                // While still signed in: the server forgets this browser's push subscription.
                await unsubscribeDevice();
                await signOut();
              } catch {
                setError(true);
                return;
              }
              // The next person to sign in on this page must not read this one's cached answers, (`signOut` told the other tabs).
              queryClient.clear();
              forgetHandover();
              await navigate({ to: "/login" });
            }}
          >
            <LogOut aria-hidden /> {t("account.signOut")}
          </DropdownMenuItem>
          {error && (
            <p role="alert" className="px-2 pt-1 text-xs text-destructive">
              {t("account.signOutFailed")}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ProfileDialog
        open={profile || request === "profile"}
        returnFocus={returnFocus}
        onOpenChange={(next) => {
          setProfile(next);
          if (!next) clearRequest?.();
        }}
      />
      {workspace && onNavigate && (
        <WorkspacePickerDialog
          open={picker || request === "switchWorkspace"}
          onOpenChange={(next) => {
            setPicker(next);
            if (!next) clearRequest?.();
          }}
          onNavigate={onNavigate}
          returnFocus={returnFocus}
        />
      )}
    </>
  );
}
