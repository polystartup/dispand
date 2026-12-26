import { type Filter, type Measure, queryProblem, takesValue } from "@dispand/domain/data/query";
import type { NumberConfig } from "@dispand/domain/pages/config";
import { useQuery } from "@tanstack/react-query";
import { type SubmitEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { SaveButton } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";
import { useText } from "../../lib/message.ts";
import { FilterList } from "../data/ViewBar.tsx";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { MEASURES } from "../data/use-totals.ts";
import { measureText } from "../widgets/data-widget.tsx";

const MAX_TITLE = 100;

type Values = { tableId: string; config: NumberConfig };
type Props = {
  /** Set when editing a widget: its table can't change. */
  initial?: Values;
  submitLabel: string;
  pending: boolean;
  error?: string;
  /** `title`: what the figure is, in words ("Sum of Amount"), for a new widget. */
  onSubmit: (values: Values & { title: string }) => void;
};

/** What a widget works out: its table, the rows its filters keep, and the measure over them. */
export function SummaryWidgetForm({ initial, submitLabel, pending, error, onSubmit }: Props) {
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
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: tableId } }), enabled: tableId !== "" });
  const fields = table.data?.fields ?? [];
  const numbers = fields.filter((f) => f.type === "number");
  const measured = numbers.find((f) => f.id === fieldId);

  let measure: Measure | undefined;
  if (op === "count") measure = { op };
  else if (measured) measure = { op, fieldId: measured.id };

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!measure) return;
    // Only a filter still without its value is left out: dropping another would count rows it was meant to exclude.
    const kept = filters.filter((f) => !takesValue(f.op) || f.value?.trim());
    const reason = queryProblem({ filters: kept, sort: [] }, fields);
    if (reason) return setProblem(text(reason));
    onSubmit({
      tableId,
      title: measureText(t, op, measured?.name).slice(0, MAX_TITLE),
      config: { filters: kept, measure },
    });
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
        </>
      )}
      {(problem ?? error) && (
        <p role="alert" className="text-[13px] text-danger">
          {problem ?? error}
        </p>
      )}
      <SaveButton pending={pending} disabled={!table.data || !measure}>
        {submitLabel}
      </SaveButton>
    </form>
  );
}
