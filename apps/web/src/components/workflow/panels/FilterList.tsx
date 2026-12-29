import type { OutputField } from "@dispand/runner-protocol";
import { FILTER_OPS, takesValue, type FilterOp } from "@dispand/domain/data/query";
import type { TableSchema } from "@dispand/domain/workflows/data-steps";
import { slugify, type DataFilter, type Source, type WorkflowDef } from "@dispand/domain/workflows/model";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { selectClass } from "../../data/NewFieldPopover.tsx";
import { SourcePicker } from "../SourcePicker.tsx";

/** At most this many filters, as the model allows. */
const MAX_FILTERS = 20;

/** The filter on `fieldId` with `op`, keeping its value only when the op still takes one. */
const filterOf = (fieldId: string, op: FilterOp, value?: Source): DataFilter =>
  takesValue(op) ? { fieldId, op, value: value ?? { type: "value", value: "" } } : { fieldId, op };

/** A step's filters on `table`, all of which must hold: a field, an operator and a value each, under `label`. */
export function FilterList({
  label,
  empty,
  def,
  stepId,
  table,
  filters,
  expected,
  onFilters,
  onSource,
}: {
  label: string;
  /** Said when there is no filter. */
  empty: string;
  def: WorkflowDef;
  stepId: string;
  table: TableSchema;
  filters: DataFilter[];
  expected: Record<string, OutputField[]>;
  onFilters: (filters: DataFilter[]) => void;
  /** Filter `index`'s value now comes from `source`. */
  onSource: (index: number, source: Source) => void;
}) {
  const { t } = useTranslation("workflows");
  // Filters have no id and a removal renumbers them: the pickers, which keep what is typed, start over from their source.
  const [removals, setRemovals] = useState(0);

  return (
    <div className="space-y-3">
      <p className="text-[13px] font-medium text-muted">{label}</p>
      {filters.map((filter, i) => {
        const field = table.fields.find((f) => f.id === filter.fieldId);
        const ops: readonly FilterOp[] = field ? FILTER_OPS[field.type] : [];
        return (
          <fieldset key={`${i}-${filter.fieldId}`} aria-label={t("dataPanel.filterN", { n: i + 1 })} className="space-y-2 rounded-xl bg-stripe p-3">
            <div className="flex items-center gap-2">
              <select
                aria-label={t("dataPanel.field")}
                value={field ? filter.fieldId : ""}
                onChange={(e) => {
                  const next = table.fields.find((f) => f.id === e.target.value)!;
                  onFilters(filters.map((f, j) => (j === i ? filterOf(next.id, FILTER_OPS[next.type][0]) : f)));
                }}
                className={selectClass}
              >
                {!field && (
                  <option value="" disabled>
                    {t("dataPanel.deletedField")}
                  </option>
                )}
                {table.fields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("dataPanel.removeFilter", { n: i + 1 })}
                onClick={() => {
                  setRemovals(removals + 1);
                  onFilters(filters.filter((_, j) => j !== i));
                }}
              >
                <X />
              </Button>
            </div>
            {field && (
              <select
                aria-label={t("dataPanel.operator")}
                value={filter.op}
                onChange={(e) => onFilters(filters.map((f, j) => (j === i ? filterOf(f.fieldId, e.target.value as FilterOp, f.value) : f)))}
                className={selectClass}
              >
                {ops.map((op) => (
                  <option key={op} value={op}>
                    {t(`dataPanel.filterOp.${op}`)}
                  </option>
                ))}
              </select>
            )}
            {field && filter.value && (
              <SourcePicker
                key={removals}
                def={def}
                stepId={stepId}
                expected={expected}
                source={filter.value}
                allowValue
                field={filter.op === "contains" || filter.op === "not-contains" ? { ...field, type: "text" } : field}
                defaultName={slugify(field.name)}
                onChange={(source) => onSource(i, source)}
              />
            )}
          </fieldset>
        );
      })}
      {filters.length < MAX_FILTERS && table.fields.length > 0 && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            const first = table.fields[0]!;
            onFilters([...filters, filterOf(first.id, FILTER_OPS[first.type][0])]);
          }}
        >
          <Plus /> {t("dataPanel.addFilter")}
        </Button>
      )}
      {filters.length === 0 && <p className="text-[13px] text-faint">{empty}</p>}
    </div>
  );
}
