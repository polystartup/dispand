import { type LimitArgument, type LimitRule, type LimitsNow, MAX_LIMIT_RULES, MAX_LIMIT_VALUES } from "@dispand/domain/agents/limits";
import { useMutation } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { orpc } from "../../lib/api.ts";
import { useLimitWords } from "../../lib/limits.ts";

export type ActionLimits = LimitsNow & { schema: string; arguments: LimitArgument[] };
type Operator = LimitRule["operator"];
/** A rule as it is typed; `id` keeps its row while others go. */
type Draft = { id: number; argument: string; operator: Operator; value: string };
type List = "runWhen" | "neverWhen";

const LISTS: List[] = ["runWhen", "neverWhen"];
const OPERATORS: Record<LimitArgument["type"], Operator[]> = { number: ["atMost", "atLeast"], text: ["oneOf", "notOneOf", "endsWith"] };

let drafts = 0;
const draftOf = ({ argument, operator, value }: LimitRule): Draft => ({
  id: ++drafts,
  argument,
  operator,
  value: Array.isArray(value) ? value.join(", ") : String(value),
});

/** The rule a row says, or which error it shows. */
function ruleOf({ argument, operator, value }: Draft): LimitRule | "number" | "text" | "tooMany" {
  const typed = value.trim();
  if (operator === "atMost" || operator === "atLeast") return typed && Number.isFinite(Number(typed)) ? { argument, operator, value: Number(typed) } : "number";
  if (operator === "endsWith") return typed ? { argument, operator, value: typed } : "text";
  const values = [...new Set(typed.split(",").flatMap((v) => v.trim() || []))];
  if (values.length > MAX_LIMIT_VALUES) return "tooMany";
  return values.length ? { argument, operator, value: values } : "text";
}

/** One rule as it is typed: its argument, how it is compared, and its value, with what is wrong with it once a save was tried (`checked`). */
function LimitRow({
  draft,
  known,
  list,
  n,
  disabled,
  checked,
  onChange,
  onRemove,
  onEnter,
}: {
  draft: Draft;
  known: LimitArgument[];
  /** Its list's title, with its place there `n`: what its controls are named after. */ list: string;
  n: number;
  disabled: boolean;
  checked: boolean;
  onChange: (draft: Draft) => void;
  onRemove: () => void;
  onEnter: () => void;
}) {
  const { t } = useTranslation("agents");
  const errorId = useId();
  const update = (changes: Partial<Draft>) => onChange({ ...draft, ...changes });
  const type = known.find((a) => a.name === draft.argument)?.type ?? "text";
  const invalid = ruleOf(draft);
  const error = checked && typeof invalid === "string" ? invalid : null;
  const named = { list, n };
  return (
    <li className="flex flex-wrap items-center gap-2">
      <Select
        disabled={disabled}
        value={draft.argument}
        onValueChange={(argument) => {
          const next = known.find((a) => a.name === argument)!.type;
          update(next === type ? { argument } : { argument, operator: OPERATORS[next][0]!, value: "" });
        }}
      >
        <SelectTrigger aria-label={t("limits.argument", named)} className="max-w-full">
          <SelectValue>{draft.argument}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {known.map((a) => (
            <SelectItem key={a.name} value={a.name}>
              {a.name}
              {a.description && <span className="block max-w-72 truncate text-[12px] text-faint">{a.description}</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select disabled={disabled} value={draft.operator} onValueChange={(operator) => update({ operator: operator as Operator })}>
        <SelectTrigger aria-label={t("limits.operator", named)}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {OPERATORS[type].map((o) => (
            <SelectItem key={o} value={o}>
              {t(`limits.operators.${o}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Input
        type={type === "number" ? "number" : "text"}
        step="any"
        disabled={disabled}
        aria-label={t("limits.value", named)}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        placeholder={draft.operator === "oneOf" || draft.operator === "notOneOf" ? t("limits.valuesPlaceholder") : undefined}
        value={draft.value}
        onChange={(e) => update({ value: e.target.value })}
        onKeyDown={(e) => {
          // Inside the agent's form, which Enter would save instead.
          if (e.key !== "Enter") return;
          e.preventDefault();
          onEnter();
        }}
        className="w-auto min-w-32 flex-1"
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={t("limits.remove", named)}
        className="grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover disabled:opacity-50"
        onClick={onRemove}
      >
        <X className="size-3.5" aria-hidden />
      </button>
      {error && (
        <p id={errorId} role="alert" className="basis-full text-[12px] text-danger">
          {t(`limits.error.${error}`, { max: MAX_LIMIT_VALUES })}
        </p>
      )}
    </li>
  );
}

/** What a person lets run without asking, or never run, by a call's arguments: one action of a tool reached by URL, saved apart from the agent's form. */
export function ToolLimits({
  agentId,
  toolId,
  action,
  permission,
  limits,
  alwaysAsks = false,
}: {
  agentId: string;
  toolId: string;
  action: string;
  permission: "run" | "ask";
  limits: ActionLimits;
  /** It asks before every call: only "never when" applies, so "run when" isn't offered. */
  alwaysAsks?: boolean;
}) {
  const { t } = useTranslation("agents");
  const words = useLimitWords();
  const id = useId();
  const save = useMutation(orpc.agents.setToolLimits.mutationOptions());
  // Ended, they start empty: what they said is shown, and set again by hand.
  const [rows, setRows] = useState<Record<List, Draft[]>>(() => ({
    runWhen: limits.ended ? [] : limits.runWhen.map(draftOf),
    neverWhen: limits.ended ? [] : limits.neverWhen.map(draftOf),
  }));
  const [checked, setChecked] = useState(false);
  // What the rows were read from: a save names it, so the server refuses one made over a tool or input that moved since.
  const [seen] = useState(limits.schema);
  // An action that always asks counts no "run when": it doesn't apply, and a save drops it.
  const count = (alwaysAsks ? 0 : limits.runWhen.length) + limits.neverWhen.length;
  const known = limits.arguments;
  if (!known.length && !count) return null;

  const change = (list: List, next: Draft[]) => setRows((all) => ({ ...all, [list]: next }));
  const submit = () => {
    if (save.isPending) return;
    setChecked(true);
    const rules = (list: List) => rows[list].map(ruleOf).filter((r) => typeof r !== "string");
    const [runWhen, neverWhen] = [alwaysAsks ? [] : rules("runWhen"), rules("neverWhen")];
    if ((!alwaysAsks && runWhen.length < rows.runWhen.length) || neverWhen.length < rows.neverWhen.length) return;
    save.mutate({ agentId, toolId, action, schema: seen, runWhen, neverWhen });
  };

  return (
    <details className="mt-1 pl-6 text-[12px]">
      <summary className="cursor-pointer text-muted" aria-label={t("limits.of", { action, limits: count ? t("limits.count", { count }) : t("limits.title") })}>
        {count ? t("limits.count", { count }) : t("limits.title")}
      </summary>
      <div className="mt-2 flex flex-col gap-3">
        {limits.ended && (
          <div className="rounded-lg bg-hover px-3 py-2">
            <p>{t(`limits.ended.${limits.ended}`)}</p>
            <ul className="mt-1 list-disc pl-5 text-muted [overflow-wrap:anywhere]">
              {LISTS.flatMap((list) => limits[list].map((rule, i) => <li key={`${list}${i}`}>{t(`limits.was.${list}`, { rule: words.rule(rule) })}</li>))}
            </ul>
          </div>
        )}
        {alwaysAsks && <p className="text-muted">{t("limits.alwaysAsks")}</p>}
        {LISTS.filter((list) => !alwaysAsks || list !== "runWhen").map((list) => {
          const moot = list === "runWhen" && permission === "run";
          return (
            <div key={list} role="group" aria-labelledby={`${id}-${list}`} className={moot ? "text-faint" : undefined}>
              <p id={`${id}-${list}`} className="font-medium">
                {t(`limits.${list}`)}
              </p>
              {moot && <p>{t("limits.whenAsk")}</p>}
              {rows[list].length > 0 && (
                <ul className="mt-1 flex flex-col gap-2">
                  {rows[list].map((draft, i) => (
                    <LimitRow
                      key={draft.id}
                      draft={draft}
                      known={known}
                      list={t(`limits.${list}`)}
                      n={i + 1}
                      disabled={moot}
                      checked={checked}
                      onChange={(next) =>
                        change(
                          list,
                          rows[list].map((d) => (d === draft ? next : d)),
                        )
                      }
                      onRemove={() =>
                        change(
                          list,
                          rows[list].filter((d) => d !== draft),
                        )
                      }
                      onEnter={submit}
                    />
                  ))}
                </ul>
              )}
              {rows[list].length < MAX_LIMIT_RULES && known.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={moot}
                  aria-label={t("limits.addTo", { list: t(`limits.${list}`) })}
                  className="mt-1"
                  onClick={() => {
                    setChecked(false);
                    change(list, [...rows[list], { id: ++drafts, argument: known[0]!.name, operator: OPERATORS[known[0]!.type][0]!, value: "" }]);
                  }}
                >
                  <Plus aria-hidden />
                  {t("limits.add")}
                </Button>
              )}
            </div>
          );
        })}
        <p className="text-faint">{t("limits.help")}</p>
        <SaveButton type="button" size="sm" className="self-start" mutation={save} onClick={submit}>
          {t("limits.save")}
        </SaveButton>
      </div>
    </details>
  );
}
