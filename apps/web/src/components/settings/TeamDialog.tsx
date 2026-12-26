import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { Textarea } from "@/components/ui/textarea";
import { api, orpc } from "../../lib/api.ts";
import { FormField } from "./parts.tsx";
import type { Scope, Team } from "./TeamsSection.tsx";

type Done = (message: string, rowId?: string) => void;
type Closing = (event: Event) => void;

const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
/** More people than this get a filter. */
const FILTER_FROM = 8;
/** While a request is pending, Escape and a click outside leave the dialog open: its answer has to land in it. */
const keepOpen = (pending: boolean) => ({
  onEscapeKeyDown: (event: Event) => pending && event.preventDefault(),
  onInteractOutside: (event: Event) => pending && event.preventDefault(),
});
const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error ? String(error.code) : "");
/** A refusal's message key (`data.key`), as the domain's `message()` sets it. */
const keyOf = (error: unknown) => (error as { data?: { key?: unknown } } | null)?.data?.key;

type Problems = { name?: string; description?: string; form?: string };

/** Creates a team (`team` is null) or edits one: an edit sends only the names added and removed, and the texts changed. */
export function TeamDialog({
  scope,
  team,
  reload,
  onCloseAutoFocus,
  onDone,
}: {
  scope: Scope;
  team: Team | null;
  reload: () => Promise<unknown>;
  onCloseAutoFocus: Closing;
  onDone: Done;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const client = useQueryClient();
  const options = orpc.workspace.people.queryOptions({ input: scope, gcTime: 0, retry: false });
  const people = useQuery(options);
  // What the dialog opened with: the changes sent are computed from it.
  const [initial] = useState(() => new Set(team?.people.map((p) => p.userId)));
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [picked, setPicked] = useState(initial);
  const [problems, setProblems] = useState<Problems>({});
  const [gone, setGone] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  const descriptionField = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  // The Save button is gone with the team: focus stays in the dialog, on its way out.
  useEffect(() => {
    if (gone) closeButton.current?.focus();
  }, [gone]);

  const save = useMutation({
    // Offline, fail now: a paused save would hold its dialog open.
    networkMode: "always",
    mutationFn: async () => {
      // Someone who left isn't listed any more, so isn't sent.
      const ids = (people.data ?? []).map((p) => p.userId).filter((id) => picked.has(id));
      if (!team) {
        const { id } = await api.workspace.createTeam({ name: name.trim(), ...(description.trim() && { description: description.trim() }), people: ids });
        return id;
      }
      const add = ids.filter((id) => !initial.has(id));
      const remove = [...initial].filter((id) => !ids.includes(id));
      await api.workspace.updateTeam({
        id: team.id,
        ...(name.trim() !== team.name && { name: name.trim() }),
        ...(description.trim() !== (team.description ?? "") && { description: description.trim() }),
        ...(add.length && { add }),
        ...(remove.length && { remove }),
      });
      return team.id;
    },
    onSuccess: async (id) => {
      await reload();
      onDone(t(team ? "teams.saved" : "teams.created", { name: name.trim() }), team ? undefined : id);
    },
    onError: (error) => {
      const code = codeOf(error);
      if (code === "CONFLICT") {
        setProblems({ name: keyOf(error) === "workspace.teamNameKept" ? t("teams.nameKept") : t("teams.nameTaken", { name: name.trim() }) });
        nameField.current?.focus();
      } else if (code === "BAD_REQUEST") {
        setProblems({ form: t("teams.personGone") });
        void client.invalidateQueries({ queryKey: options.queryKey });
      } else if (code === "NOT_FOUND") {
        setGone(true);
        setProblems({ form: t("teams.teamGone") });
        void reload();
      } else setProblems({ form: t(code === "FORBIDDEN" ? "teams.managersOnly" : "teams.saveFailed") });
    },
  });

  const submit = () => {
    const found: Problems = {};
    const [trimmed, text] = [name.trim(), description.trim()];
    if (!trimmed) found.name = t("teams.nameRequired");
    else if (trimmed.length > NAME_MAX) found.name = t("teams.nameLong");
    if (text.length > DESCRIPTION_MAX) found.description = t("teams.descriptionLong");
    setProblems(found);
    if (found.name) nameField.current?.focus();
    else if (found.description) descriptionField.current?.focus();
    else save.mutate();
  };

  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} {...keepOpen(save.isPending)}>
      <DialogTitle>{team ? t("teams.editTitle", { name: team.name }) : t("teams.newTitle")}</DialogTitle>
      <form
        className="space-y-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <FormField htmlFor="team-name" label={t("teams.name")} hint={t("teams.nameHint")} error={problems.name}>
          <Input
            id="team-name"
            ref={nameField}
            value={name}
            required
            onChange={(event) => {
              setName(event.target.value);
              setProblems((p) => ({ ...p, name: undefined }));
            }}
          />
        </FormField>
        <FormField htmlFor="team-description" label={t("teams.descriptionLabel")} hint={t("teams.descriptionHint")} error={problems.description}>
          <Textarea
            id="team-description"
            ref={descriptionField}
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
              setProblems((p) => ({ ...p, description: undefined }));
            }}
          />
        </FormField>
        <PeoplePicker people={people} picked={picked} onPick={setPicked} />
        {problems.form && (
          <p role="alert" className="text-sm text-danger">
            {problems.form}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button ref={closeButton} type="button" variant="outline" disabled={save.isPending}>
              {t(gone ? "teams.close" : "common:actions.cancel")}
            </Button>
          </DialogClose>
          {!gone && (
            <SaveButton pending={save.isPending} disabled={!people.data}>
              {t(team ? "teams.save" : "teams.create")}
            </SaveButton>
          )}
        </div>
      </form>
    </DialogContent>
  );
}

type PeopleQuery = { data?: { userId: string; name: string; email: string }[]; isError: boolean };

/** The workspace's people, one checkbox each: `picked` holds their ids. */
function PeoplePicker({ people, picked, onPick }: { people: PeopleQuery; picked: Set<string>; onPick: (next: Set<string>) => void }) {
  const { t } = useTranslation("settings");
  const [term, setTerm] = useState("");
  const shown = (people.data ?? []).filter((p) => `${p.name} ${p.email}`.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase()));
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("teams.peopleLegend")}</legend>
      {people.isError && (
        <p role="alert" className="text-sm text-danger">
          {t("teams.peopleFailed")}
        </p>
      )}
      {(people.data?.length ?? 0) > FILTER_FROM && (
        <>
          <Input
            aria-label={t("teams.filterPeople")}
            value={term}
            onChange={(event) => setTerm(event.target.value)}
            // Enter here filters, it doesn't save the team.
            onKeyDown={(event) => event.key === "Enter" && event.preventDefault()}
          />
          <p aria-live="polite" className="sr-only">
            {t("teams.shown", { count: shown.length })}
          </p>
        </>
      )}
      <ul className="max-h-60 space-y-1 overflow-y-auto">
        {shown.map((person) => (
          <li key={person.userId}>
            <label className="flex min-h-11 items-start gap-3 rounded-lg px-1 py-2 text-sm">
              <input
                type="checkbox"
                checked={picked.has(person.userId)}
                onChange={(event) => {
                  const next = new Set(picked);
                  if (event.target.checked) next.add(person.userId);
                  else next.delete(person.userId);
                  onPick(next);
                }}
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
              />
              <span className="min-w-0 break-words">
                {person.name} <span className="break-all text-muted">{person.email}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/** Asks before deleting a team: its people stay in the workspace. */
export function DeleteTeam({
  team,
  reload,
  onCloseAutoFocus,
  onDone,
}: {
  team: Team;
  reload: () => Promise<unknown>;
  onCloseAutoFocus: Closing;
  onDone: Done;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [problem, setProblem] = useState("");
  const remove = useMutation({
    networkMode: "always",
    mutationFn: () => api.workspace.deleteTeam({ id: team.id }),
    onSuccess: async () => {
      await reload();
      onDone(t("teams.deleted", { name: team.name }));
    },
    onError: async (error) => {
      const code = codeOf(error);
      // Another manager deleted it first: it is gone, as asked.
      if (code === "NOT_FOUND") {
        await reload();
        onDone(t("teams.deleted", { name: team.name }));
      } else setProblem(t(code === "FORBIDDEN" ? "teams.managersOnly" : "teams.deleteFailed"));
    },
  });
  const count = team.people.length;
  return (
    <DialogContent onCloseAutoFocus={onCloseAutoFocus} {...keepOpen(remove.isPending)}>
      <DialogTitle>{t("teams.deleteTitle", { name: team.name })}</DialogTitle>
      <DialogDescription>{count ? t("teams.deleteText", { count }) : t("teams.deleteNobody")}</DialogDescription>
      {problem && (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="outline" disabled={remove.isPending}>
            {t("common:actions.cancel")}
          </Button>
        </DialogClose>
        <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
          {t("teams.deleteConfirm")}
        </Button>
      </div>
    </DialogContent>
  );
}
