import type { FieldSchema } from "@dispand/domain/data/fields";
import { FILTER_OPS, type Filter, type FilterOp, queryProblem, type RowQuery, type Sort, takesValue } from "@dispand/domain/data/query";
import { ArrowUpDown, ListFilter, Plus, X } from "lucide-react";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useText } from "../../lib/message.ts";
import { selectClass } from "./NewFieldPopover.tsx";

const MAX_FILTERS = 20;
const MAX_SORTS = 3;

const opsOf = (field: FieldSchema) => FILTER_OPS[field.type] as readonly FilterOp[];
const problemOf = (filter: Filter, fields: FieldSchema[]) => queryProblem({ filters: [filter], sort: [] }, fields);
/** A filter the server can run: the rest stay in the popover until they are complete. */
export const complete = (filter: Filter, fields: FieldSchema[]) => problemOf(filter, fields) === null;

/**
 * Sort (up to 3 fields) and filter (up to 20 conditions, all of which must match) of the grid,
 * and how many rows match. The query lives in the URL: `onChange` puts it there.
 */
export function ViewBar({
  fields,
  query,
  onChange,
  shown,
  total,
}: {
  fields: FieldSchema[];
  query: RowQuery;
  onChange: (query: RowQuery) => void;
  shown: number;
  total: number;
}) {
  const { t } = useTranslation("data");
  // Filters being written stay here; only complete ones reach the URL and the server.
  const [drafts, setDrafts] = useState<Filter[]>(query.filters);
  const sortable = fields.filter((f) => f.type !== "attachment");

  const setFilters = (next: Filter[]) => {
    setDrafts(next);
    onChange({ ...query, filters: next.filter((f) => complete(f, fields)) });
  };
  const setSort = (sort: Sort[]) => onChange({ ...query, sort });

  const filtered = query.filters.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* On open, the URL's filters (they may have changed: back button, a link) and the drafts still being written. */}
      <Popover onOpenChange={(open) => open && setDrafts([...query.filters, ...drafts.filter((f) => !complete(f, fields))])}>
        <PopoverTrigger asChild>
          <Button variant={filtered ? "secondary" : "ghost"} size="sm">
            <ListFilter /> {filtered ? t("view.filterCount", { count: query.filters.length }) : t("view.filter")}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[34rem]">
          <FilterList fields={fields} filters={drafts} onChange={setFilters} />
        </PopoverContent>
      </Popover>

      <Popover>
        <PopoverTrigger asChild>
          <Button variant={query.sort.length > 0 ? "secondary" : "ghost"} size="sm">
            <ArrowUpDown /> {query.sort.length > 0 ? t("view.sortCount", { count: query.sort.length }) : t("view.sort")}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-96">
          <div className="grid gap-2" role="group" aria-label={t("view.sort")}>
            {query.sort.length === 0 && <p className="text-[13px] text-muted">{t("view.noSort")}</p>}
            {query.sort.map((s, i) => (
              <div key={i} className="flex items-center gap-2">
                <select
                  aria-label={t("view.sortField")}
                  value={s.fieldId}
                  onChange={(e) => setSort(query.sort.map((x, j) => (j === i ? { ...x, fieldId: e.target.value } : x)))}
                  className={selectClass}
                >
                  {sortable.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t("view.sortDirection")}
                  value={s.dir}
                  onChange={(e) => setSort(query.sort.map((x, j) => (j === i ? { ...x, dir: e.target.value as Sort["dir"] } : x)))}
                  className={selectClass}
                >
                  <option value="asc">{t("view.asc")}</option>
                  <option value="desc">{t("view.desc")}</option>
                </select>
                <Button variant="ghost" size="icon-sm" aria-label={t("view.removeSort")} onClick={() => setSort(query.sort.filter((_, j) => j !== i))}>
                  <X />
                </Button>
              </div>
            ))}
            <Button
              variant="ghost"
              size="sm"
              className="justify-self-start"
              disabled={query.sort.length >= MAX_SORTS || sortable.length === 0}
              onClick={() =>
                setSort([...query.sort, { fieldId: sortable.find((f) => !query.sort.some((s) => s.fieldId === f.id))?.id ?? sortable[0]!.id, dir: "asc" }])
              }
            >
              <Plus /> {t("view.addSort")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      <span className="text-[13px] text-muted" role="status">
        {filtered ? t("view.countFiltered", { shown, count: total }) : t("view.count", { count: total })}
      </span>
    </div>
  );
}

/** Up to 20 filters of a table's rows, incomplete ones included: a view's, and a widget's own. */
export function FilterList({ fields, filters, onChange }: { fields: FieldSchema[]; filters: Filter[]; onChange: (filters: Filter[]) => void }) {
  const { t } = useTranslation("data");
  return (
    <div className="@container grid gap-2" role="group" aria-label={t("view.filters")}>
      {filters.length === 0 && <p className="text-[13px] text-muted">{t("view.noFilter")}</p>}
      <FilterRows fields={fields} filters={filters} max={MAX_FILTERS} onChange={onChange} />
    </div>
  );
}

/**
 * Conditions on a table's fields, all of which must hold: a field, a condition and a value each, and a button to add one
 * (up to `max`). A view's filters, and a Table change trigger's conditions.
 */
export function FilterRows({
  fields,
  filters,
  max,
  onChange,
  addLabel,
}: {
  fields: FieldSchema[];
  filters: Filter[];
  max: number;
  onChange: (filters: Filter[]) => void;
  addLabel?: string;
}) {
  const { t } = useTranslation("data");
  const drafts = filters;
  const setFilters = onChange;
  return (
    <>
      {drafts.map((filter, i) => {
        const field = fields.find((f) => f.id === filter.fieldId);
        // A field deleted since (a link, a trigger's saved condition): said, to remove, never shown as another field.
        if (!field)
          return (
            <div key={i} className="flex items-center gap-2">
              <span className="w-full text-[14px] text-danger">{t("view.deletedField")}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("view.removeFilter")}
                onClick={() => setFilters(drafts.filter((_, j) => j !== i))}
              >
                <X />
              </Button>
            </div>
          );
        const update = (change: Partial<Filter>) => setFilters(drafts.map((f, j) => (j === i ? { ...f, ...change } : f)));
        return (
          <Fragment key={i}>
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap @max-md:flex-wrap">
              <select
                aria-label={t("view.filterField")}
                value={field.id}
                onChange={(e) => {
                  const next = fields.find((f) => f.id === e.target.value)!;
                  update({ fieldId: next.id, op: opsOf(next)[0]!, value: "" });
                }}
                className={selectClass}
              >
                {fields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <select
                aria-label={t("view.filterCondition")}
                value={filter.op}
                onChange={(e) => update({ op: e.target.value as FilterOp })}
                className={selectClass}
              >
                {opsOf(field).map((op) => (
                  <option key={op} value={op}>
                    {t(`view.op.${op}`)}
                  </option>
                ))}
              </select>
              {takesValue(filter.op) ? (
                <ValueInput field={field} value={filter.value ?? ""} onChange={(value) => update({ value })} />
              ) : (
                <span className="w-full" />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("view.removeFilter")}
                onClick={() => setFilters(drafts.filter((_, j) => j !== i))}
              >
                <X />
              </Button>
            </div>
            <FilterProblem filter={filter} fields={fields} />
          </Fragment>
        );
      })}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="justify-self-start"
        disabled={drafts.length >= max || fields.length === 0}
        onClick={() => setFilters([...drafts, { fieldId: fields[0]!.id, op: opsOf(fields[0]!)[0]!, value: "" }])}
      >
        <Plus /> {addLabel ?? t("view.addFilter")}
      </Button>
    </>
  );
}

/** Why a filter isn't applied, once a value is there. */
function FilterProblem({ filter, fields }: { filter: Filter; fields: FieldSchema[] }) {
  const reasonText = useText();
  const problem = filter.value?.trim() ? problemOf(filter, fields) : null;
  return (
    problem && (
      <p role="alert" className="text-[12px] text-danger">
        {reasonText(problem)}
      </p>
    )
  );
}

/** The value of a condition, by the field's type. A single select compares with a choice's label. */
function ValueInput({ field, value, onChange }: { field: FieldSchema; value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation("data");
  if (field.type === "single-select") {
    return (
      <select aria-label={t("view.filterValue")} value={value} onChange={(e) => onChange(e.target.value)} className={selectClass}>
        <option value="">{t("view.choose")}</option>
        {field.choices.map((c) => (
          <option key={c.id} value={c.label}>
            {c.label}
          </option>
        ))}
      </select>
    );
  }
  return (
    <Input
      aria-label={t("view.filterValue")}
      type={field.type === "date" ? "date" : "text"}
      inputMode={field.type === "number" ? "decimal" : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      maxLength={10_000}
    />
  );
}
