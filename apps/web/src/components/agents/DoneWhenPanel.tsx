import { openToAll } from "@dispand/domain/access/settings";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { Filter } from "@dispand/domain/data/query";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FilterRows } from "../data/ViewBar.tsx";
import { FormField } from "../settings/parts.tsx";

/**
 * A command run on the branch's latest commit, on the runner the Job used (`PassesCheck` on the server): a branch named here, or
 * with `published` the one the Job publishes, on the commit it published.
 */
export type Passes = {
  command: string;
  repository: string;
  branch?: string;
  published?: true;
  minutes?: number;
  tries?: number;
  github?: { minutes?: number };
  /** The agent that may send a Job back when its tries run out, kept as it is through a save. */
  decider?: string;
};
/**
 * A trigger's check on what each Job leaves behind: a table it adds or changes a row in, what the row that started it
 * says, and a command that passes on a commit.
 */
export type DoneWhen = { wroteIn?: string; rowMeets?: Filter[]; passes?: Passes };

/** The most conditions on the row (`MAX_CONDITIONS` on the server). */
const MAX_CONDITIONS = 5;

/** The check as it is saved: only its parts set, and the row's part only where a row starts the Job; null when nothing is set. */
export function doneWhenOf(check: DoneWhen | null, rowTableId: string | null): DoneWhen | null {
  const wroteIn = check?.wroteIn || undefined;
  const rowMeets = rowTableId && check?.rowMeets?.length ? check.rowMeets : undefined;
  const p = check?.passes;
  const branch = p?.published ? { published: true as const } : p?.branch?.trim() ? { branch: p.branch.trim() } : null;
  const passes =
    p && p.command.trim() && p.repository.trim() && branch
      ? {
          ...{ command: p.command.trim(), repository: p.repository.trim(), ...branch },
          ...(p.minutes !== undefined ? { minutes: p.minutes } : {}),
          ...(p.tries !== undefined ? { tries: p.tries } : {}),
          ...(p.github ? { github: p.github.minutes !== undefined ? { minutes: p.github.minutes } : {} } : {}),
          ...(p.decider ? { decider: p.decider } : {}),
        }
      : undefined;
  return wroteIn || rowMeets || passes ? { ...(wroteIn ? { wroteIn } : {}), ...(rowMeets ? { rowMeets } : {}), ...(passes ? { passes } : {}) } : null;
}

/** A command part with some of its command, repository and branch set, but not all: never saved as none (`data-unsaved`). */
function passesIncomplete(p: Passes | undefined): boolean {
  const set = p ? [p.command, p.repository, p.published ? "published" : (p.branch ?? "")].map((x) => x.trim() !== "") : [];
  return set.some(Boolean) && !set.every(Boolean);
}

/**
 * "Done when": what the server checks when a Job of the trigger ends, never a model. `rowTableId` is the table whose row
 * starts the Job (a Table change of rows that aren't deleted), else null: only then can the row be checked.
 */
export function DoneWhenPanel({
  agentId,
  value,
  rowTableId,
  problem,
  onChange,
}: {
  /** The trigger's agent: never its own decider. */
  agentId: string;
  value: DoneWhen | null;
  rowTableId: string | null;
  /** Why the saved check can't be read now, as the server stored it: Jobs aren't checked meanwhile. */
  problem?: string | null;
  onChange: (value: DoneWhen) => void;
}) {
  const { t } = useTranslation("agents");
  const stored = useStored();
  const tables = useQuery(orpc.tables.list.queryOptions());
  const rowTable = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: rowTableId ?? "" } }), enabled: !!rowTableId });
  return (
    <fieldset aria-describedby="trigger-done-when-hint">
      <legend className="mb-1 text-[13px] font-medium text-muted">{t("doneWhen.legend")}</legend>
      <p id="trigger-done-when-hint" className="mb-2 text-[12px] text-faint">
        {t("doneWhen.hint")}
      </p>
      <div className="grid gap-3">
        <FormField label={t("doneWhen.wrote")} htmlFor="trigger-done-wrote">
          <select
            id="trigger-done-wrote"
            className={selectClass}
            value={value?.wroteIn ?? ""}
            onChange={(e) => onChange({ ...value, wroteIn: e.target.value || undefined })}
          >
            <option value="">{t("doneWhen.anyTable")}</option>
            {/* A table deleted since: shown as it is, so that "No table to check" can be picked to clear it. */}
            {value?.wroteIn && tables.data && !tables.data.some((tb) => tb.id === value.wroteIn) && (
              <option value={value.wroteIn}>{t("doneWhen.deletedTable")}</option>
            )}
            {(tables.data ?? []).map((tb) => (
              <option key={tb.id} value={tb.id}>
                {qualifiedName(tb.plugin?.name ?? null, tb.name)}
              </option>
            ))}
          </select>
        </FormField>
        {rowTableId && rowTable.data && (
          <fieldset>
            <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("doneWhen.row")}</legend>
            <div className="grid gap-2">
              <FilterRows
                fields={rowTable.data.fields}
                filters={value?.rowMeets ?? []}
                max={MAX_CONDITIONS}
                addLabel={t("doneWhen.addCondition")}
                onChange={(rowMeets) => onChange({ ...value, rowMeets: rowMeets.length > 0 ? rowMeets : undefined })}
              />
            </div>
          </fieldset>
        )}
        <PassesFields agentId={agentId} value={value?.passes} onChange={(passes) => onChange({ ...value, passes })} />
      </div>
      {problem && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("doneWhen.broken", { reason: stored(problem) })}
        </p>
      )}
    </fieldset>
  );
}

/** The command part's text fields, with an example of each: not words to translate. */
const PASSES_FIELDS = [
  ["command", "npm test"],
  ["repository", "https://github.com/owner/repository"],
] as const;
/** The branch's field, shown only for a branch named here. */
const BRANCH_FIELD = ["branch", "main"] as const;

/** The command part: kept as typed until a command, repository and branch are all set (`doneWhenOf`). */
function PassesFields({ agentId, value, onChange }: { agentId: string; value: Passes | undefined; onChange: (value: Passes | undefined) => void }) {
  const { t } = useTranslation("agents");
  const p = value ?? { command: "", repository: "", branch: "" };
  const set = (patch: Partial<Passes>) => onChange({ ...p, ...patch });
  const text = (key: (typeof PASSES_FIELDS)[number][0] | "branch", placeholder: string) => (
    <FormField key={key} label={t(`doneWhen.passes.${key}`)} htmlFor={`trigger-done-${key}`}>
      <Input
        id={`trigger-done-${key}`}
        maxLength={{ command: 2000, repository: 300, branch: 200 }[key]}
        value={p[key] ?? ""}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </FormField>
  );
  return (
    <fieldset aria-describedby="trigger-done-passes-hint" data-unsaved={passesIncomplete(value) ? "passes" : undefined}>
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("doneWhen.passes.legend")}</legend>
      <p id="trigger-done-passes-hint" className="mb-2 text-[12px] text-faint">
        {t("doneWhen.passes.hint")}
      </p>
      <div className="grid gap-2">
        {PASSES_FIELDS.map(([key, placeholder]) => text(key, placeholder))}
        <FormField
          label={t("doneWhen.passes.branchFrom")}
          htmlFor="trigger-done-branch-from"
          hint={p.published ? t("doneWhen.passes.publishedHint") : undefined}
        >
          <select
            id="trigger-done-branch-from"
            className={selectClass}
            value={p.published ? "published" : "named"}
            onChange={(e) => {
              const { published: _, ...rest } = p;
              onChange(e.target.value === "published" ? { ...rest, published: true } : rest);
            }}
          >
            <option value="named">{t("doneWhen.passes.named")}</option>
            <option value="published">{t("doneWhen.passes.published")}</option>
          </select>
        </FormField>
        {!p.published && text(...BRANCH_FIELD)}
        <FormField label={t("doneWhen.passes.minutes")} htmlFor="trigger-done-minutes">
          <Input
            id="trigger-done-minutes"
            type="number"
            min={1}
            max={120}
            placeholder="20"
            value={p.minutes ?? ""}
            onChange={(e) => set({ minutes: e.target.value === "" ? undefined : Number(e.target.value) })}
          />
        </FormField>
        <FormField label={t("doneWhen.passes.tries")} htmlFor="trigger-done-tries" hint={t("doneWhen.passes.triesHint")}>
          <Input
            id="trigger-done-tries"
            type="number"
            min={1}
            max={6}
            placeholder="3"
            value={p.tries ?? ""}
            onChange={(e) => set({ tries: e.target.value === "" ? undefined : Number(e.target.value) })}
          />
        </FormField>
        <DeciderField
          agentId={agentId}
          value={p.decider}
          onChange={(decider) => {
            const { decider: _decider, ...rest } = p;
            onChange(decider ? { ...rest, decider } : rest);
          }}
        />
        <label className="flex items-center gap-2 text-[14px]">
          <Switch
            checked={p.github !== undefined}
            aria-describedby="trigger-done-github-hint"
            onChange={(e) => {
              const { github: _github, ...rest } = p;
              onChange(e.target.checked ? { ...rest, github: {} } : rest);
            }}
            className="size-4 accent-[var(--color-accent)]"
          />
          {t("doneWhen.passes.github")}
        </label>
        <p id="trigger-done-github-hint" className="text-[12px] text-faint">
          {t("doneWhen.passes.githubHint")}
        </p>
        {p.github ? (
          <FormField label={t("doneWhen.passes.githubMinutes")} htmlFor="trigger-done-github-minutes">
            <Input
              id="trigger-done-github-minutes"
              type="number"
              min={1}
              max={240}
              placeholder="60"
              value={p.github.minutes ?? ""}
              onChange={(e) => set({ github: e.target.value === "" ? {} : { minutes: Number(e.target.value) } })}
            />
          </FormField>
        ) : null}
      </div>
    </fieldset>
  );
}

/**
 * "When tries run out": its person is asked, or first an agent the trigger's agent may consult, which can only send the Job
 * back with guidance. Never the trigger's own agent nor a private one; one set that isn't offered now shows as it is, to clear.
 */
function DeciderField({ agentId, value, onChange }: { agentId: string; value: string | undefined; onChange: (value: string | undefined) => void }) {
  const { t } = useTranslation("agents");
  const agents = useQuery(orpc.agents.list.queryOptions());
  const own = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const mayConsult = (id: string) =>
    own.data?.consultMode === "auto" || (own.data?.consultMode === "whitelist" && own.data.consults.some((c) => c.agentId === id && !c.inactive));
  const offered = (agents.data ?? []).filter((a) => a.id !== agentId && openToAll(a) && mayConsult(a.id));
  const picked = (agents.data ?? []).find((a) => a.id === value);
  const hint = value
    ? t("doneWhen.passes.deciderHint", { name: picked?.name ?? t("doneWhen.passes.deciderGone") })
    : own.data?.consultMode === "disabled" || (own.data && offered.length === 0)
      ? t("doneWhen.passes.deciderNone")
      : undefined;
  return (
    <FormField label={t("doneWhen.passes.decider")} htmlFor="trigger-done-decider" hint={hint}>
      <select id="trigger-done-decider" className={selectClass} value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">{t("doneWhen.passes.askPerson")}</option>
        {value && !offered.some((a) => a.id === value) && (
          <option value={value}>{t("doneWhen.passes.letAgent", { name: picked?.name ?? t("doneWhen.passes.deciderGone") })}</option>
        )}
        {offered.map((a) => (
          <option key={a.id} value={a.id}>
            {t("doneWhen.passes.letAgent", { name: a.name })}
          </option>
        ))}
      </select>
    </FormField>
  );
}
