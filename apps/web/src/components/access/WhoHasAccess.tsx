import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EyeIcon, SearchIcon, TriangleAlertIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type {
  Access,
  AccessApi,
  AccessChange,
  AccessKind,
  AccessPreview,
  AccessRefusal,
  AccessState,
  Directory,
  Grant,
  Item,
  Level,
  SetResult,
  Subject,
} from "./types.ts";

const OPTIONS: Access[] = ["private", "workspace", "custom"];
/** What the server takes for this item, and the setting it has now. */
const offered = (state: AccessState) => OPTIONS.filter((a) => state.settings.includes(a) || a === state.access);
const isYours = (state: AccessState) => state.owner?.userId === state.you;
/** Read-only unless the caller manages its access and the server takes a setting for its kind. */
const changeable = (state: AccessState) => state.manage && state.settings.length > 0;
/** The answer to an item the caller can't open, whether or not it exists: nothing to try again. */
const notFound = (error: unknown) => (error as { code?: unknown } | null)?.code === "NOT_FOUND";
/** The word for View: using an agent, reading a conversation. */
const USED: ReadonlySet<AccessKind> = new Set(["agent", "workflow", "skill", "account", "runner", "harness"]);
export const viewWord = (kind: AccessKind) => (kind === "conversation" ? "read" : USED.has(kind) ? "use" : "view");
const levelWord = (kind: AccessKind, level: Level) => (level === "view" ? viewWord(kind) : level);
/** A conversation's readers read it, nothing more (it has no Edit yet). */
const levelsOf = (kind: AccessKind): Level[] => (kind === "conversation" ? ["view"] : ["view", "edit", "manage"]);
const RANK: Record<Level, number> = { view: 0, edit: 1, manage: 2 };

const keyOf = (s: Subject) => ("userId" in s ? `u:${s.userId}` : "teamId" in s ? `t:${s.teamId}` : "everyone");
const sameList = (a: Grant[], b: Grant[]) =>
  a.length === b.length && a.every((g) => b.some((h) => keyOf(h.subject) === keyOf(g.subject) && h.level === g.level));
const restrictedList = (grants: Grant[]) => !grants.some((g) => "everyone" in g.subject);

type Draft = { access: Access; grants: Grant[]; takeOver: boolean };
const draftOf = (state: AccessState): Draft => ({ access: state.access, grants: state.grants, takeOver: false });
const changeOf = (item: Item, state: AccessState, draft: Draft): AccessChange => ({
  ...item,
  version: state.version,
  access: draft.access,
  grants: draft.access === "custom" ? draft.grants : [],
  takeOver: draft.takeOver,
});

/** The item's header line: who has access, its owner, and Change for those who manage its access. */
export function AccessLine({ state, onChange }: { state: AccessState; onChange: () => void }) {
  const { t } = useTranslation("access");
  const only = state.access === "custom" && state.grants.length === 0;
  const mine = isYours(state);
  return (
    <p className="flex flex-wrap items-center gap-2.5 text-[14px]">
      <span className="rounded-full bg-soft px-3 py-1 font-medium">
        {only && mine ? t("line.customOnly") : only && state.owner ? t("line.customOwner", { name: state.owner.name }) : t(`line.${state.access}`)}
      </span>
      <span className="text-muted">{state.owner ? t("ownerLine", { name: state.owner.name }) : t("noOwner")}</span>
      {changeable(state) && (
        <Button variant="secondary" size="sm" onClick={onChange}>
          {t("change")}
        </Button>
      )}
    </p>
  );
}

/**
 * "Who has access to …": Private, Workspace or Custom, and a Custom item's list. A save that would let in people who can't
 * open something the item uses is refused with its two ways out; one that narrows says first what stops.
 */
export function WhoHasAccess({ item, api, onClose, onSaved }: { item: Item; api: AccessApi; onClose: () => void; onSaved?: (message: string) => void }) {
  const { t } = useTranslation("access");
  const client = useQueryClient();
  const state = useQuery({ queryKey: ["access", item.kind, item.id], queryFn: () => api.get(item), gcTime: 0, retry: false });
  const [live, setLive] = useState<ReadonlySet<string> | null>(null);
  // Each reload starts the editor again, even when only the other item of a save of both changed.
  const [reloads, setReloads] = useState(0);
  // Someone else saved first: the list reloads as it is now, and the lines they changed are marked.
  const changed = (before: AccessState, now: AccessState) => {
    const was = new Map(before.grants.map((g) => [keyOf(g.subject), g.level]));
    setLive(new Set(now.grants.filter((g) => was.get(keyOf(g.subject)) !== g.level).map((g) => keyOf(g.subject))));
    client.setQueryData(["access", item.kind, item.id], now);
    setReloads((n) => n + 1);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl" aria-describedby={undefined}>
        {state.data ? (
          <Editor
            key={`${state.data.version}-${reloads}`}
            item={item}
            api={api}
            state={state.data}
            onClose={onClose}
            onSaved={onSaved}
            live={live}
            onChanged={changed}
          />
        ) : (
          <>
            <DialogTitle className="font-heading text-xl tracking-[-0.035em]">{t("label")}</DialogTitle>
            {notFound(state.error) ? (
              <p role="alert" className="text-[14px]">
                {t("notFound")}
              </p>
            ) : state.isError ? (
              <div role="alert" className="flex flex-wrap items-center gap-3 rounded-2xl bg-soft px-4 py-3 text-[14px]">
                {t("loadFailed")}
                <Button variant="secondary" size="sm" onClick={() => void state.refetch()}>
                  {t("retry")}
                </Button>
              </div>
            ) : (
              <div role="status" className="space-y-1.5">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-13 rounded-xl bg-stripe" />
                ))}
                <p className="text-[14px] text-muted">{t("loading")}</p>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

type EditorProps = {
  item: Item;
  api: AccessApi;
  state: AccessState;
  onClose: () => void;
  onSaved?: ((message: string) => void) | undefined;
  /** The other item a refusal opened: its lines are added, and its save carries the first item's (`with`). */
  companion?: { missing: Subject[]; save: (change: AccessChange) => Promise<SetResult>; label: string; onChanged: () => void };
  /** Lines someone else changed while this dialog was open; null until a save found the access changed. */
  live?: ReadonlySet<string> | null;
  onChanged?: (before: AccessState, now: AccessState) => void;
};

/** The draft a dialog opens with: the item's access, plus, in the other item's dialog, the people it lacks at Can view. */
function startDraft(state: AccessState, missing: Subject[] | undefined): Draft {
  const start = draftOf(state);
  if (!missing) return start;
  const listed = new Set(start.grants.map((g) => keyOf(g.subject)));
  const added = missing.filter((s) => !listed.has(keyOf(s))).map((subject) => ({ subject, level: "view" as const }));
  return { ...start, access: "custom", grants: [...start.grants, ...added] };
}

/** The dialog's title and its kind and owner. */
function Heading({ kind, state }: { kind: AccessKind; state: AccessState }) {
  const { t } = useTranslation("access");
  return (
    <div>
      <DialogTitle className="font-heading text-xl tracking-[-0.035em]">{t("title", { name: state.name })}</DialogTitle>
      <DialogDescription className="mt-0.5">
        {t("subtitle", { kind: t(`kind.${kind}`), owner: state.owner?.name, context: state.owner ? "" : "none" })}
      </DialogDescription>
    </div>
  );
}

function Editor({ item, api, state, onClose, onSaved, companion, live, onChanged }: EditorProps) {
  const { t } = useTranslation("access");
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => startDraft(state, companion?.missing));
  const [problem, setProblem] = useState<"failed" | "changed" | null>(live ? "changed" : null);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<AccessRefusal | null>(null);
  const [opened, setOpened] = useState<{ item: Item; missing: Subject[] } | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLFieldSetElement>(null);
  // Once loaded, focus is on the option chosen, as a radio group's is.
  useEffect(() => options.current?.querySelector<HTMLInputElement>("input:checked")?.focus(), []);
  const dir = useQuery({ queryKey: ["access", "directory"], queryFn: api.directory, enabled: draft.access === "custom", retry: false });
  const initial = draftOf(state);
  const dirty = draft.access !== initial.access || draft.takeOver || (draft.access === "custom" && !sameList(draft.grants, initial.grants));
  const change = changeOf(item, state, draft);
  const preview = useQuery({
    queryKey: ["access", "preview", item.kind, item.id, state.version, change.access, change.grants],
    queryFn: () => api.preview({ kind: item.kind, id: item.id, access: change.access, grants: change.grants }),
    enabled: dirty,
    retry: false,
  });
  // A save waits until what it changes is known, and the list until its names are.
  const ready = (!dirty || preview.data !== undefined) && (draft.access !== "custom" || dir.data !== undefined);

  async function save() {
    setSaving(true);
    setProblem(null);
    try {
      const result = await (companion ? companion.save(change) : api.set(change));
      if ("version" in result) {
        void client.invalidateQueries({ queryKey: ["access", item.kind, item.id] });
        onSaved?.(t("saved", { name: state.name }));
        onClose();
      } else if ("refused" in result) setRefusal(result.refused);
      else if (companion) companion.onChanged();
      else onChanged?.(state, await api.get(item));
    } catch (error) {
      if (notFound(error)) void client.resetQueries({ queryKey: ["access", item.kind, item.id] });
      else setProblem("failed");
    } finally {
      setSaving(false);
    }
  }

  const set = (grants: Grant[]) => setDraft((d) => ({ ...d, grants }));
  const names = new Map((dir.data?.people ?? []).map((p) => [`u:${p.userId}`, p.name]));
  const readOnly = new Set((dir.data?.people ?? []).filter((p) => p.readOnly).map((p) => `u:${p.userId}`));

  return (
    <>
      <Heading kind={item.kind} state={state} />
      <Options
        ref={options}
        kind={item.kind}
        state={state}
        value={draft.access}
        disabled={!changeable(state) || saving}
        onChange={(access) => setDraft((d) => ({ ...d, access }))}
      />
      {draft.access === "custom" && !dir.data && (
        <Problem failed={dir.isError} text={dir.isError ? t("loadFailed") : t("loading")} onRetry={() => void dir.refetch()} />
      )}
      {draft.access === "custom" && dir.data && (
        <List
          kind={item.kind}
          state={state}
          draft={draft}
          directory={dir.data}
          names={names}
          readOnly={readOnly}
          live={live}
          disabled={!changeable(state) || saving}
          onGrants={set}
          // A save made with another one changes access only: its owner stays.
          onTakeOver={companion ? undefined : () => setDraft((d) => ({ ...d, takeOver: true }))}
        />
      )}
      <Consequences state={state} draft={draft} preview={dirty ? preview.data : undefined} />
      {dirty && preview.isError && <Problem failed text={t("previewFailed")} onRetry={() => void preview.refetch()} />}
      {draft.access === "custom" && restrictedList(draft.grants) && (
        <p className="flex gap-2 text-[13px] text-muted">
          <EyeIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>{t("oversee")}</span>
        </p>
      )}
      {problem === "failed" && <Problem failed text={<b className="text-destructive">{t("saveFailed")}</b>} retry={ready} onRetry={() => void save()} />}
      {problem === "changed" && (
        <p role="alert" className="rounded-2xl bg-soft px-4 py-3 text-[14px] font-semibold">
          {t("changed")}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="ghost" onClick={onClose}>
          {t("cancel")}
        </Button>
        {changeable(state) && (
          <Button
            ref={saveButton}
            disabled={saving || (!dirty && !companion)}
            // Not disabled while it waits, so focus a refusal hands back stays on it.
            aria-disabled={!ready}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => ready && void save()}
          >
            {companion?.label ?? t("save")}
          </Button>
        )}
      </div>
      {refusal && (
        <Refused
          kind={item.kind}
          refusal={refusal}
          settings={state.settings}
          onChange={() => {
            setDraft((d) => ({ ...d, ...refusal.fit }));
            setRefusal(null);
          }}
          onGive={
            companion
              ? undefined
              : (other) => {
                  setOpened({ item: { kind: other.kind, id: other.id }, missing: refusal.missing });
                  setRefusal(null);
                }
          }
          onCancel={() => setRefusal(null)}
          returnFocus={saveButton}
        />
      )}
      {opened && (
        <Companion
          item={opened.item}
          api={api}
          missing={opened.missing}
          label={t("saveBoth", { the: t(`the.${item.kind}`) })}
          save={(other) => api.set({ ...change, with: other })}
          onClose={() => setOpened(null)}
          onChanged={() => {
            setOpened(null);
            api.get(item).then(
              (now) => onChanged?.(state, now),
              () => setProblem("failed"),
            );
          }}
          onSaved={() => {
            setOpened(null);
            void client.invalidateQueries({ queryKey: ["access", item.kind, item.id] });
            onSaved?.(t("saved", { name: state.name }));
            onClose();
          }}
        />
      )}
    </>
  );
}

type OptionsProps = {
  ref: React.RefObject<HTMLFieldSetElement | null>;
  kind: AccessKind;
  state: AccessState;
  value: Access;
  disabled: boolean;
  onChange: (access: Access) => void;
};

/** Private, Workspace and Custom, each with what it means for this item. */
function Options({ ref, kind, state, value, disabled, onChange }: OptionsProps) {
  const { t } = useTranslation("access");
  const ids = useId();
  const help = (access: Access) =>
    access === "private"
      ? isYours(state)
        ? t("help.private")
        : state.owner
          ? t("help.privateOther", { name: state.owner.name })
          : t("help.privateNoOwner")
      : access === "workspace"
        ? t(kind === "page" ? "help.workspace_page" : `help.workspace_${state.gives === "view" ? viewWord(kind) : "edit"}`, { workspace: state.workspace })
        : t("help.custom");
  return (
    <fieldset ref={ref} className="space-y-1" disabled={disabled}>
      <legend className="sr-only">{t("label")}</legend>
      {offered(state).map((access) => (
        <label
          key={access}
          className={cn("flex min-h-11 cursor-pointer items-start gap-3 rounded-xl px-3 py-2 hover:bg-hover", value === access && "bg-stripe")}
        >
          <input
            type="radio"
            name={`${ids}-access`}
            checked={value === access}
            onChange={() => onChange(access)}
            aria-describedby={`${ids}-${access}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <span className="block font-semibold">{t(`options.${access}`)}</span>
            <span id={`${ids}-${access}`} className="block text-[13px] text-muted">
              {help(access)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

type ListProps = {
  kind: AccessKind;
  state: AccessState;
  draft: Draft;
  directory: Directory | undefined;
  names: Map<string, string>;
  readOnly: ReadonlySet<string>;
  live: ReadonlySet<string> | null | undefined;
  disabled: boolean;
  onGrants: (grants: Grant[]) => void;
  onTakeOver: (() => void) | undefined;
};

/** A Custom list: the owner first, with no level, then each line with its level and Remove, and the field that adds one. */
function List({ kind, state, draft, directory, names, readOnly, live, disabled, onGrants, onTakeOver }: ListProps) {
  const { t } = useTranslation("access");
  const teams = new Map((directory?.teams ?? []).map((team) => [`t:${team.teamId}`, team]));
  const label = (s: Subject) =>
    "everyone" in s
      ? t("everyone", { workspace: state.workspace })
      : "teamId" in s
        ? t("team", { name: teams.get(keyOf(s))?.name ?? "", count: teams.get(keyOf(s))?.people.length ?? 0 })
        : (names.get(keyOf(s)) ?? "");
  // A person also let in, higher, through a team on the list.
  const through = (s: Subject, level: Level) => {
    if (!("userId" in s)) return null;
    const by = draft.grants
      .filter((g) => "teamId" in g.subject && RANK[g.level] > RANK[level] && teams.get(keyOf(g.subject))?.people.includes(s.userId))
      .reduce<Grant | undefined>((top, g) => (top && RANK[top.level] >= RANK[g.level] ? top : g), undefined);
    return by ? t("through", { level: t(`level.${levelWord(kind, by.level)}`), team: teams.get(keyOf(by.subject))!.name }) : null;
  };
  const levels = levelsOf(kind);
  const isYou = (s: Subject) => "userId" in s && s.userId === state.you;
  const box = useRef<HTMLDivElement>(null);
  // Focus the next Remove button, or the add field, once the removed row is gone.
  const remove = (i: number) => {
    onGrants(draft.grants.filter((_, j) => j !== i));
    requestAnimationFrame(() => {
      const left = box.current?.querySelectorAll<HTMLElement>("[data-remove]") ?? [];
      (left[Math.min(i, left.length - 1)] ?? box.current?.querySelector<HTMLElement>("[role=combobox]"))?.focus();
    });
  };
  return (
    <div ref={box}>
      <ul aria-label={t("label")} className="space-y-0.5 rounded-2xl bg-stripe p-1">
        <li className="flex min-h-13 items-center gap-2 rounded-xl px-2">
          <Avatar name={state.owner?.name ?? ""} />
          <span className="min-w-0 flex-1 font-medium">
            {state.owner?.name ?? <span className="text-muted">{t("noOwner")}</span>}{" "}
            {isYours(state) && <span className="rounded-full bg-soft px-2.5 text-[12px]">{t("you")}</span>}
          </span>
          <span className="px-3 text-[14px] text-muted">{t("owner")}</span>
          {onTakeOver && changeable(state) && !isYours(state) && !draft.takeOver && (
            <Button variant="secondary" size="sm" disabled={disabled} onClick={onTakeOver}>
              {t("makeItMine")}
            </Button>
          )}
        </li>
        {draft.grants.map((g, i) => {
          const name = label(g.subject);
          const capped = readOnly.has(keyOf(g.subject));
          const sub = capped ? t("readOnly") : through(g.subject, g.level);
          return (
            <li
              key={keyOf(g.subject)}
              className={cn(
                "flex min-h-13 flex-wrap items-center gap-2 rounded-xl px-2 py-1 sm:flex-nowrap",
                live?.has(keyOf(g.subject)) && "bg-surface shadow-pop",
              )}
            >
              <Avatar
                name={"teamId" in g.subject ? (teams.get(keyOf(g.subject))?.name ?? "") : name}
                kind={"everyone" in g.subject ? "everyone" : "teamId" in g.subject ? "team" : "person"}
              />
              <span className="min-w-0 flex-1 basis-[calc(100%-3rem)] sm:basis-auto">
                <span className="block font-medium">
                  {name} {isYou(g.subject) && <span className="rounded-full bg-soft px-2.5 text-[12px]">{t("you")}</span>}
                </span>
                {sub && <span className="block text-[12px] text-muted">{sub}</span>}
              </span>
              {capped || levels.length === 1 ? (
                <span className="ml-10 flex-1 px-3 text-[14px] text-muted sm:ml-0 sm:w-52 sm:flex-none">{t(`level.${levelWord(kind, "view")}`)}</span>
              ) : (
                <Select
                  value={g.level}
                  disabled={disabled}
                  onValueChange={(level) => onGrants(draft.grants.map((h, j) => (j === i ? { ...h, level: level as Level } : h)))}
                >
                  <SelectTrigger aria-label={t("accessFor", { name })} className="ml-10 flex-1 sm:ml-0 sm:w-52 sm:flex-none">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {levels.map((level) => (
                      <SelectItem key={level} value={level}>
                        {t(`level.${levelWord(kind, level)}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Button variant="ghost" size="icon" disabled={disabled} aria-label={t("remove", { name })} data-remove onClick={() => remove(i)}>
                <XIcon />
              </Button>
            </li>
          );
        })}
      </ul>
      {draft.grants.length === 0 && (
        <p className="mt-2 text-[13px] text-muted">
          {isYours(state) || draft.takeOver ? t("onlyYou") : state.owner ? t("onlyOwner", { name: state.owner.name }) : t("onlyNobody")}
        </p>
      )}
      {!disabled && (
        <Add
          state={state}
          directory={directory}
          listed={new Set([...draft.grants.map((g) => keyOf(g.subject)), ...(state.owner ? [`u:${state.owner.userId}`] : [])])}
          onAdd={(subject) => onGrants([...draft.grants, { subject, level: "view" }])}
        />
      )}
    </div>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");

function Avatar({ name, kind = "person" }: { name: string; kind?: "person" | "team" | "everyone" }) {
  return (
    <span
      aria-hidden
      className={cn("grid size-8 shrink-0 place-items-center text-[12px] font-bold", kind === "team" ? "rounded-lg bg-soft" : "rounded-full bg-soft")}
    >
      {kind === "everyone" ? <UsersIcon className="size-4" /> : initials(name)}
    </span>
  );
}

type Option = { key: string; subject: Subject; name: string };

/** One field adds a person, a team or everyone: typing filters, the arrows move, Enter adds. */
function Add({
  state,
  directory,
  listed,
  onAdd,
}: {
  state: AccessState;
  directory: Directory | undefined;
  listed: ReadonlySet<string>;
  onAdd: (s: Subject) => void;
}) {
  const { t } = useTranslation("access");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const all: Option[] = [
    { key: "everyone", subject: { everyone: true }, name: t("everyone", { workspace: state.workspace }) },
    ...(directory?.teams ?? []).map((team) => ({ key: `t:${team.teamId}`, subject: { teamId: team.teamId }, name: team.name })),
    ...(directory?.people ?? []).map((p) => ({ key: `u:${p.userId}`, subject: { userId: p.userId }, name: p.name })),
  ];
  const typed = query.trim().toLowerCase();
  const options = typed ? all.filter((o) => !listed.has(o.key) && o.name.toLowerCase().includes(typed)) : [];
  const open = options.length > 0;
  const pick = (o: Option) => {
    onAdd(o.subject);
    setQuery("");
    setActive(0);
  };
  return (
    <div className="relative mt-2.5">
      <SearchIcon aria-hidden className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted" />
      <input
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        aria-label={t("add")}
        placeholder={t("add")}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (!open) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => (a + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            pick(options[active]!);
          } else if (e.key === "Escape") {
            e.stopPropagation();
            setQuery("");
          }
        }}
        className="h-11 w-full rounded-xl border border-input bg-surface pr-3 pl-10 text-[15px]"
      />
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label={t("add")}
          className="absolute inset-x-0 top-full z-10 mt-1 max-h-56 overflow-auto rounded-xl bg-surface p-1 shadow-pop"
        >
          {options.map((o, i) => (
            <li
              key={o.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o);
              }}
              className={cn("flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2", i === active && "bg-active")}
            >
              <Avatar name={o.name} kind={o.key === "everyone" ? "everyone" : o.key.startsWith("t:") ? "team" : "person"} />
              {o.name}
            </li>
          ))}
        </ul>
      )}
      <p role="status" className="mt-1 text-[13px] text-muted empty:hidden">
        {typed && !open && directory ? t("noMatch", { query: query.trim() }) : ""}
      </p>
    </div>
  );
}

const list = (names: string[], language: string) => new Intl.ListFormat(language, { type: "conjunction" }).format(names);

/** What the save will do, said before it: who loses access, what stops for them, and losing one's own manage right. */
function Consequences({ state, draft, preview }: { state: AccessState; draft: Draft; preview: AccessPreview | undefined }) {
  const { t, i18n } = useTranslation("access");
  const lines: string[] = [];
  if (draft.takeOver) lines.push(state.owner ? t("mine", { item: state.name, owner: state.owner.name }) : t("mineNoOwner", { item: state.name }));
  if (preview) {
    const { losing, using } = preview;
    if (losing.names.length)
      lines.push(
        losing.others
          ? t("losingMore", { names: losing.names.join(", "), count: losing.others })
          : t("losing", { names: list(losing.names, i18n.language), count: losing.names.length }),
      );
    if (using.names.length && using.restricted)
      lines.push(t("using_both", { names: list(using.names, i18n.language), count: using.restricted, item: state.name }));
    else if (using.names.length) lines.push(t("using_named", { names: list(using.names, i18n.language), item: state.name }));
    else if (using.restricted) lines.push(t("using_restricted", { count: using.restricted, item: state.name }));
    if (preview.stopChanging) lines.push(t("stopChanging", { count: preview.stopChanging, item: state.name }));
    if (preview.selfLosesManage) lines.push(t("selfLoses"));
  }
  return (
    <div role="status" className="empty:hidden">
      {lines.length > 0 && (
        <div className="space-y-1.5 rounded-2xl bg-soft px-4 py-3 text-[14px]">
          {lines.map((line, i) => (
            <p key={line} className="flex gap-1.5">
              {i === 0 && preview?.losing.names.length ? <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" /> : null}
              {line}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

type RefusedProps = {
  kind: AccessKind;
  refusal: AccessRefusal;
  /** What this item takes: the list that fits is offered only when its setting is one. */
  settings: Access[];
  onChange: () => void;
  /** Absent in the other item's dialog: one save carries two items at most. */
  onGive: ((other: AccessRefusal["items"][number]) => void) | undefined;
  onCancel: () => void;
  returnFocus: React.RefObject<HTMLButtonElement | null>;
};

/** The refused save, as an alert over the dialog: why, that nothing was saved, and the ways out. */
function Refused({ kind, refusal, settings, onChange, onGive, onCancel, returnFocus }: RefusedProps) {
  const fits = settings.includes(refusal.fit.access);
  const { t, i18n } = useTranslation("access");
  const verb = t(`verb.${viewWord(kind)}`);
  const one = refusal.items.length === 1 && refusal.restricted === 0 ? refusal.items[0]! : null;
  const primary = useRef<HTMLButtonElement>(null);
  const people = refusal.people.others
    ? t("refused.people_other", { names: refusal.people.names.join(", "), count: refusal.people.others })
    : t("refused.people_one", { names: list(refusal.people.names, i18n.language) });
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        role="alertdialog"
        className="max-w-2xl"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          primary.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current?.focus();
        }}
      >
        <DialogTitle className="font-heading text-xl tracking-[-0.035em]">
          {one ? t("refused.title", { verb, this: t(`this.${kind}`), item: one.name }) : t("refused.titleRestricted", { verb, this: t(`this.${kind}`) })}
        </DialogTitle>
        <DialogDescription>
          {people} {refusal.restricted && !refusal.items.length ? t("refused.whyRestricted") : t("refused.why")}
        </DialogDescription>
        {refusal.items
          .filter((other) => !other.manage && other.manager)
          .map((other) => (
            <p key={other.id} className="rounded-2xl bg-soft px-4 py-3 text-[14px]">
              {t("refused.ask", { name: other.manager, item: other.name })}
            </p>
          ))}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button ref={fits ? undefined : primary} variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
          {one?.manage && onGive && (
            <Button variant="secondary" onClick={() => onGive(one)}>
              {t("refused.give", { item: one.name })}
            </Button>
          )}
          {fits && (
            <Button ref={primary} onClick={onChange}>
              {t("refused.change", { verb, this: t(`this.${kind}`) })}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What couldn't be loaded or checked, with Try again; a status while it still loads. */
function Problem({ failed, text, retry = true, onRetry }: { failed: boolean; text: React.ReactNode; retry?: boolean; onRetry: () => void }) {
  const { t } = useTranslation("access");
  return failed ? (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-2xl bg-soft px-4 py-3 text-[14px]">
      {text}
      <Button variant="secondary" size="sm" disabled={!retry} onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  ) : (
    <p role="status" className="text-[14px] text-muted">
      {text}
    </p>
  );
}

type CompanionProps = {
  item: Item;
  api: AccessApi;
  missing: Subject[];
  label: string;
  save: (change: AccessChange) => Promise<SetResult>;
  onClose: () => void;
  onSaved: () => void;
  /** Either item changed before the save: the first one reloads and says so. */
  onChanged: () => void;
};

/** The other item's access, opened from a refusal with the people it lacks at Can view: one save writes both. */
function Companion({ item, api, missing, label, save, onClose, onSaved, onChanged }: CompanionProps) {
  const { t } = useTranslation("access");
  const state = useQuery({ queryKey: ["access", item.kind, item.id], queryFn: () => api.get(item), gcTime: 0, retry: false });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl" aria-describedby={undefined}>
        {state.data ? (
          <Editor item={item} api={api} state={state.data} onClose={onClose} onSaved={onSaved} companion={{ missing, save, label, onChanged }} />
        ) : (
          <>
            <DialogTitle className="font-heading text-xl tracking-[-0.035em]">{t("label")}</DialogTitle>
            <p role={state.isError ? "alert" : "status"} className="text-[14px] text-muted">
              {notFound(state.error) ? t("notFound") : state.isError ? t("loadFailed") : t("loading")}
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
