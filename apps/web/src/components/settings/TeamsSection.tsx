import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { orpc, type api } from "../../lib/api.ts";
import { cell, table } from "../spending/Table.tsx";
import { DeleteTeam, TeamDialog } from "./TeamDialog.tsx";
import { FormField } from "./parts.tsx";

export type Scope = { organizationId: string; workspaceId: string };
export type Team = Awaited<ReturnType<typeof api.workspace.teams>>[number];

/** More teams than this get a filter. */
const FILTER_FROM = 50;
/** Each cell of a phone's card names its column. */
const labelled =
  "max-sm:block max-sm:px-0 max-sm:py-1 max-sm:before:block max-sm:before:text-[12px] max-sm:before:text-muted max-sm:before:content-[attr(data-label)]";

/**
 * The workspace's teams: groups of its people, which give no right. A manager creates, edits and deletes them;
 * a member only reads them, by name (`workspace.teams` never returns an e-mail address).
 */
export function TeamsSection({ scope, manager }: { scope: Scope; manager: boolean }) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const options = orpc.workspace.teams.queryOptions({ gcTime: 0, retry: false });
  const teams = useQuery(options);
  // `null`: a new team.
  const [editing, setEditing] = useState<Team | null>();
  const [deleting, setDeleting] = useState<Team>();
  const [said, setSaid] = useState("");
  const status = useRef<HTMLParagraphElement>(null);
  // Where focus goes when the open dialog closes: the team's menu button, or the row it just made.
  const returnTo = useRef<string | undefined>(undefined);
  const reload = () => client.refetchQueries({ queryKey: options.queryKey });

  const closing = (event: Event) => {
    if (!returnTo.current) return;
    event.preventDefault();
    // The button or row may be gone (team deleted, or not in the list shown): the heading is always there.
    (document.getElementById(returnTo.current) ?? document.getElementById("teams-title"))?.focus();
    returnTo.current = undefined;
  };

  let body;
  if (teams.isError) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
        <p>{t("teams.loadFailed")}</p>
        <Button size="sm" variant="outline" onClick={() => void teams.refetch()}>
          {t("teams.retry")}
        </Button>
      </div>
    );
  } else if (!teams.data) body = <p role="status">{t("loading")}</p>;
  else if (!teams.data.length) body = <p className="text-sm text-muted">{t(manager ? "teams.empty" : "teams.emptyMember")}</p>;
  else
    body = (
      <TeamsTable
        teams={teams.data}
        manager={manager}
        onEdit={(team) => {
          returnTo.current = `team-actions-${team.id}`;
          setEditing(team);
        }}
        onDelete={(team) => {
          returnTo.current = `team-actions-${team.id}`;
          setDeleting(team);
        }}
      />
    );

  const done = (message: string, rowId?: string) => {
    // The same message twice isn't announced by a live region that doesn't change: clear it first.
    if (message === said) {
      setSaid("");
      setTimeout(() => setSaid(message), 100);
    } else setSaid(message);
    if (rowId) returnTo.current = `team-row-${rowId}`;
    setEditing(undefined);
    setDeleting(undefined);
  };

  return (
    <section aria-labelledby="teams-title" className="mt-8">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 id="teams-title" tabIndex={-1} className="text-lg font-semibold">
          {t("teams.title")}
        </h2>
        {manager && teams.data && (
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
      <p className="mb-3 text-[13px] text-muted">{t("teams.intro")}</p>
      {body}
      <p ref={status} id="teams-status" tabIndex={-1} role="status" className="mt-3 text-sm text-muted">
        {said}
      </p>
      {editing !== undefined && (
        <Dialog open onOpenChange={(open) => !open && setEditing(undefined)}>
          <TeamDialog scope={scope} team={editing} reload={reload} onCloseAutoFocus={closing} onDone={done} />
        </Dialog>
      )}
      {deleting && (
        <Dialog open onOpenChange={(open) => !open && setDeleting(undefined)}>
          <DeleteTeam team={deleting} reload={reload} onCloseAutoFocus={closing} onDone={done} />
        </Dialog>
      )}
    </section>
  );
}

/** "Ana Diaz, Ben Okafor and 3 more": two names at most; `all` (a member's view, with no dialog to open) names everyone. */
function People({ people, all }: { people: Team["people"]; all: boolean }) {
  const { t } = useTranslation("settings");
  const names = people.map((p) => p.name);
  if (!names.length) return <span className="text-muted">{t("teams.nobody")}</span>;
  if (all) return <>{names.join(", ")}</>;
  if (names.length === 1) return <>{names[0]}</>;
  if (names.length === 2) return <>{t("teams.two", { a: names[0], b: names[1] })}</>;
  return <>{t("teams.more", { names: names.slice(0, 2).join(", "), count: names.length - 2 })}</>;
}

const columns = [
  ["team", "teams.team"],
  ["description", "teams.description"],
  ["people", "teams.people"],
] as const;

function TeamsTable({ teams, manager, onEdit, onDelete }: { teams: Team[]; manager: boolean; onEdit: (team: Team) => void; onDelete: (team: Team) => void }) {
  const { t } = useTranslation("settings");
  const [term, setTerm] = useState("");
  const shown = teams.filter((team) => team.name.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase()));

  return (
    <>
      {teams.length > FILTER_FROM && (
        <div className="mb-3 max-w-xs">
          <FormField htmlFor="team-filter" label={t("teams.filter")}>
            <Input id="team-filter" value={term} onChange={(event) => setTerm(event.target.value)} />
          </FormField>
        </div>
      )}
      <table aria-labelledby="teams-title" className={`${table} max-sm:block`}>
        <thead className="max-sm:sr-only">
          <tr>
            {columns.map(([column, label]) => (
              <th key={column} scope="col" className="px-3 py-2.5 text-left text-[13px] font-medium text-muted">
                {t(label)}
              </th>
            ))}
            {manager && (
              <th scope="col" className="px-3 py-2.5">
                <span className="sr-only">{t("teams.actions")}</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {shown.map((team) => (
            <tr
              key={team.id}
              id={`team-row-${team.id}`}
              tabIndex={-1}
              className="max-sm:mb-2 max-sm:block max-sm:rounded-2xl max-sm:bg-stripe max-sm:px-4 max-sm:py-2"
            >
              <th scope="row" data-label={t("teams.team")} className={`${cell} ${labelled} font-medium`}>
                {team.name}
              </th>
              <td data-label={t("teams.description")} className={`${cell} ${labelled} max-w-64 ${manager ? "sm:truncate" : "break-words"}`}>
                {team.description}
              </td>
              <td data-label={t("teams.people")} className={`${cell} ${labelled}`}>
                <People people={team.people} all={!manager} />
              </td>
              {manager && (
                <td className={`${cell} max-sm:block max-sm:px-0 sm:text-right`}>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button id={`team-actions-${team.id}`} size="sm" variant="outline" aria-label={t("teams.actionsFor", { name: team.name })}>
                        <MoreHorizontal aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => onEdit(team)}>{t("teams.edit")}</DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" onSelect={() => onDelete(team)}>
                        {t("teams.delete")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
