import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { Filter } from "@dispand/domain/data/query";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FilterRows } from "../data/ViewBar.tsx";
import { FormField } from "../settings/parts.tsx";

/** A trigger's check on what each Job leaves behind: a table it adds or changes a row in, and what the row that started it says. */
export type DoneWhen = { wroteIn?: string; rowMeets?: Filter[] };

/** The most conditions on the row (`MAX_CONDITIONS` on the server). */
const MAX_CONDITIONS = 5;

/** The check as it is saved: only its parts set, and the row's part only where a row starts the Job; null when nothing is set. */
export function doneWhenOf(check: DoneWhen | null, rowTableId: string | null): DoneWhen | null {
  const wroteIn = check?.wroteIn || undefined;
  const rowMeets = rowTableId && check?.rowMeets?.length ? check.rowMeets : undefined;
  return wroteIn || rowMeets ? { ...(wroteIn ? { wroteIn } : {}), ...(rowMeets ? { rowMeets } : {}) } : null;
}

/**
 * "Done when": what the server checks when a Job of the trigger ends, never a model. `rowTableId` is the table whose row
 * starts the Job (a Table change of rows that aren't deleted), else null: only then can the row be checked.
 */
export function DoneWhenPanel({
  value,
  rowTableId,
  problem,
  onChange,
}: {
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
      </div>
      {problem && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("doneWhen.broken", { reason: stored(problem) })}
        </p>
      )}
    </fieldset>
  );
}
