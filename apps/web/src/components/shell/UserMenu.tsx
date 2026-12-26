import shell from "#web-shell";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowLeftRight, ChevronsUpDown, CircleHelp, Gauge, LogOut, UserRound } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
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
import type { Language } from "../../lib/i18n.ts";
import type { ShellWorkspace } from "../../shell/contract.ts";
import { LanguageChoice } from "./LanguageChoice.tsx";
import { ShellPlace, useShellText } from "./ShellPlace.tsx";
import type { LinkReturn } from "./SignInMethods.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { ProfileDialog } from "./ProfileForm.tsx";
import { hasWorkspacePicker, WorkspacePickerDialog } from "./WorkspaceSwitcher.tsx";
import { visibleWorkspaceDestinations } from "./workspace-destinations.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { isReader, managesWorkspace } from "../../lib/roles.ts";
import { isWorkspaceSearchShortcut } from "./WorkspaceSearch.tsx";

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
      <div className="mt-2 empty:hidden">
        <Place workspace={workspace} person={person} Item={ShellItem} t={t} />
      </div>
    </ShellPlace>
  );
}

/** The workspace's destinations; a Read-only person's menu keeps only Connected apps, where their access tokens are. */
function Destinations({ workspace, onNavigate }: { workspace: ShellWorkspace; onNavigate: () => void }) {
  const { t } = useTranslation("shell");
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const reader = isReader(workspace.role);
  const destinations = visibleWorkspaceDestinations(managesWorkspace(workspace.role)).filter((item) => !reader || item.to === "/settings/connected-apps");
  return destinations.map((item) => {
    const selected = [item, ...item.aliases].some(({ to }) => pathname === to || pathname.startsWith(to + "/"));
    return (
      <DropdownMenuItem key={item.to} asChild onSelect={onNavigate}>
        <Link to={item.to} aria-current={selected ? "page" : undefined} className={selected ? "bg-active font-medium" : undefined}>
          {t(item.label)}
        </Link>
      </DropdownMenuItem>
    );
  });
}

function WorkspaceEntries({ workspace, onNavigate, onSwitch }: { workspace: ShellWorkspace; onNavigate: () => void; onSwitch: () => void }) {
  const { t } = useTranslation("shell");
  const { workspaces } = useWorkspaces();
  const currentLabel = useId();
  return (
    <>
      <DropdownMenuSeparator />
      {hasWorkspacePicker(workspaces.length) && (
        <DropdownMenuItem className="group" onSelect={onSwitch} aria-describedby={currentLabel} aria-label={t("workspace.switch", { name: workspace.name })}>
          <span className="block min-w-0 flex-1">
            <span className="block truncate text-base font-semibold" title={workspace.name}>
              {workspace.name}
            </span>
            <span id={currentLabel} className="block text-xs font-normal text-muted-foreground group-focus:text-inherit">
              {t("workspace.current")}
            </span>
          </span>
          <ArrowLeftRight className="text-muted-foreground group-focus:text-inherit" aria-hidden />
        </DropdownMenuItem>
      )}
      <Destinations workspace={workspace} onNavigate={onNavigate} />
    </>
  );
}

/** Signed-in user at the bottom of the sidebar: theme and language overrides, and sign out. `workspace`: the tab's, for a shell's entries. */
export function UserMenu({
  user,
  workspace,
  onNavigate,
  onSearch,
  returned,
}: {
  user: { name: string; email: string; language: Language | null };
  workspace?: ShellWorkspace;
  onNavigate?: () => void;
  onSearch?: (opener: HTMLElement) => void;
  /** What a provider link just came back with: Your profile opens saying it, until it closes. */
  returned?: LinkReturn;
}) {
  const { t } = useTranslation("shell");
  // A Read-only person's menu: profile, Connected apps, theme, language, sign out. Usage, Help and the other workspace entries lead where they are refused.
  const reader = isReader(workspace?.role);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [error, setError] = useState(false);

  const [said, setSaid] = useState(returned);
  const [profile, setProfile] = useState(!!returned);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const openingSearch = useRef(false);
  const accountTrigger = useRef<HTMLButtonElement>(null);
  // A dialog opened from a menu item returns focus to the account button: the item is gone.
  const returnFocus = () => accountTrigger.current?.focus();

  return (
    <>
      <DropdownMenu
        open={menu}
        onOpenChange={(open) => {
          setMenu(open);
          setError(false);
        }}
      >
        <DropdownMenuTrigger
          ref={accountTrigger}
          className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-hover data-[state=open]:bg-hover"
        >
          <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-sm font-semibold text-primary-foreground">
            {user.name.slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1 truncate text-[0.9375rem] font-medium">{user.name}</span>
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
            onSearch(accountTrigger.current);
          }}
          onCloseAutoFocus={(event) => {
            if (openingSearch.current) event.preventDefault();
            openingSearch.current = false;
          }}
          side="top"
          align="start"
          className="w-60 rounded-xl border-0 p-2 shadow-pop"
        >
          <DropdownMenuLabel className="pb-2 font-normal">
            <div className="truncate text-[13px] font-medium">{user.name}</div>
            <div className="truncate text-xs text-muted-foreground">{user.email}</div>
          </DropdownMenuLabel>
          {workspace && onNavigate ? (
            <DropdownMenuItem asChild onSelect={onNavigate}>
              <Link to="/profile">
                <UserRound aria-hidden />
                {t("account.profile")}
              </Link>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => setProfile(true)}>
              <UserRound aria-hidden /> {t("account.profile")}
            </DropdownMenuItem>
          )}
          {workspace && onNavigate && !reader && (
            <DropdownMenuItem asChild onSelect={onNavigate}>
              <Link to="/usage">
                <Gauge aria-hidden />
                {t("account.usage")}
              </Link>
            </DropdownMenuItem>
          )}
          <div className="flex items-center gap-1">
            <ThemeToggle />
            <LanguageChoice saved={user.language} />
          </div>
          {workspace && onNavigate && <WorkspaceEntries workspace={workspace} onNavigate={onNavigate} onSwitch={() => setPicker(true)} />}
          <ShellEntries workspace={workspace} person={{ name: user.name, email: user.email }} />
          <DropdownMenuSeparator />
          {onNavigate && !reader && (
            <DropdownMenuItem asChild onSelect={onNavigate}>
              <Link to="/help">
                <CircleHelp aria-hidden />
                {t("nav.help")}
              </Link>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={async (event) => {
              event.preventDefault(); // stay open to show a failure, and to retry
              setError(false);
              try {
                await signOut(workspace?.workspaceId);
              } catch {
                setError(true);
                return;
              }
              // The next person to sign in on this page must not read this one's cached answers, (`signOut` told the other tabs).
              queryClient.clear();
              forgetHandover();
              await navigate({ to: "/login", ignoreBlocker: true });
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
        open={profile}
        onOpenChange={(next) => {
          setProfile(next);
          if (!next) setSaid(undefined);
        }}
        returnFocus={returnFocus}
        returned={said}
      />
      {workspace && onNavigate && <WorkspacePickerDialog open={picker} onOpenChange={setPicker} onNavigate={onNavigate} returnFocus={returnFocus} />}
    </>
  );
}
