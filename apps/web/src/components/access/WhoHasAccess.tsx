import { byList, openToAll, ownersAlone, READ_ONLY_VIEWS } from "@dispand/domain/access/settings";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { EyeIcon, SearchIcon, TriangleAlertIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { type TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { invalidatePaths, staleQueries } from "../../lib/query-client.ts";
import { refusal as refused } from "../../lib/refusal.ts";
import type {
  Access,
  AccessApi,
  AccessChange,
  AccessDraft,
  AccessKind,
  AccessNotes,
  AccessPreview,
  AccessRefusal,
  AccessState,
  Directory,
  Extra,
  ExtraOf,
  Grant,
  Item,
  Level,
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
/** What the server checks of a draft: a list only for Custom. */
const changeOf = (item: Item, draft: Pick<Draft, "access" | "grants">): AccessDraft => ({
  kind: item.kind,
  id: item.id,
  access: draft.access,
  grants: byList(draft) ? draft.grants : [],
});

/** The item's header line: who has access, its owner, and Change for those who manage its access. */
export function AccessLine({ state, onChange }: { state: AccessState; onChange: () => void }) {
  const { t } = useTranslation("access");
  const only = byList(state) && state.grants.length === 0;
  const mine = isYours(state);
  return (
    <p className="flex flex-wrap items-center gap-2.5 text-[14px]">
      <span className="rounded-full bg-soft px-3 py-1 font-medium">
        {only && mine ? t("line.customOnly") : only && state.owner ? t("line.customOwner", { name: state.owner.name }) : t(`line.${state.access}`)}
      </span>
      {!state.ownerHidden && <span className="text-muted">{state.owner ? t("ownerLine", { name: state.owner.name }) : t("noOwner")}</span>}
      {changeable(state) && (
        // Not a submit: the line may sit in an item's form (an agent's, a trigger's).
        <Button type="button" variant="secondary" size="sm" onClick={onChange}>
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
export function WhoHasAccess({
  item,
  api,
  extra,
  extraOf,
  onClose,
  onSaved,
}: {
  item: Item;
  api: AccessApi;
  extra?: Extra | undefined;
  extraOf?: ExtraOf | undefined;
  onClose: () => void;
  onSaved?: (message: string) => void;
}) {
  const { t } = useTranslation("access");
  const client = useQueryClient();
  const state = useQuery({ queryKey: ["access", item.kind, item.id], queryFn: () => api.get(item), gcTime: 0, retry: false });
  const [live, setLive] = useState<ReadonlySet<string> | null>(null);
  const [saving, setSaving] = useState(false);
  // Each reload starts the editor again, even when only the other item of a save of both changed.
  const [reloads, setReloads] = useState(0);
  // Someone else saved first: the list reloads as it is now, and the lines they changed are marked.
  const changed = (before: AccessState, now: AccessState) => {
    const was = new Map(before.grants.map((g) => [keyOf(g.subject), g.level]));
    setLive(new Set(now.grants.filter((g) => was.get(keyOf(g.subject)) !== g.level).map((g) => keyOf(g.subject))));
    client.setQueryData(["access", item.kind, item.id], now);
    // Read again as a whole: every check, whatever it read before.
    client.removeQueries({ queryKey: ["access", "check"] });
    setReloads((n) => n + 1);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-w-xl" aria-describedby={undefined}>
        {state.data ? (
          <Editor
            key={`${state.data.version}-${reloads}`}
            item={item}
            api={api}
            saving={saving}
            setSaving={setSaving}
            extra={extra}
            extraOf={extraOf}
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
  extra?: Extra | undefined;
  extraOf?: ExtraOf | undefined;
  state: AccessState;
  onClose: () => void;
  onSaved?: ((message: string) => void) | undefined;
  /** Whether a save goes, kept by the dialog: it isn't dismissed meanwhile, whatever then says it. */
  saving: boolean;
  setSaving: (saving: boolean) => void;
  /**
   * The other item a refusal opened: its lines are added, it is checked and saved with the first item's change as that was
   * reviewed (`first`). `onRefused`: the server refused the save of both for a rule of a kind, said back in the first item's dialog.
   */
  companion?: {
    missing: Subject[];
    first: Omit<AccessChange, "version">;
    /** The first item as it was when its change was chosen: its notes are said again here, as the combined check reads them. */
    firstState: AccessState;
    label: string;
    onChanged: () => void;
    onRefused: (why: string) => void;
  };
  /** Lines someone else changed while this dialog was open; null until a save found the access changed. */
  live?: ReadonlySet<string> | null;
  onChanged?: (before: AccessState, now: AccessState) => void;
};

/** The draft a dialog opens with: the item's access, plus, in the other item's dialog, the people it lacks at Can view. */
function startDraft(state: AccessState, missing: Subject[] | undefined): Draft {
  const start = draftOf(state);
  if (!missing) return start;
  if (!state.settings.includes("custom")) return { ...start, access: "workspace" };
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
        {state.ownerHidden ? t(`kind.${kind}`) : t("subtitle", { kind: t(`kind.${kind}`), owner: state.owner?.name, context: state.owner ? "" : "none" })}
      </DialogDescription>
    </div>
  );
}

/**
 * The checked state of what the dialog saves, the one place it is read: the server's check of the draft, with the other item's
 * when there is one, for every item the save writes. Complete only once read for this very draft and not being read again; the
 * save sends exactly the versions it gave, and a save the server finds otherwise is `changed`.
 */
type Taking = AccessDraft & { takeOver: boolean };
function useChecked(api: AccessApi, state: AccessState, draft: Taking, first: Taking | undefined, enabled: boolean) {
  // Taken over too, as the save sends it: what that drops is in the check.
  const { takeOver, ...main } = first ?? draft;
  const asked = { ...main, ...(first ? { with: changeOf(draft, draft) } : {}), ...(takeOver ? { takeOver: true } : {}) };
  const check = useQuery({
    queryKey: ["access", "check", state.version, asked],
    queryFn: () => api.preview(asked),
    enabled,
    retry: false,
    gcTime: 0,
  });
  const items = enabled && check.isSuccess && !check.isFetching ? check.data.items : undefined;
  return { check, items, mine: items?.[first ? 1 : 0] };
}

/** The first item's change still refused while this one passes: why a save of both waits. */
function FirstStill({ name }: { name: string }) {
  const { t } = useTranslation("access");
  return (
    <p role="status" className="text-[13px] text-muted">
      {t("refused.firstStill", { name })}
    </p>
  );
}

/** What a refused save was over, read again: what lists it, and the dialog's own, by their keys, its state and every check. */
function readAgain(client: QueryClient, item: Item) {
  void invalidatePaths(client, staleQueries([["access", "set"]]));
  void client.invalidateQueries({ queryKey: ["access", item.kind, item.id] });
  void client.resetQueries({ queryKey: ["access", "check"] });
}

function Editor({ item, api, extra, extraOf, state, onClose, onSaved, saving, setSaving, companion, live, onChanged }: EditorProps) {
  const { t } = useTranslation("access");
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => startDraft(state, companion?.missing));
  const [problem, setProblem] = useState<"failed" | "changed" | null>(live ? "changed" : null);
  // Why the server refused the save, said as it wrote it: a rule of this kind of item.
  const [said, setSaid] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<AccessRefusal | null>(null);
  // The other item a refusal opened, with this item's change as it was reviewed: both are checked and saved together.
  const [opened, setOpened] = useState<{ item: Item; missing: Subject[]; first: Omit<AccessChange, "version"> } | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLFieldSetElement>(null);
  // Once loaded, focus is on the option chosen, as a radio group's is.
  useEffect(() => options.current?.querySelector<HTMLInputElement>("input:checked")?.focus(), []);
  const dir = useQuery({ queryKey: ["access", "directory"], queryFn: api.directory, enabled: byList(draft), retry: false });
  const initial = draftOf(state);
  const dirty = draft.access !== initial.access || draft.takeOver || (byList(draft) && !sameList(draft.grants, initial.grants));
  const change = changeOf(item, draft);
  const first = companion?.first;
  const taking = (of: Item, d: Draft) => ({ ...changeOf(of, d), takeOver: d.takeOver });
  const { check, items, mine } = useChecked(api, state, taking(item, draft), first && taking(first, first), dirty || !!companion);
  // Refused as it is chosen, it is said in the dialog and Save waits; a refused save is said over it.
  const refusedNow = mine?.refused;
  const shown = refusal ?? refusedNow;
  // A save waits for the whole check, and the list for its names.
  // Both changes of a companion save must pass: a refusal of the other one waits as this one's does.
  const ready = items !== undefined && (!byList(draft) || dir.data !== undefined) && !items.some((i) => i.refused);

  const done = () => {
    void client.invalidateQueries({ queryKey: ["access", item.kind, item.id] });
    onSaved?.(t("saved", { name: state.name }));
    onClose();
  };
  // Refused by the server for a rule of a kind: said here, and all it read is read again.
  const saidBack = (why: string) => (setSaid(why), readAgain(client, item));

  async function save(checked: AccessPreview[]) {
    setSaving(true);
    setProblem(null);
    setSaid(null);
    try {
      const result = await api.set(
        first
          ? { ...first, version: checked[0]!.version, with: { ...change, version: checked[1]!.version } }
          : { ...change, takeOver: draft.takeOver, version: checked[0]!.version },
      );
      if ("version" in result) done();
      else if ("refused" in result) setRefusal(result.refused);
      else if (companion) companion.onChanged();
      else onChanged?.(state, await api.get(item));
    } catch (error) {
      const why = refused(error, "", ["BAD_REQUEST", "CONFLICT", "FORBIDDEN"]);
      if (notFound(error)) void client.resetQueries({ queryKey: ["access", item.kind, item.id] });
      else if (why) (companion?.onRefused ?? saidBack)(why);
      else setProblem("failed");
    } finally {
      setSaving(false);
    }
  }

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
      {byList(draft) && !dir.data && <Problem failed={dir.isError} text={dir.isError ? t("loadFailed") : t("loading")} onRetry={() => void dir.refetch()} />}
      {byList(draft) && dir.data && (
        <List
          kind={item.kind}
          state={state}
          draft={draft}
          directory={dir.data}
          live={live}
          disabled={!changeable(state) || saving}
          onGrants={(grants) => setDraft((d) => ({ ...d, grants }))}
          // A save made with another one changes access only: its owner stays.
          onTakeOver={companion ? undefined : () => setDraft((d) => ({ ...d, takeOver: true }))}
        />
      )}
      <Consequences state={state} draft={draft} preview={mine} />
      {extra?.notes && <div className="space-y-1.5 text-[13px] text-muted empty:hidden">{extra.notes(draft.access, state, mine?.notes, onClose)}</div>}
      {companion && <AlsoSaved extraOf={extraOf} first={companion.first} state={companion.firstState} notes={items?.[0]?.notes} close={onClose} />}
      {companion && items?.[0]?.refused && !refusedNow && <FirstStill name={companion.firstState.name} />}
      {check.isError && <Problem failed text={refused(check.error, t("previewFailed"), ["BAD_REQUEST", "FORBIDDEN"])} onRetry={() => void check.refetch()} />}
      {byList(draft) && restrictedList(draft.grants) && (
        <p className="flex gap-2 text-[13px] text-muted">
          <EyeIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>{t("oversee")}</span>
        </p>
      )}
      <Unsaved problem={problem} said={said} retry={ready} onRetry={() => items && void save(items)} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="ghost" disabled={saving} onClick={onClose}>
          {t("cancel")}
        </Button>
        {changeable(state) && (
          <Button
            ref={saveButton}
            disabled={saving || (!dirty && !companion)}
            // Not disabled while it waits, so focus a refusal hands back stays on it.
            aria-disabled={!ready}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => ready && void save(items)}
          >
            {companion?.label ?? t("save")}
          </Button>
        )}
      </div>
      {shown && (
        <Refused
          inline={!refusal}
          kind={item.kind}
          refusal={shown}
          settings={state.settings}
          onChange={() => {
            setDraft((d) => ({ ...d, ...shown.fit }));
            setRefusal(null);
          }}
          onGive={
            companion
              ? undefined
              : (other) => (
                  setOpened({ item: { kind: other.kind, id: other.id }, missing: shown.missing, first: { ...change, takeOver: draft.takeOver } }),
                  setRefusal(null)
                )
          }
          onCancel={() => setRefusal(null)}
          returnFocus={saveButton}
        />
      )}
      {opened && (
        <Companion
          item={opened.item}
          api={api}
          extraOf={extraOf}
          missing={opened.missing}
          first={opened.first}
          firstState={state}
          label={t("saveBoth", { the: t(`the.${item.kind}`) })}
          onClose={() => setOpened(null)}
          // Back in this dialog, where a trigger's new count shows before choosing again.
          onRefused={(why) => (setOpened(null), saidBack(why))}
          onChanged={() => {
            setOpened(null);
            api.get(item).then(
              (now) => onChanged?.(state, now),
              () => setProblem("failed"),
            );
          }}
          onSaved={() => (setOpened(null), done())}
        />
      )}
    </>
  );
}

/** In the other item's dialog, what the save of both writes of the first item, as the check of both reads it: all it writes is shown before it is saved. */
function AlsoSaved({
  extraOf,
  first,
  state,
  notes,
  close,
}: {
  extraOf: ExtraOf | undefined;
  first: Item & { access: Access };
  state: AccessState;
  notes: AccessNotes | undefined;
  close: () => void;
}) {
  const { t } = useTranslation("access");
  const said = extraOf?.(first)?.notes?.(first.access, state, notes, close);
  return said ? (
    <div className="space-y-1.5 text-[13px] text-muted">
      <p className="font-medium text-foreground">{t("alsoSaved", { item: state.name })}</p>
      {said}
    </div>
  ) : null;
}

/** Why the save didn't go through: it failed (with Try again), the server refused it for a rule of its kind, or someone else saved first. */
function Unsaved({ problem, said, retry, onRetry }: { problem: "failed" | "changed" | null; said: string | null; retry: boolean; onRetry: () => void }) {
  const { t } = useTranslation("access");
  return (
    <>
      {problem === "failed" && <Problem failed text={<b className="text-destructive">{t("saveFailed")}</b>} retry={retry} onRetry={onRetry} />}
      {said && (
        <p role="alert" className="rounded-2xl bg-soft px-4 py-3 text-[14px]">
          {said}
        </p>
      )}
      {problem === "changed" && (
        <p role="alert" className="rounded-2xl bg-soft px-4 py-3 text-[14px] font-semibold">
          {t("changed")}
        </p>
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
    ownersAlone({ access })
      ? isYours(state)
        ? t(kind === "skill" ? "help.privateSkill" : kind === "runner" || kind === "harness" ? "help.privateHeld" : "help.private")
        : state.owner
          ? t("help.privateOther", { name: state.owner.name })
          : t(kind === "skill" ? "help.privateNoOwnerSkill" : "help.privateNoOwner")
      : openToAll({ access })
        ? t(kind === "page" ? "help.workspace_page" : `help.workspace_${state.gives === "view" ? viewWord(kind) : "edit"}`, { workspace: state.workspace })
        : t(kind === "agent" ? "help.custom_agent" : "help.custom");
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
  live: ReadonlySet<string> | null | undefined;
  disabled: boolean;
  onGrants: (grants: Grant[]) => void;
  onTakeOver: (() => void) | undefined;
};

/** A Custom list: the owner first, with no level, then each line with its level and Remove, and the field that adds one. */
/** The teams a list may name: the built-in ones first, by their names on People and with no people told (`people` undefined), then the workspace's own. */
function teamsOf(directory: Directory | undefined, t: TFunction<"access">): { teamId: string; name: string; people?: string[] }[] {
  return [...(directory?.builtins ?? []).map(({ teamId, builtin }) => ({ teamId, name: t(`builtin.${builtin}`) })), ...(directory?.teams ?? [])];
}

function List({ kind, state, draft, directory, live, disabled, onGrants, onTakeOver }: ListProps) {
  const { t } = useTranslation("access");
  const names = new Map((directory?.people ?? []).map((p) => [`u:${p.userId}`, p.name]));
  const readOnly = new Set((directory?.people ?? []).filter((p) => p.readOnly).map((p) => `u:${p.userId}`));
  const teams = new Map(teamsOf(directory, t).map((team) => [`t:${team.teamId}`, team]));
  const label = (s: Subject) =>
    "everyone" in s
      ? t("everyone", { workspace: state.workspace })
      : "teamId" in s
        ? teams.get(keyOf(s))?.people
          ? t("team", { name: teams.get(keyOf(s))!.name, count: teams.get(keyOf(s))!.people!.length })
          : (teams.get(keyOf(s))?.name ?? "")
        : (names.get(keyOf(s)) ?? "");
  // A person also let in, higher, through a team on the list.
  const through = (s: Subject, level: Level) => {
    if (!("userId" in s)) return null;
    const by = draft.grants
      .filter((g) => "teamId" in g.subject && RANK[g.level] > RANK[level] && teams.get(keyOf(g.subject))?.people?.includes(s.userId))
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
          kind={kind}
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
  kind,
  state,
  directory,
  listed,
  onAdd,
}: {
  kind: AccessKind;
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
    ...teamsOf(directory, t).map((team) => ({ key: `t:${team.teamId}`, subject: { teamId: team.teamId }, name: team.name })),
    // A Read-only person is offered only what they may view: never an agent or a trigger, which they don't use.
    ...(directory?.people ?? [])
      .filter((p) => !p.readOnly || READ_ONLY_VIEWS.includes(kind))
      .map((p) => ({ key: `u:${p.userId}`, subject: { userId: p.userId }, name: p.name })),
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
    // Counted, never named, around a built-in team: who is in it follows the roles.
    else if (losing.others) lines.push(t("losingCount", { count: losing.others }));
    if (using.names.length && using.restricted)
      lines.push(t("using_both", { names: list(using.names, i18n.language), count: using.restricted, item: state.name }));
    else if (using.names.length) lines.push(t("using_named", { names: list(using.names, i18n.language), item: state.name }));
    else if (using.restricted) lines.push(t("using_restricted", { count: using.restricted, item: state.name }));
    if (preview.stopChanging) lines.push(t("stopChanging", { count: preview.stopChanging, item: state.name }));
    if (preview.privateTo) lines.push(t("privateTo", { item: state.name, name: preview.privateTo }));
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
  /** What this item takes: the setting that fits is offered only when it is one. */
  settings: Access[];
  /** Said in the dialog as the setting is chosen, before any save: nothing to cancel, and nothing was saved. */
  inline?: boolean;
  onChange: () => void;
  /** Absent in the other item's dialog: one save carries two items at most. */
  onGive: ((other: AccessRefusal["items"][number]) => void) | undefined;
  onCancel: () => void;
  returnFocus: React.RefObject<HTMLButtonElement | null>;
};

/** The refused save, as an alert over the dialog (or in it, as the setting is chosen): why, and the ways out. */
function Refused({ kind, refusal, settings, inline = false, onChange, onGive, onCancel, returnFocus }: RefusedProps) {
  const fits = settings.includes(refusal.fit.access);
  const { t, i18n } = useTranslation("access");
  const verb = t(`verb.${viewWord(kind)}`);
  const one = refusal.items.length === 1 && refusal.restricted === 0 ? refusal.items[0]! : null;
  const primary = useRef<HTMLButtonElement>(null);
  // Nobody is short, yet it would start nothing: a trigger on an agent still private.
  const nobody = !refusal.people.names.length && !refusal.people.others && !refusal.counted;
  // A kind that takes no Custom: its ways out are to keep it private, or to open the other item too.
  const narrows = ownersAlone(refusal.fit);
  const people = [
    !refusal.people.names.length
      ? ""
      : refusal.people.others
        ? t("refused.people_other", { names: refusal.people.names.join(", "), count: refusal.people.others })
        : t("refused.people_one", { names: list(refusal.people.names, i18n.language) }),
    // Let in by Managers or Members, whose people the dialog never shows: counted, never named.
    refusal.counted ? t("refused.counted", { count: refusal.counted }) : "",
  ]
    .filter(Boolean)
    .join(" ");
  const title =
    nobody && one
      ? t("refused.titleNobody", { item: one.name, this: t(`this.${kind}`) })
      : one
        ? t("refused.title", { verb, this: t(`this.${kind}`), item: one.name })
        : t("refused.titleRestricted", { verb, this: t(`this.${kind}`) });
  const why = [
    people,
    nobody ? t("refused.whyNobody") : refusal.restricted && !refusal.items.length ? t("refused.whyRestricted") : t("refused.why"),
    inline ? "" : t("refused.nothing"),
  ]
    .filter(Boolean)
    .join(" ");
  const asks = refusal.items
    .filter((other) => !other.manage && other.manager)
    .map((other) => (
      <p key={other.id} className="rounded-2xl bg-soft px-4 py-3 text-[14px]">
        {t("refused.ask", { name: other.manager, item: other.name })}
      </p>
    ));
  const ways = (
    <>
      {one?.manage && onGive && (
        <Button type="button" variant="secondary" onClick={() => onGive(one)}>
          {narrows ? t("refused.openToo", { item: one.name }) : t("refused.give", { item: one.name })}
        </Button>
      )}
      {fits && (
        <Button ref={inline ? undefined : primary} type="button" onClick={onChange}>
          {narrows ? t("refused.keep", { this: t(`this.${kind}`) }) : t("refused.change", { verb, this: t(`this.${kind}`) })}
        </Button>
      )}
    </>
  );
  if (inline)
    return (
      <div role="alert" className="space-y-2 rounded-2xl bg-soft px-4 py-3 text-[14px]">
        <p className="font-semibold">{title}</p>
        <p>{why}</p>
        {asks}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{ways}</div>
      </div>
    );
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
        <DialogTitle className="font-heading text-xl tracking-[-0.035em]">{title}</DialogTitle>
        <DialogDescription>{why}</DialogDescription>
        {asks}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button ref={fits ? undefined : primary} variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
          {ways}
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
  extraOf?: ExtraOf | undefined;
  missing: Subject[];
  first: Omit<AccessChange, "version">;
  firstState: AccessState;
  label: string;
  onClose: () => void;
  onSaved: () => void;
  /** Either item changed before the save: the first one reloads and says so. */
  onChanged: () => void;
  onRefused: (why: string) => void;
};

/** The other item's access, opened from a refusal with the people it lacks at Can view: one check and one save cover both. */
function Companion({ item, api, extraOf, missing, first, firstState, label, onClose, onSaved, onChanged, onRefused }: CompanionProps) {
  const { t } = useTranslation("access");
  const state = useQuery({ queryKey: ["access", item.kind, item.id], queryFn: () => api.get(item), gcTime: 0, retry: false });
  const [saving, setSaving] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-w-xl" aria-describedby={undefined}>
        {state.data ? (
          <Editor
            item={item}
            api={api}
            saving={saving}
            setSaving={setSaving}
            extra={extraOf?.(item)}
            extraOf={extraOf}
            state={state.data}
            onClose={onClose}
            onSaved={onSaved}
            companion={{ missing, first, firstState, label, onChanged, onRefused }}
          />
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
