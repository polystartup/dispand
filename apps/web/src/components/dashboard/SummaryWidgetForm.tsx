import type { FieldSchema } from "@dispand/domain/data/fields";
import { type Filter, GROUPABLE, type GroupBy, type Measure, queryProblem, takesValue } from "@dispand/domain/data/query";
import type { ChartConfig, NumberConfig } from "@dispand/domain/pages/config";
import { useQuery } from "@tanstack/react-query";
import { type SubmitEvent, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { SaveButton } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";
import { useText } from "../../lib/message.ts";
import { FilterList } from "../data/ViewBar.tsx";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { MEASURES } from "../data/use-totals.ts";
import { measureText } from "../widgets/data-widget.tsx";

const MAX_TITLE = 100;

/** The option of Group by that is no field: every field's id has a prefix. */
const CREATED = "created-at";
const STEPS = ["day", "week", "month"] as const;
type Step = (typeof STEPS)[number];

/** What a chart's form holds of its grouping: `groupId` is a field's id or `CREATED`, "" for none yet. */
type Grouping = { groupId: string; step: Step; showAs: ChartConfig["showAs"] };

const isDated = (groupId: string, fields: FieldSchema[]) => groupId === CREATED || fields.some((f) => f.id === groupId && f.type === "date");

type Values<Config> = { tableId: string; config: Config };
type For<Config> = {
  /** Set when editing a widget: its table can't change. */
  initial?: Values<Config>;
  /** `title`: what the widget shows, in words ("Sum of Amount", "Amount by Status"), for a new one. */
  onSubmit: (values: Values<Config> & { title: string }) => void;
};
type Props = { submitLabel: string; pending: boolean; error?: string } & (({ chart?: false } & For<NumberConfig>) | ({ chart: true } & For<ChartConfig>));

/** What a widget works out: its table, the rows its filters keep, the measure over them and, for a `chart`, its grouping and how it is drawn. */
export function SummaryWidgetForm(props: Props) {
  const { initial, submitLabel, pending, error } = props;
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const text = useText();
  const tables = useQuery(orpc.tables.list.queryOptions());
  const [tableId, setTableId] = useState(initial?.tableId ?? "");
  const [filters, setFilters] = useState<Filter[]>(initial?.config.filters ?? []);
  // Why the filters can't be saved, until they change.
  const [problem, setProblem] = useState<string>();
  const changeFilters = (next: Filter[]) => {
    setFilters(next);
    setProblem(undefined);
  };
  const [op, setOp] = useState<Measure["op"]>(initial?.config.measure.op ?? "count");
  // Kept while the measure is the number of rows.
  const [fieldId, setFieldId] = useState(initial && initial.config.measure.op !== "count" ? initial.config.measure.fieldId : "");
  const drawn = props.chart ? props.initial?.config : undefined;
  const [grouping, setGrouping] = useState<Grouping>(() => ({
    groupId: drawn ? ("createdAt" in drawn.groupBy ? CREATED : drawn.groupBy.fieldId) : "",
    step: drawn?.groupBy.step ?? "day",
    showAs: drawn?.showAs ?? "bars",
  }));
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: tableId } }), enabled: tableId !== "" });
  const fields = table.data?.fields ?? [];
  const numbers = fields.filter((f) => f.type === "number");
  const measured = numbers.find((f) => f.id === fieldId);

  let measure: Measure | undefined;
  if (op === "count") measure = { op };
  else if (measured) measure = { op, fieldId: measured.id };

  const { groupId, step, showAs } = grouping;
  const grouped = fields.find((f) => f.id === groupId && GROUPABLE.includes(f.type));
  let groupBy: GroupBy | undefined;
  if (groupId === CREATED) groupBy = { createdAt: true, step };
  else if (grouped) groupBy = { fieldId: grouped.id, step };

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!measure) return;
    // Only a filter still without its value is left out: dropping another would count rows it was meant to exclude.
    const kept = filters.filter((f) => !takesValue(f.op) || f.value?.trim());
    const reason = queryProblem({ filters: kept, sort: [] }, fields);
    if (reason) return setProblem(text(reason));
    const config = { filters: kept, measure };
    if (!props.chart) return props.onSubmit({ tableId, title: measureText(t, op, measured?.name).slice(0, MAX_TITLE), config });
    if (!groupBy) return;
    const title = t("chart.by", {
      measure: measured && op !== "count" ? measured.name : t("widget.measure.count"),
      group: grouped?.name ?? t("form.creationTime"),
    });
    props.onSubmit({ tableId, title: title.slice(0, MAX_TITLE), config: { ...config, groupBy, showAs: isDated(groupId, fields) ? showAs : "bars" } });
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      <label className="grid gap-1 text-[14px]">
        {t("form.table")}
        <select
          value={tableId}
          disabled={initial !== undefined}
          onChange={(e) => {
            setTableId(e.target.value);
            changeFilters([]);
            setOp("count");
            setFieldId("");
            setGrouping({ groupId: "", step: "day", showAs: "bars" });
          }}
          className={selectClass}
        >
          <option value="" disabled>
            {t("form.chooseTable")}
          </option>
          {tables.data?.map((tb) => (
            <option key={tb.id} value={tb.id}>
              {tb.name}
            </option>
          ))}
        </select>
      </label>
      {tableId && !table.data && <p className="text-[13px] text-muted">{table.error ? t("form.tableFailed") : t("common:loading")}</p>}
      {table.data && (
        <>
          <div className="grid gap-1 text-[14px]">
            <span aria-hidden>{t("data:view.filters")}</span>
            <FilterList fields={fields} filters={filters} onChange={changeFilters} />
          </div>
          <div className="grid gap-1">
            <label className="grid gap-1 text-[14px]">
              {t("form.measure")}
              <select value={op} onChange={(e) => setOp(e.target.value as Measure["op"])} className={selectClass}>
                <option value="count">{t("form.count")}</option>
                {MEASURES.map((m) => (
                  <option key={m} value={m} disabled={numbers.length === 0}>
                    {t(`data:total.${m}`)}
                  </option>
                ))}
              </select>
            </label>
            {numbers.length === 0 && <p className="text-[13px] text-muted">{t("form.noNumberField")}</p>}
          </div>
          {op !== "count" && numbers.length > 0 && (
            <label className="grid gap-1 text-[14px]">
              {t("form.measureField")}
              <select value={measured?.id ?? ""} onChange={(e) => setFieldId(e.target.value)} className={selectClass}>
                <option value="" disabled>
                  {t("data:view.choose")}
                </option>
                {numbers.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {props.chart && <GroupingFields fields={fields} value={grouping} onChange={setGrouping} />}
        </>
      )}
      {(problem ?? error) && (
        <p role="alert" className="text-[13px] text-danger">
          {problem ?? error}
        </p>
      )}
      <SaveButton pending={pending} disabled={!table.data || !measure || (props.chart && !groupBy)}>
        {submitLabel}
      </SaveButton>
    </form>
  );
}

/** A chart's own settings: what groups the rows, by which step for a date, and bars or a line. */
function GroupingFields({ fields, value, onChange }: { fields: FieldSchema[]; value: Grouping; onChange: (value: Grouping) => void }) {
  const { t } = useTranslation(["dashboard", "data"]);
  const { groupId, step, showAs } = value;
  const groupable = fields.filter((f) => GROUPABLE.includes(f.type));
  const dated = isDated(groupId, fields);
  return (
    <>
      <div className="grid gap-1">
        <label className="grid gap-1 text-[14px]">
          {t("form.groupBy")}
          <select
            value={groupId === CREATED || groupable.some((f) => f.id === groupId) ? groupId : ""}
            onChange={(e) => onChange({ groupId: e.target.value, step, showAs: isDated(e.target.value, fields) ? showAs : "bars" })}
            className={selectClass}
          >
            <option value="" disabled>
              {t("data:view.choose")}
            </option>
            {groupable.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
            <option value={CREATED}>{t("form.creationTime")}</option>
          </select>
        </label>
        <p className="text-[13px] text-muted">{t("form.groupHint")}</p>
      </div>
      {dated && (
        <Radios
          legend={t("form.step")}
          options={STEPS.map((s) => ({ value: s, label: t(`form.${s}`) }))}
          value={step}
          onChange={(next) => onChange({ ...value, step: next })}
        />
      )}
      <div className="grid gap-1">
        <Radios
          legend={t("form.showAs")}
          options={[
            { value: "bars", label: t("form.bars") },
            { value: "line", label: t("form.line"), disabled: !dated },
          ]}
          value={dated ? showAs : "bars"}
          onChange={(next) => onChange({ ...value, showAs: next })}
        />
        {!dated && <p className="text-[13px] text-muted">{t("form.lineNeedsDate")}</p>}
      </div>
    </>
  );
}

type Option<T> = { value: T; label: string; disabled?: boolean };

function Radios<T extends string>({ legend, options, value, onChange }: { legend: string; options: Option<T>[]; value: T; onChange: (value: T) => void }) {
  const name = useId();
  return (
    <fieldset>
      <legend className="mb-1 text-[14px]">{legend}</legend>
      <div className="flex flex-wrap gap-x-5">
        {options.map((o) => (
          <label key={o.value} className="flex min-h-9 items-center gap-2 text-[14px] has-disabled:opacity-50">
            <input
              type="radio"
              name={name}
              checked={o.value === value}
              disabled={o.disabled}
              onChange={() => onChange(o.value)}
              className="size-4 accent-[var(--color-accent)]"
            />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
