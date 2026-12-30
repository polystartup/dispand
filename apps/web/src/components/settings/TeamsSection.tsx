import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Lock, MoreHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api, orpc, workspaceHeaders } from "../../lib/api.ts";
import type { Permission } from "../../lib/workspace.tsx";
import { usePhone } from "../assistant/PhoneSettings.tsx";
import { AdminsDialog, DeleteTeam, TeamDialog, useList } from "./TeamDialog.tsx";

export type Scope = { organizationId: string; workspaceId: string };
export type Team = Awaited<ReturnType<typeof api.workspace.teams>>[number];
type Builtin = Awaited<ReturnType<typeof api.workspace.builtinTeams>>;
export type Admin = Builtin["teams"][number]["people"][number];

/** Every permission, in the server's order (`PERMISSIONS`). */
export const PERMISSIONS: readonly Permission[] = ["people", "teams", "audit", "budgets", "settings", "tools", "plugins", "runners", "harnesses", "oversee"];

/** A column of the grid: a built-in team, Read-only (no team, words alone) or a custom team. `team`: what `setTeamPermission` names. */
type Column = {
  key: string;
  kind: "admins" | "managers" | "members" | "readOnly" | "custom";
  name: string;
  text?: string;
  team?: string;
  held: readonly Permission[];
  custom?: Team;
  admins?: Admin[];
};

const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error ? String(error.code) : "");
const keyOf = (error: unknown) => (error as { data?: { key?: unknown } } | null)?.data?.key;
const cellKey = (column: string, permission: Permission) => `${column}:${permission}`;

/**
 * Teams and permissions: what each team may do, and who is in it. Admins tick, each box saved alone; everyone else reads
 * "Yes" and "No". `manager`: the viewer holds Manage teams, so creates, edits and deletes custom teams.
 */
export function TeamsSection({ scope, manager, viewerId }: { scope: Scope; manager: boolean; viewerId?: string }) {
  const { t } = useTranslation("settings");
  const phone = usePhone();
  const { teams, builtin, columns, reload, write, hold, mine } = useColumns();
  // `null`: a new team.
  const [editing, setEditing] = useState<Team | null>();
  const [deleting, setDeleting] = useState<Team>();
  const [changingAdmins, setChangingAdmins] = useState(false);
  const [said, setSaid] = useState("");
  const [alert, setAlert] = useState<Alert>();
  // Where focus goes when the open dialog closes: the team's menu button, or the row it just made.
  const returnTo = useRef<string | undefined>(undefined);
  const viewerIsAdmin = builtin.data?.viewerIsAdmin ?? false;

  const say = (message: string) => {
    // The same message twice isn't announced by a live region that doesn't change: clear it first.
    setSaid("");
    setTimeout(() => setSaid(message), 50);
  };
  const halo = useOthersChanges(columns, mine, say);
  const { tick, pending } = useTick(scope, { write, hold }, reload, say, setAlert);
  // A box shows its tick at once, in the click's own render, while the save runs: never put back by a render in between.
  const shown = columns?.map((c) => {
    const ticked = PERMISSIONS.filter((p) => pending.get(cellKey(c.key, p)) ?? c.held.includes(p));
    return String(ticked) === String(c.held) ? c : { ...c, held: ticked };
  });

  const closing = (event: Event) => {
    if (!returnTo.current) return;
    event.preventDefault();
    // The button or row may be gone (team deleted, or not in the list shown): the heading is always there.
    (document.getElementById(returnTo.current) ?? document.getElementById("teams-title"))?.focus();
    returnTo.current = undefined;
  };

  const done = (message: string, teamId?: string) => {
    say(message);
    if (teamId) returnTo.current = `team-col-${teamId}`;
    setEditing(undefined);
    setDeleting(undefined);
    setChangingAdmins(false);
  };

  const actions: Actions = {
    manager,
    viewerIsAdmin,
    onEdit: (team) => {
      returnTo.current = `team-actions-${team.id}`;
      setEditing(team);
    },
    onDelete: (team) => {
      returnTo.current = `team-actions-${team.id}`;
      setDeleting(team);
    },
    onAdmins: () => {
      returnTo.current = "team-admins";
      setChangingAdmins(true);
    },
    onTick: (column, permission, held) => tick({ column, permission, held }),
    halo,
  };

  let body;
  if (teams.isError || builtin.isError) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-2xl bg-stripe px-4 py-3 text-sm">
        <p>{t("teams.loadFailed")}</p>
        <Button size="sm" variant="outline" onClick={() => void reload()}>
          {t("teams.retry")}
        </Button>
      </div>
    );
  } else if (!shown) body = <Loading />;
  else body = phone ? <Cards columns={shown} actions={actions} /> : <Grid columns={shown} actions={actions} />;

  return (
    <section aria-labelledby="teams-title" className="mt-8">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 id="teams-title" tabIndex={-1} className="text-lg font-semibold">
          {t("teams.title")}
        </h2>
        {manager && columns && (
          <Button
            id="team-new"
            onClick={() => {
              returnTo.current = "team-new";
              setEditing(null);
            }}
          >
            {t("teams.new")}
          </Button>
        )}
      </div>
      <p className="mb-3 max-w-prose text-[13px] text-muted">
        {t("teams.intro")}
        {builtin.data && !viewerIsAdmin && <> {t("teams.adminsOnly")}</>}
      </p>
      {body}
      {alert && (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl bg-stripe px-4 py-3 text-sm font-medium text-danger">
          <p>{alert.text}</p>
          {alert.action && (
            <Button size="sm" variant="outline" onClick={alert.action.run}>
              {alert.action.label}
            </Button>
          )}
        </div>
      )}
      <p id="teams-status" role="status" className="mt-3 text-sm text-muted">
        {said}
      </p>
      {editing !== undefined && (
        <Dialog open onOpenChange={(open) => !open && setEditing(undefined)}>
          <TeamDialog
            scope={scope}
            // What the team gives as it is now; its name, description and people stay as the dialog opened, the baseline of what it sends.
            team={editing && { ...editing, permissions: teams.data?.find((x) => x.id === editing.id)?.permissions ?? editing.permissions }}
            viewerIsAdmin={viewerIsAdmin}
            reload={reload}
            onCloseAutoFocus={closing}
            onDone={done}
          />
        </Dialog>
      )}
      {deleting && (
        <Dialog open onOpenChange={(open) => !open && setDeleting(undefined)}>
          <DeleteTeam team={deleting} reload={reload} onCloseAutoFocus={closing} onDone={done} />
        </Dialog>
      )}
      {changingAdmins && columns && (
        <Dialog open onOpenChange={(open) => !open && setChangingAdmins(false)}>
          <AdminsDialog scope={scope} admins={columns[0]!.admins ?? []} viewerId={viewerId} reload={reload} onCloseAutoFocus={closing} onDone={done} />
        </Dialog>
      )}
    </section>
  );
}

type Alert = { text: string; action?: { label: string; run: () => void } };

/** The grid's columns, from the built-in and custom teams; `write` sets a cell in the cache, and `mine` remembers it as this page's change. */
function useColumns() {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const teamsOptions = orpc.workspace.teams.queryOptions({ gcTime: 0, retry: false });
  const builtinOptions = orpc.workspace.builtinTeams.queryOptions({ gcTime: 0, retry: false });
  const teams = useQuery(teamsOptions);
  const builtin = useQuery(builtinOptions);
  // The cells this page changed itself, so the change reads as its own when the cache shows it.
  const mine = useRef(new Set<string>());
  const reload = () => Promise.all([client.refetchQueries({ queryKey: teamsOptions.queryKey }), client.refetchQueries({ queryKey: builtinOptions.queryKey })]);
  const columns: Column[] | undefined =
    teams.data && builtin.data
      ? [
          ...builtin.data.teams.map((b): Column => ({
            key: b.builtin,
            kind: b.builtin,
            name: t(`teams.builtin.${b.builtin}`),
            text: t(`teams.builtin.${b.builtin}Text`),
            team: b.builtin === "admins" ? undefined : b.builtin,
            held: b.permissions,
            admins: b.builtin === "admins" ? b.people : undefined,
          })),
          { key: "readOnly", kind: "readOnly", name: t("teams.builtin.readOnly"), text: t("teams.builtin.readOnlyText"), held: [] },
          ...teams.data.map((team): Column => ({ key: team.id, kind: "custom", name: team.name, team: team.id, held: team.permissions, custom: team })),
        ]
      : undefined;
  /** Writes a cell into the cached teams, as the server will say it once saved. */
  const write = (column: Column, permission: Permission, held: boolean) => {
    mine.current.add(cellKey(column.key, permission));
    const next = (permissions: readonly Permission[]) => PERMISSIONS.filter((p) => (p === permission ? held : permissions.includes(p)));
    if (column.kind === "custom")
      client.setQueryData<Team[]>(teamsOptions.queryKey, (all) => all?.map((x) => (x.id === column.key ? { ...x, permissions: next(x.permissions) } : x)));
    else
      client.setQueryData<Builtin>(
        builtinOptions.queryKey,
        (b) => b && { ...b, teams: b.teams.map((x) => (x.builtin === column.key ? { ...x, permissions: next(x.permissions) } : x)) },
      );
  };
  // A read already on its way answers what the server held before a tick: stopped, it can't undo the tick shown.
  const hold = () => Promise.all([client.cancelQueries({ queryKey: teamsOptions.queryKey }), client.cancelQueries({ queryKey: builtinOptions.queryKey })]);
  return { teams, builtin, columns, reload, write, hold, mine };
}

/** A cell that changed without this page changing it was changed by someone else: it is said, and marked until the next change. */
function useOthersChanges(columns: Column[] | undefined, mine: { current: Set<string> }, say: (message: string) => void) {
  const { t } = useTranslation("settings");
  const [halo, setHalo] = useState<Set<string>>(new Set());
  const seen = useRef<Map<string, boolean>>(undefined);
  const heldNow = columns ? JSON.stringify(columns.map((c) => [c.key, c.held])) : "";
  useEffect(() => {
    if (!columns) return;
    const now = new Map(columns.flatMap((c) => PERMISSIONS.map((p) => [cellKey(c.key, p), c.held.includes(p)] as const)));
    const before = seen.current;
    seen.current = now;
    if (!before) return;
    const others = [...now].filter(([key, held]) => before.has(key) && before.get(key) !== held && !mine.current.delete(key));
    if (!others.length) return;
    setHalo(new Set(others.map(([key]) => key)));
    const [key, held] = others[0]!;
    const column = columns.find((c) => key.startsWith(`${c.key}:`))!;
    const permission = key.slice(column.key.length + 1) as Permission;
    say(t(held ? "teams.changedOn" : "teams.changedOff", { team: column.name, permission: t(`teams.permissions.${permission}`) }));
    // Read only when the held permissions change, which `heldNow` says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heldNow]);
  return halo;
}

type Tick = { column: Column; permission: Permission; held: boolean };

/** Saves one box: shown at once, put back with the reason if the server refuses or fails. */
function useTick(
  scope: Scope,
  { write, hold }: { write: (column: Column, permission: Permission, held: boolean) => void; hold: () => Promise<unknown> },
  reload: () => Promise<unknown>,
  say: (message: string) => void,
  setAlert: (alert?: Alert) => void,
) {
  const { t } = useTranslation("settings");
  // The boxes ticked and not yet saved, by cell: the last click on each wins.
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  const tick = useMutation({
    networkMode: "always",
    // One at a time, in click order: a quick tick then untick never reaches the server reversed.
    scope: { id: "team-permissions" },
    mutationFn: async ({ column, permission, held }: Tick) => {
      // A tick queued behind another runs later: if the tab moved to another workspace meanwhile, it isn't sent there.
      // No header: the page names no workspace, and the server takes the person's only one.
      const named = workspaceHeaders()["dispand-workspace"];
      if (named && named !== scope.workspaceId) throw new Error("The workspace changed");
      return api.workspace.setTeamPermission({ team: column.team!, permission, held });
    },
    onMutate: async ({ column, permission, held }) => {
      setAlert(undefined);
      await hold();
      write(column, permission, held);
    },
    onSettled: (_, __, { column, permission, held }) =>
      setPending((was) => {
        const key = cellKey(column.key, permission);
        if (was.get(key) !== held) return was;
        const next = new Map(was);
        next.delete(key);
        return next;
      }),
    onSuccess: (_, { column, permission, held }) =>
      say(`${t("teams.tickSaved")} ${t(held ? "teams.nowOn" : "teams.nowOff", { team: column.name, permission: t(`teams.permissions.${permission}`) })}`),
    onError: (error, variables) => {
      const { column, permission, held } = variables;
      write(column, permission, !held);
      const code = codeOf(error);
      if (code === "FORBIDDEN" && keyOf(error) === "workspace.adminOnly") {
        setAlert({ text: t("teams.refused"), action: { label: t("teams.showTable"), run: () => document.getElementById("teams-title")?.focus() } });
        void reload();
      } else if (code === "NOT_FOUND") {
        setAlert({ text: t("teams.teamGone") });
        void reload();
      } else {
        const names = { team: column.name, permission: t(`teams.permissions.${permission}`) };
        setAlert({
          text: t(held ? "teams.cellFailedOn" : "teams.cellFailedOff", names),
          action: { label: t("teams.retry"), run: () => run(variables) },
        });
      }
    },
  });
  const run = (variables: Tick) => {
    setPending((was) => new Map(was).set(cellKey(variables.column.key, variables.permission), variables.held));
    tick.mutate(variables);
  };
  return { tick: run, pending };
}

type Actions = {
  manager: boolean;
  viewerIsAdmin: boolean;
  onEdit: (team: Team) => void;
  onDelete: (team: Team) => void;
  onAdmins: () => void;
  onTick: (column: Column, permission: Permission, held: boolean) => void;
  halo: Set<string>;
};

function Loading() {
  const { t } = useTranslation("settings");
  return (
    <>
      <div aria-hidden className="space-y-2 rounded-2xl bg-surface p-2 shadow-card">
        <div className="h-5 w-2/5 rounded-full bg-stripe" />
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-11 rounded-xl bg-stripe" />
        ))}
      </div>
      <p role="status" className="mt-3 text-sm text-muted">
        {t("teams.loadingTable")}
      </p>
    </>
  );
}

/** A column's heading text: its name, Admins' lock, and its one-liner. */
function Heading({ column }: { column: Column }) {
  return (
    <>
      <span className="inline-flex items-center gap-1 font-semibold">
        {column.name}
        {column.kind === "admins" && <Lock aria-hidden className="size-3.5" />}
      </span>
      {column.text && (
        <span id={`team-text-${column.key}`} className="block text-[12px] font-normal text-muted">
          {column.text}
        </span>
      )}
    </>
  );
}

/** What's in a column's heading besides its name: "Change Admins" for Admins, the menu for a custom team. */
function HeadingAction({ column, actions }: { column: Column; actions: Actions }) {
  const { t } = useTranslation("settings");
  if (column.kind === "admins" && actions.viewerIsAdmin)
    return (
      // Its words wrap rather than run under the sticky first column ("Modifier les administrateurs").
      <Button id="team-admins" size="sm" variant="outline" className="h-auto min-h-9 max-w-full whitespace-normal py-1.5" onClick={actions.onAdmins}>
        {t("teams.changeAdmins")}
      </Button>
    );
  if (!column.custom || !actions.manager) return null;
  const team = column.custom;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button id={`team-actions-${team.id}`} size="sm" variant="ghost" aria-label={t("teams.actionsFor", { name: team.name })}>
          <MoreHorizontal aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => actions.onEdit(team)}>{t("teams.edit")}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => actions.onDelete(team)}>
          {t("teams.delete")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One team's answer for one permission: a box for an Admin, "Yes" or "No" for anyone else, a dash for Read-only. */
function Cell({ column, permission, actions }: { column: Column; permission: Permission; actions: Actions }) {
  const { t } = useTranslation("settings");
  const held = column.held.includes(permission);
  const name = t("teams.cell", { team: column.name, permission: t(`teams.permissions.${permission}`) });
  const halo = actions.halo.has(cellKey(column.key, permission)) ? "rounded-lg bg-active" : "";
  if (column.kind === "readOnly")
    return (
      <>
        <span aria-hidden className="text-muted">
          –
        </span>
        <span className="sr-only">{`${name}: ${t("teams.never")}`}</span>
      </>
    );
  if (!actions.viewerIsAdmin)
    return (
      <span className={`inline-block px-1 ${halo} ${held ? "font-semibold" : "text-muted"}`}>
        <span className="sr-only">{`${name}: `}</span>
        {t(held ? "teams.yes" : "teams.no")}
      </span>
    );
  const locked = column.kind === "admins";
  return (
    <label className={`relative inline-flex size-11 cursor-pointer items-center justify-center ${halo}`}>
      <input
        type="checkbox"
        aria-label={name}
        checked={held}
        aria-disabled={locked || undefined}
        aria-describedby={locked ? "team-text-admins" : undefined}
        onChange={(event) => !locked && actions.onTick(column, permission, event.target.checked)}
        // A field's colours, as the app's inputs have, rather than the browser's own box (brownish in dark).
        className="peer size-[22px] cursor-pointer appearance-none rounded-md border-2 border-[var(--input)] bg-surface checked:border-accent checked:bg-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-70"
      />
      <Check aria-hidden strokeWidth={3} className="pointer-events-none absolute inset-0 m-auto hidden size-4 text-accent-fg peer-checked:block" />
    </label>
  );
}

/** Who is in a column's team: Admins by name (the organization's owner first), roles' teams "By role", a custom team two names and a count. */
function People({ column, actions }: { column: Column; actions: Actions }) {
  const { t } = useTranslation("settings");
  if (column.admins)
    return (
      <ul className="space-y-1">
        {column.admins.map((person) => (
          <li key={person.userId}>
            {person.name}
            {person.organizationOwner && <span className="block text-[12px] text-muted">{t("teams.ownerTag")}</span>}
          </li>
        ))}
      </ul>
    );
  if (!column.custom) return <span className="text-muted">{t("teams.byRole")}</span>;
  const names = column.custom.people.map((p) => p.name);
  if (!names.length) return <span className="text-muted">{t("teams.nobody")}</span>;
  // A reader with no dialog to open sees everyone.
  if (!actions.manager || names.length === 1) return <>{names.join(", ")}</>;
  if (names.length === 2) return <>{t("teams.two", { a: names[0], b: names[1] })}</>;
  return <>{t("teams.more", { names: names.slice(0, 2).join(", "), count: names.length - 2 })}</>;
}

/** A permission's name, and in a line under it what it lets someone do. */
function PermissionName({ permission }: { permission: Permission }) {
  const { t } = useTranslation("settings");
  return (
    <>
      <span className="block font-medium">{t(`teams.permissions.${permission}`)}</span>
      <span className="block text-[12px] font-normal text-muted">{t(`teams.permissionText.${permission}`)}</span>
    </>
  );
}

const stripe = "[&>tr:nth-child(odd)>*]:bg-stripe [&>tr>*:first-child]:rounded-l-xl [&>tr>*:last-child]:rounded-r-xl";

/** The grid: permissions down the side, teams across; the first column stays while the rest scrolls sideways. */
function Grid({ columns, actions }: { columns: Column[]; actions: Actions }) {
  const { t } = useTranslation("settings");
  return (
    <div className="overflow-x-auto rounded-2xl bg-surface p-2 shadow-card" data-focus-inset>
      <table aria-labelledby="teams-title" className="w-full border-separate border-spacing-0 text-[14px]">
        <thead>
          <tr>
            <th scope="col" className="sticky left-0 z-10 bg-surface px-3 py-3 text-left align-top text-[13px] font-semibold">
              {t("teams.permission")}
            </th>
            {columns.map((column) => (
              <th
                key={column.key}
                id={`team-col-${column.key}`}
                tabIndex={-1}
                scope="col"
                // Words break only when one alone is wider than the column (a long team name); Admins' fits "Modifier les administrateurs".
                className={`${column.kind === "admins" ? "min-w-40" : "min-w-24"} max-w-44 px-2 py-3 text-center align-top text-[13px] break-words`}
              >
                <Heading column={column} />
                <span className="mt-1 flex justify-center">
                  <HeadingAction column={column} actions={actions} />
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={stripe}>
          {PERMISSIONS.map((permission) => (
            <tr key={permission}>
              <th scope="row" className="sticky left-0 z-10 min-w-48 max-w-72 bg-surface px-3 py-2 text-left align-middle">
                <PermissionName permission={permission} />
              </th>
              {columns.map((column) => (
                <td key={column.key} className="px-2 py-1 text-center align-middle">
                  <Cell column={column} permission={permission} actions={actions} />
                </td>
              ))}
            </tr>
          ))}
          <tr>
            <th scope="row" className="sticky left-0 z-10 bg-surface px-3 py-3 text-left align-top text-[13px] font-semibold">
              {t("teams.people")}
            </th>
            {columns.map((column) => (
              <td key={column.key} className="px-2 py-3 text-center align-top text-[13px] [overflow-wrap:anywhere]">
                <People column={column} actions={actions} />
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** A phone's view: one card per team, closed on its name and what it can do, opened with a tap. */
function Cards({ columns, actions }: { columns: Column[]; actions: Actions }) {
  return (
    <ul className="space-y-3">
      {columns.map((column) => (
        <TeamCard key={column.key} column={column} actions={actions} />
      ))}
    </ul>
  );
}

function TeamCard({ column, actions }: { column: Column; actions: Actions }) {
  const { t } = useTranslation("settings");
  const list = useList();
  const [open, setOpen] = useState(false);
  const can =
    column.kind === "readOnly"
      ? column.text!
      : column.held.length === PERMISSIONS.length
        ? t("teams.everything")
        : column.held.length
          ? list(column.held.map((p) => t(`teams.permissions.${p}`)))
          : t("teams.nothingMore");
  const panel = `team-card-${column.key}`;
  return (
    <li id={`team-col-${column.key}`} tabIndex={-1} className="rounded-2xl bg-surface px-3 py-2 shadow-card">
      <div className="flex items-start gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panel}
          onClick={() => setOpen(!open)}
          className="flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-lg px-1 py-1.5 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 font-semibold [overflow-wrap:anywhere]">
              {column.name}
              {column.kind === "admins" && <Lock aria-hidden className="size-3.5" />}
            </span>
            <span className="block text-[13px] text-muted">{can}</span>
          </span>
          <ChevronDown aria-hidden className={`mt-1 size-4 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        <HeadingAction column={column} actions={actions} />
      </div>
      {/* Admins' one-liner names why their boxes can't change, open or not. */}
      {column.kind === "admins" && (
        <span id="team-text-admins" className="sr-only">
          {column.text}
        </span>
      )}
      <div id={panel} hidden={!open} className="pb-1">
        <ul className="mt-1">
          {PERMISSIONS.map((permission) => (
            <li key={permission} className="flex min-h-11 items-center gap-3 rounded-xl px-2 odd:bg-stripe">
              <span className="min-w-0 flex-1 py-1.5 text-[14px]">
                <PermissionName permission={permission} />
              </span>
              <Cell column={column} permission={permission} actions={actions} />
            </li>
          ))}
        </ul>
        <div className="mt-2 flex gap-1 px-2 text-[13px]">
          <span className="text-muted">{t("teams.people")}:</span>
          <People column={column} actions={actions} />
        </div>
      </div>
    </li>
  );
}
