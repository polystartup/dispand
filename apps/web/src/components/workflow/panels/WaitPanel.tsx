import type { OutputField } from "@dispand/runner-protocol";
import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import { waitOutputs, type TableSchema } from "@dispand/domain/workflows/data-steps";
import { DEFAULT_WAIT_DAYS, MAX_WAIT_DAYS, waitTime, type Source, type WaitStep, type WorkflowDef } from "@dispand/domain/workflows/model";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { FormField } from "../../settings/parts.tsx";
import { selectClass } from "../../data/NewFieldPopover.tsx";
import { SourcePicker } from "../SourcePicker.tsx";
import { FilterList } from "./FilterList.tsx";

const KINDS: WaitStep["waitFor"][] = ["event", "row", "time"];
/** Which change of a row a wait for one takes: any, or only one kind. */
const OPERATIONS = ["any", "created", "updated"] as const;
const UNITS = ["hours", "days"] as const;
type Unit = (typeof UNITS)[number];
const MAX = { hours: MAX_WAIT_DAYS * 24, days: MAX_WAIT_DAYS };
/** No time yet: the editor flags it. */
const NONE: Source = { type: "value", value: "" };

/**
 * A `datetime-local` value ("2027-01-04T09:00") as ISO 8601 with the reader's offset then, as the engine reads a time. Written
 * from the date it means: a time a daylight-saving change skips moves forward with it (02:30 becomes 03:30), never back.
 */
export function withOffset(local: string): string {
  const date = new Date(local);
  const minutes = -date.getTimezoneOffset();
  const abs = Math.abs(minutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  const wall = new Date(date.getTime() + minutes * 60_000).toISOString().slice(0, 19);
  return `${wall}${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** A stored time as a `datetime-local` value in the reader's time zone; empty when it isn't one. */
function localValue(value: string): string {
  const date = waitTime(value);
  return date ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "";
}

/** The step made to wait for `waitFor` on `tableId`: its filters and row start over, its deadline stays. */
function resetWait(step: WaitStep, waitFor: WaitStep["waitFor"], tableId: string): WaitStep {
  const { id, key, type, name, loopId } = step;
  const base = { id, key, type, name, ...(loopId === undefined ? {} : { loopId }) };
  const deadlineHours = step.waitFor === "time" ? DEFAULT_WAIT_DAYS * 24 : step.deadlineHours;
  if (waitFor === "time") return { ...base, waitFor, at: { type: "value", value: "" } };
  if (waitFor === "event") return { ...base, waitFor, tableId, operation: null, filters: [], deadlineHours };
  return { ...base, waitFor, tableId, rowId: { type: "value", value: "" }, filters: [], deadlineHours };
}

/** A wait step's body: what it waits for (a row change, a row meeting conditions, a time), its deadline and its paths. */
export function WaitPanel({
  def,
  step,
  tables,
  tableList,
  expected,
  onChange,
}: {
  def: WorkflowDef;
  step: WaitStep;
  /** The tables the workflow's data and wait steps use, with their fields. */
  tables: TableSchema[];
  /** Every table of the owner, to choose from. */
  tableList: { id: string; name: string }[];
  expected: Record<string, OutputField[]>;
  onChange: (def: WorkflowDef) => void;
}) {
  const { t } = useTranslation("workflows");
  const replace = (next: WaitStep) => onChange({ ...def, steps: def.steps.map((s) => (s.id === step.id ? next : s)) });

  return (
    <>
      <FormField label={t("waitPanel.waitFor")} htmlFor="wait-for">
        <select
          id="wait-for"
          value={step.waitFor}
          onChange={(e) => replace(resetWait(step, e.target.value as WaitStep["waitFor"], step.waitFor === "time" ? "" : step.tableId))}
          className={selectClass}
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {t(`waitPanel.kind.${kind}`)}
            </option>
          ))}
        </select>
      </FormField>

      {step.waitFor === "time" ? (
        <TimeFields def={def} step={step} expected={expected} replace={replace} />
      ) : (
        <TableFields def={def} step={step} tables={tables} tableList={tableList} expected={expected} replace={replace} />
      )}

      <div>
        <p className="mb-1.5 text-[13px] font-medium text-muted">{t("waitPanel.paths")}</p>
        <ul className="space-y-1 text-[13px] text-muted">
          {step.waitFor === "time" ? (
            <li>{t("waitPanel.thenTime")}</li>
          ) : (
            <>
              <li>{t("waitPanel.then")}</li>
              <li>{t("waitPanel.else")}</li>
            </>
          )}
        </ul>
      </div>

      <div>
        <p className="mb-1.5 text-[13px] font-medium text-muted">{t("dataPanel.gives")}</p>
        <ul aria-label={t("dataPanel.gives")} className="space-y-0.5 overflow-hidden rounded-xl bg-stripe p-1">
          {waitOutputs(step).map((name) => (
            <li key={name} className="px-3 py-2 font-mono text-[13px]">{`{{${step.key}.${name}}}`}</li>
          ))}
        </ul>
      </div>
    </>
  );
}

/** A row change or a row: the table, what change or which row, the filters, and the deadline. */
function TableFields({
  def,
  step,
  tables,
  tableList,
  expected,
  replace,
}: {
  def: WorkflowDef;
  step: Exclude<WaitStep, { waitFor: "time" }>;
  tables: TableSchema[];
  tableList: { id: string; name: string }[];
  expected: Record<string, OutputField[]>;
  replace: (step: WaitStep) => void;
}) {
  const { t } = useTranslation("workflows");
  const table = tables.find((tb) => tb.id === step.tableId);
  return (
    <>
      <FormField label={t("dataPanel.table")} htmlFor="wait-table">
        {tableList.length === 0 && step.tableId === "" ? (
          <p className="text-[13px] text-faint">
            <Trans
              t={t}
              i18nKey="dataPanel.noTable"
              components={[<Link key="data" to="/settings/data" className="text-accent underline-offset-2 hover:underline" />]}
            />
          </p>
        ) : (
          <select
            id="wait-table"
            value={step.tableId}
            onChange={(e) =>
              // Another table: its filters (and a row wait's row) start over, the kind of change stays.
              replace(step.waitFor === "event" ? { ...step, tableId: e.target.value, filters: [] } : resetWait(step, step.waitFor, e.target.value))
            }
            className={selectClass}
          >
            <option value="" disabled>
              {t("dataPanel.chooseTable")}
            </option>
            {step.tableId === HIDDEN_TABLE && (
              <option value={HIDDEN_TABLE} disabled>
                {t("dataPanel.hiddenTable")}
              </option>
            )}
            {tableList.map((tb) => (
              <option key={tb.id} value={tb.id}>
                {tb.name}
              </option>
            ))}
          </select>
        )}
      </FormField>

      {step.waitFor === "event" && (
        <FormField label={t("waitPanel.operation")} htmlFor="wait-operation">
          <select
            id="wait-operation"
            value={step.operation ?? "any"}
            onChange={(e) => replace({ ...step, operation: e.target.value === "any" ? null : (e.target.value as "created" | "updated") })}
            className={selectClass}
          >
            {OPERATIONS.map((op) => (
              <option key={op} value={op}>
                {t(`waitPanel.op.${op}`)}
              </option>
            ))}
          </select>
        </FormField>
      )}

      {table && step.waitFor === "row" && (
        <SourcePicker
          // Another table starts the row over: so does the picker.
          key={step.tableId}
          label={t("dataPanel.row")}
          def={def}
          stepId={step.id}
          expected={expected}
          source={step.rowId}
          allowValue
          defaultName="row_id"
          onChange={(rowId) => replace({ ...step, rowId })}
        />
      )}

      {table && (
        <FilterList
          label={t(step.waitFor === "row" ? "waitPanel.rowWhere" : "waitPanel.eventWhere")}
          empty={t(step.waitFor === "row" ? "waitPanel.needFilter" : "waitPanel.anyRow")}
          def={def}
          stepId={step.id}
          table={table}
          filters={step.filters}
          expected={expected}
          onFilters={(filters) => replace({ ...step, filters })}
          onSource={(i, value) => replace({ ...step, filters: step.filters.map((f, j) => (j === i ? { ...f, value } : f)) })}
        />
      )}

      <Deadline hours={step.deadlineHours} onChange={(deadlineHours) => replace({ ...step, deadlineHours })} />
    </>
  );
}

/** How long it waits at most, in hours or days: between 1 hour and 90 days, as the model allows. */
function Deadline({ hours, onChange }: { hours: number; onChange: (hours: number) => void }) {
  const { t } = useTranslation("workflows");
  const [unit, setUnit] = useState<Unit>(hours % 24 === 0 ? "days" : "hours");
  const amount = unit === "days" ? hours / 24 : hours;
  // As typed: while it doesn't fit, the last deadline that fits is kept, and shown again on leaving the field.
  const [text, setText] = useState(String(amount));
  const toHours = (n: number, u: Unit) => (u === "days" ? n * 24 : n);
  const fits = (n: number, u: Unit) => Number.isInteger(n) && n >= 1 && n <= MAX[u];
  const invalid = !fits(Number(text), unit);
  return (
    <FormField
      label={t("waitPanel.deadline")}
      htmlFor="wait-deadline"
      hint={invalid ? undefined : t("waitPanel.deadlineHint")}
      error={invalid ? t("waitPanel.deadlineHint") : undefined}
    >
      {/* Leaving the number and its unit shows the saved deadline again; the unit still turns the number as typed. */}
      <div className="flex gap-2" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setText(String(amount))}>
        <Input
          id="wait-deadline"
          type="number"
          min={1}
          max={MAX[unit]}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (fits(n, unit)) onChange(toHours(n, unit));
          }}
        />
        <select
          aria-label={t("waitPanel.unit")}
          value={unit}
          onChange={(e) => {
            const next = e.target.value as Unit;
            setUnit(next);
            // The number stays as typed: 7 days become 7 hours, and back; 120 typed past 90 days becomes 120 hours.
            const typed = Number(text);
            const n = fits(typed, next) ? typed : Math.min(Math.max(1, Math.round(amount)), MAX[next]);
            setText(String(n));
            onChange(toHours(n, next));
          }}
          className={selectClass}
        >
          {UNITS.map((u) => (
            <option key={u} value={u}>
              {t(`waitPanel.${u}`)}
            </option>
          ))}
        </select>
      </div>
    </FormField>
  );
}

/** A time: set here, in the reader's time zone, or given by an earlier step. */
function TimeFields({
  def,
  step,
  expected,
  replace,
}: {
  def: WorkflowDef;
  step: Extract<WaitStep, { waitFor: "time" }>;
  expected: Record<string, OutputField[]>;
  replace: (step: WaitStep) => void;
}) {
  const { t } = useTranslation("workflows");
  // Kept apart from the source: "From an earlier step" shows its picker before one is picked.
  const [from, setFrom] = useState<"here" | "step">(step.at.type === "value" ? "here" : "step");
  const setAt = (at: Source) => replace({ ...step, at });
  return (
    <>
      <FormField label={t("waitPanel.timeFrom")} htmlFor="wait-time-from">
        <select
          id="wait-time-from"
          value={from}
          onChange={(e) => {
            const next = e.target.value as "here" | "step";
            setFrom(next);
            // Either way the time starts over: a step not picked yet leaves none, which the editor flags, never the old one.
            setAt(NONE);
          }}
          className={selectClass}
        >
          <option value="here">{t("waitPanel.timeHere")}</option>
          <option value="step">{t("waitPanel.timeStep")}</option>
        </select>
      </FormField>
      {from === "here" && step.at.type === "value" ? (
        <FormField label={t("waitPanel.at")} htmlFor="wait-at" hint={t("waitPanel.atHint", { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}>
          <Input
            id="wait-at"
            type="datetime-local"
            value={localValue(step.at.value)}
            onChange={(e) => setAt({ type: "value", value: e.target.value ? withOffset(e.target.value) : "" })}
          />
        </FormField>
      ) : (
        <div className="space-y-1.5">
          <SourcePicker
            label={t("waitPanel.stepTime")}
            def={def}
            stepId={step.id}
            expected={expected}
            source={step.at.type === "output" ? step.at : null}
            defaultName="at"
            onChange={setAt}
          />
          <p className="text-[13px] text-faint">{t("waitPanel.stepTimeHint", { example: "2027-01-04T09:00:00+01:00" })}</p>
        </div>
      )}
    </>
  );
}
