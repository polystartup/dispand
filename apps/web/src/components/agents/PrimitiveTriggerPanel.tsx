import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { isNotFound } from "../../lib/refusal.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FormField } from "../settings/parts.tsx";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { storedText } from "@dispand/domain/messages/index.ts";
import { useStored } from "@/lib/message";
import { waitsForBudget } from "../settings/AgentSpending.tsx";
import type { Filter } from "@dispand/domain/data/query";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { FilterRows } from "../data/ViewBar.tsx";

/** A table change dropped from what a budget or a hold kept, rather than declined at a checkpoint: both are `stopped`. */
const dropped = (message: string | undefined) => {
  const said = message ? storedText(message) : null;
  return !!said && "key" in said && (said.key === "spending.stoppedAtBudget" || said.key === "triggers.droppedOnHold");
};

/** What a table change did, in words, budgets and a hold (`held`) included: the trigger's sheet and its table's Triggers tab say it alike. */
export function useChangeWords(held = false) {
  const { t, i18n } = useTranslation("agents");
  const stored = useStored();
  return (change: { status: string; message?: string | undefined }): string =>
    change.status === "deferred" && held
      ? t("poll.item.onHold")
      : change.status === "deferred" && waitsForBudget(change.message)
        ? (stored(change.message) ?? "")
        : change.status === "stopped" && dropped(change.message)
          ? t("poll.item.withMessage", { status: t("poll.item.stopped"), message: stored(change.message) })
          : i18n.exists(`agents:change.status.${change.status}`)
            ? t(`change.status.${change.status}` as never)
            : t("change.refused", { message: stored(change.message) ?? "" });
}

export type Operation = "created" | "updated" | "deleted" | "finished" | "failed";
export type ChangeConfig = { tableId: string; operations: Operation[]; fields?: string[]; conditions?: Filter[]; take?: { priorityFieldId?: string } };
export type EventFire = { eventId: string; at: Date; status: string; runId?: string; message?: string };

/** The most conditions a trigger holds (`MAX_CONDITIONS` on the server, which refuses more). */
const MAX_CONDITIONS = 5;

const OPERATIONS: Operation[] = ["created", "updated", "deleted"];

/** The built-in kind of Jobs: another agent's Job created, finished or failed (its labels are `agents:jobTrigger` keys). */
const JOB = "job";
const JOB_OPERATIONS: Operation[] = ["created", "finished", "failed"];

/**
 * A table-change trigger's settings: which primitive table (or other agents' Jobs), which
 * changes (and, for a changed row, which fields), how many Jobs an hour at most, and what its latest events did.
 */
export function PrimitiveTriggerPanel({
  config,
  rateCap,
  events,
  conditionProblem,
  held = false,
  onChange,
  onRateCap,
}: {
  config: ChangeConfig;
  rateCap: number;
  events: EventFire[];
  /** Why the saved conditions no longer fit the table, as the server stored it; it starts nothing meanwhile. */
  conditionProblem?: string | null;
  /** On hold: what waits says so. */
  held?: boolean;
  onChange: (config: ChangeConfig) => void;
  onRateCap: (cap: number) => void;
}) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const changeWords = useChangeWords(held);
  const when = (date: Date) => format.dateTime(date, { dateStyle: "short", timeStyle: "short" });
  const tables = useQuery(orpc.tables.list.queryOptions());
  // Jobs are no table: no fields to read.
  const builtIn = config.tableId === JOB;
  const table = useQuery({
    ...orpc.tables.get.queryOptions({ input: { id: config.tableId } }),
    enabled: !!config.tableId && !builtIn && config.tableId !== HIDDEN_TABLE,
  });
  const operationsOf = (tableId: string) => (tableId === JOB ? JOB_OPERATIONS : OPERATIONS);
  const operationLabel = (op: Operation) => (config.tableId === JOB ? t(`jobTrigger.operations.${op as "created"}`) : t(`change.op.${op as "created"}`));
  const primitives = (tables.data ?? []).filter((tb) => tb.primitive || tb.id === config.tableId);
  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list, item] : list.filter((x) => x !== item));

  const picked = primitives.find((tb) => tb.id === config.tableId);
  return (
    <>
      {/* What the settings below add up to, readable before any of them is opened. */}
      {!builtIn && config.operations.length > 0 && table.data && picked && (
        <StartsWhen config={config} table={qualifiedName(picked.plugin?.name ?? null, picked.name)} fields={table.data.fields} />
      )}
      <FormField
        label={t("change.table")}
        htmlFor="trigger-table"
        hint={builtIn ? t("jobTrigger.scope") : primitives.length === 0 && tables.isSuccess ? t("change.tableNone") : undefined}
      >
        <select
          id="trigger-table"
          className={selectClass}
          value={config.tableId}
          onChange={(e) => onChange({ tableId: e.target.value, operations: config.operations.filter((op) => operationsOf(e.target.value).includes(op)) })}
        >
          <option value="">{t("change.pickTable")}</option>
          <option value={JOB}>{t("jobTrigger.option")}</option>
          {config.tableId === HIDDEN_TABLE && (
            <option value={HIDDEN_TABLE} disabled>
              {t("change.hiddenTable")}
            </option>
          )}
          {primitives.map((tb) => (
            <option key={tb.id} value={tb.id}>
              {qualifiedName(tb.plugin?.name ?? null, tb.name)}
            </option>
          ))}
        </select>
      </FormField>
      {!builtIn && config.tableId && <TakeChoice config={config} fields={isNotFound(table.error) ? [] : (table.data?.fields ?? [])} onChange={onChange} />}
      {!config.take && (
        <fieldset>
          <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("change.startsWhen")}</legend>
          <div className="grid gap-1.5">
            {operationsOf(config.tableId).map((op) => (
              <label key={op} className="flex items-center gap-2 text-[14px]">
                <input
                  type="checkbox"
                  checked={config.operations.includes(op)}
                  onChange={(e) => {
                    const operations = toggle(config.operations, op, e.target.checked);
                    // The field filter is for changed rows: it goes with them.
                    const { fields: _fields, ...rest } = config;
                    onChange(operations.includes("updated") ? { ...config, operations } : { ...rest, operations });
                  }}
                  className="size-4 accent-[var(--color-accent)]"
                />
                {operationLabel(op)}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {!builtIn && !config.take && config.operations.includes("updated") && table.data && !isNotFound(table.error) && (
        <fieldset>
          <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("change.changeTo")}</legend>
          <div className="grid gap-1.5">
            <label className="flex items-center gap-2 text-[14px]">
              <input
                type="checkbox"
                checked={!config.fields}
                onChange={(e) => {
                  const { fields: _fields, ...rest } = config;
                  onChange(e.target.checked ? rest : { ...rest, fields: [] });
                }}
                className="size-4 accent-[var(--color-accent)]"
              />
              {t("change.anyField")}
            </label>
            {config.fields &&
              table.data.fields.map((f) => (
                <label key={f.id} className="flex items-center gap-2 pl-6 text-[14px]">
                  <input
                    type="checkbox"
                    checked={config.fields!.includes(f.id)}
                    onChange={(e) => onChange({ ...config, fields: toggle(config.fields!, f.id, e.target.checked) })}
                    className="size-4 accent-[var(--color-accent)]"
                  />
                  {f.name}
                </label>
              ))}
          </div>
        </fieldset>
      )}
      {!builtIn && table.data && <Conditions config={config} fields={table.data.fields} problem={conditionProblem} onChange={onChange} />}
      <FormField label={t("change.cap")} htmlFor="trigger-rate-cap" hint={t("change.capHint")}>
        <Input id="trigger-rate-cap" type="number" min={1} max={1000} value={rateCap} onChange={(e) => onRateCap(Number(e.target.value))} />
      </FormField>
      {events.length > 0 && (
        <div>
          <p className="mb-1.5 text-[13px] font-medium text-muted">{t("change.recent")}</p>
          <ul aria-label={t("change.recent")} className="space-y-1.5 text-[14px]">
            {events.map((f) => (
              <li key={f.eventId} className="flex flex-wrap justify-between gap-x-3">
                <span className="text-muted">{when(f.at)}</span>
                <span className={f.status === "refused" || f.status === "out-of-scope" || f.status === "stopped" ? "text-danger" : undefined}>
                  {f.status === "started" && f.runId ? <a href={`/settings/workflows/runs/${f.runId}`}>{t("change.status.started")}</a> : changeWords(f)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/** When a Table change trigger starts, in one sentence: its changes, the fields a change must touch, and its conditions. */
export function StartsWhen({ config, table, fields }: { config: ChangeConfig; table: string; fields: FieldSchema[] }) {
  const { t, i18n } = useTranslation("agents");
  const { t: td } = useTranslation("data");
  const list = (items: string[], type: "conjunction" | "disjunction") => new Intl.ListFormat(i18n.language, { type }).format(items);
  const nameOf = (id: string) => fields.find((f) => f.id === id)?.name ?? td("view.deletedField");
  const what = list(
    config.operations.map((op) => t(`change.sentence.${op as "created"}`)),
    "disjunction",
  );
  const touched =
    config.fields?.length && config.operations.includes("updated")
      ? t("change.sentence.fields", { fields: list(config.fields.map(nameOf), "disjunction") })
      : "";
  const only = config.conditions?.length
    ? t("change.sentence.conditions", {
        conditions: list(
          config.conditions.map((c) => [nameOf(c.fieldId), td(`view.op.${c.op}`), c.value ?? ""].join(" ").trim()),
          "conjunction",
        ),
      })
    : "";
  if (config.take) {
    const priority = config.take.priorityFieldId
      ? t("change.take.sentenceBy", { field: nameOf(config.take.priorityFieldId) })
      : t("change.take.sentenceOldest");
    return <p className="rounded-lg bg-hover px-3 py-2 text-[14px]">{t("change.take.sentence", { table, only, priority })}</p>;
  }
  return <p className="rounded-lg bg-hover px-3 py-2 text-[14px]">{t("change.sentence.starts", { table, what, touched, only })}</p>;
}

/** A Table change trigger's conditions on the row's values: a view's filters, all of which must hold. */
function Conditions({
  config,
  fields,
  problem,
  onChange,
}: {
  config: ChangeConfig;
  fields: FieldSchema[];
  problem?: string | null;
  onChange: (config: ChangeConfig) => void;
}) {
  const { t } = useTranslation("agents");
  const stored = useStored();
  return (
    <fieldset>
      <legend className="mb-1 text-[13px] font-medium text-muted">{t("change.onlyWhen")}</legend>
      <p className="mb-2 text-[12px] text-faint">{t("change.onlyWhenHint")}</p>
      <div className="grid gap-2">
        {!config.conditions && <p className="text-[13px] text-muted">{t("change.noCondition")}</p>}
        <FilterRows
          fields={fields}
          filters={config.conditions ?? []}
          max={MAX_CONDITIONS}
          addLabel={t("change.addCondition")}
          onChange={(conditions) => {
            const { conditions: _conditions, ...rest } = config;
            onChange(conditions.length > 0 ? { ...rest, conditions } : rest);
          }}
        />
      </div>
      {problem && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("change.conditionBroken", { reason: stored(problem) })}
        </p>
      )}
    </fieldset>
  );
}

/** The Take next fields a list's priority may be read from: numbers, highest first, or a single choice, the first listed first. */
const ranks = (fields: FieldSchema[]) => fields.filter((f) => f.type === "number" || f.type === "single-select");

/**
 * How rows start Jobs: one Job per change (as every trigger did), or Take next, the table as a work list whose best row
 * is taken whenever the agent has room, by the priority column picked here.
 */
function TakeChoice({ config, fields, onChange }: { config: ChangeConfig; fields: FieldSchema[]; onChange: (config: ChangeConfig) => void }) {
  const { t } = useTranslation("agents");
  const modes = ["each", "take"] as const;
  const mode = config.take ? "take" : "each";
  const set = (m: (typeof modes)[number]) => {
    const { take: _take, fields: _fields, ...rest } = config;
    // Take next lists created and changed rows, whichever field changed; switched back, any field's change starts a Job.
    onChange(m === "take" ? { ...rest, operations: ["created", "updated"], take: {} } : rest);
  };
  return (
    <>
      <fieldset>
        <legend id="trigger-take-mode" className="mb-1.5 text-[13px] font-medium text-muted">
          {t("change.take.mode")}
        </legend>
        <div role="radiogroup" aria-labelledby="trigger-take-mode" className="grid grid-cols-2 gap-1 rounded-xl bg-active p-1">
          {modes.map((m) => (
            <label
              key={m}
              className={`flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-2 py-1.5 text-[13px] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-3 has-[:focus-visible]:outline-accent ${mode === m ? "bg-surface font-medium shadow-card" : "text-muted"}`}
            >
              <input type="radio" name="trigger-take-mode" value={m} checked={mode === m} onChange={() => set(m)} className="sr-only" />
              <span>{t(`change.take.${m}.label`)}</span>
              <span className="text-[12px] font-normal text-faint">{t(`change.take.${m}.text`)}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {config.take && (
        <FormField label={t("change.take.priority")} htmlFor="trigger-priority" hint={t("change.take.priorityHint")}>
          <select
            id="trigger-priority"
            className={selectClass}
            value={config.take.priorityFieldId ?? ""}
            onChange={(e) => onChange({ ...config, take: e.target.value ? { priorityFieldId: e.target.value } : {} })}
          >
            <option value="">{t("change.take.noPriority")}</option>
            {/* A column deleted, retyped or not readable stays chosen, so it shows, and can be cleared. */}
            {config.take.priorityFieldId && !ranks(fields).some((f) => f.id === config.take?.priorityFieldId) && (
              <option value={config.take.priorityFieldId}>{t("change.take.goneField")}</option>
            )}
            {ranks(fields).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </FormField>
      )}
      {config.take && <ListCount tableId={config.tableId} conditions={config.conditions} />}
    </>
  );
}

/** How many rows match now and so will be on the list once the trigger is saved: said before saving. */
function ListCount({ tableId, conditions }: { tableId: string; conditions: ChangeConfig["conditions"] }) {
  const { t } = useTranslation("agents");
  const count = useQuery(orpc.triggers.listCount.queryOptions({ input: { tableId, ...(conditions ? { conditions } : {}) } }));
  if (count.data === undefined || count.error) return null;
  return (
    <p role="status" className="text-[13px] text-muted">
      {t("change.take.joining", { count: count.data.rows })}
    </p>
  );
}
