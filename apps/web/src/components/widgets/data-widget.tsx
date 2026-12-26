import { type FieldSchema, HIDDEN_TABLE } from "@dispand/domain/data/fields";
import type { Filter, Measure } from "@dispand/domain/data/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { useFormat } from "../../lib/format.ts";
import { orpc } from "../../lib/api.ts";
import { toDataSearch } from "../../lib/data-search.ts";
import { isNotFound, refusal } from "../../lib/refusal.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { AttachmentCell } from "../data/AttachmentCell.tsx";
import { CellView, type References } from "../data/CellView.tsx";
import { WidgetHeader } from "./WidgetHeader.tsx";
import type { Widget } from "./WorkflowFormWidget.tsx";

export type DataWidget = Extract<Widget, { type: "grid" | "table" }>;
export type NumberWidgetData = Extract<Widget, { type: "number" }>;
export type ChartWidgetData = Extract<Widget, { type: "chart" }>;
type Files = Parameters<typeof AttachmentCell>[0]["files"];

/**
 * The widget's table and the fields it shows (those deleted since it was set up are skipped),
 * kept current: every change of the table, from this tab or another, refreshes both.
 */
export function useDataWidget(widget: DataWidget) {
  const { tableId } = widget;
  const queryClient = useQueryClient();
  useTableWatch(tableId, () => {
    void queryClient.invalidateQueries({ queryKey: orpc.rows.list.key({ input: { tableId } }) });
    void queryClient.invalidateQueries({ queryKey: orpc.tables.get.key({ input: { id: tableId } }) });
  });
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: tableId } }), enabled: tableId !== HIDDEN_TABLE });
  // Refused: the page is read again, for the table and the title this person may still read.
  const gone = isNotFound(table.error);
  useEffect(() => {
    if (gone) void queryClient.invalidateQueries({ queryKey: orpc.pages.get.key() });
  }, [gone, queryClient]);
  const all = table.data?.fields ?? [];
  const shown = widget.config.fieldIds.flatMap((id) => all.find((f) => f.id === id) ?? []);
  return { table, shown, all };
}

/** What a data widget shows instead of its rows while it has none to show. */
export function DataWidgetFrame({
  widget,
  editing,
  extra,
  notice,
  children,
}: {
  widget: { id: string; title: string };
  editing: boolean;
  extra?: ReactNode;
  notice?: string;
  children?: ReactNode;
}) {
  return (
    <section aria-label={widget.title} className="flex h-full flex-col overflow-hidden rounded-2xl bg-surface shadow-card">
      <WidgetHeader widget={widget} editing={editing} extra={extra} />
      {notice ? (
        <p role="status" className="px-5 pb-5 text-[14px] text-muted">
          {notice}
        </p>
      ) : (
        children
      )}
    </section>
  );
}

/** A chart's box while it is awaited. */
export function ChartLoading() {
  const { t } = useTranslation("dashboard");
  return (
    <p aria-busy className="grid min-h-32 flex-1 place-items-center text-[14px] text-muted">
      {t("chart.loading")}
    </p>
  );
}

/** Why the widget has no rows to show yet, or null once it has a table and fields. */
export function dataNotice(
  t: TFunction<["dashboard", "common"]>,
  table: { error: unknown; data?: unknown },
  shown: FieldSchema[],
  hiddenTable = false,
): string | null {
  if (hiddenTable) return t("page.managersOnly");
  if (isNotFound(table.error)) return t("widget.tableGone");
  if (table.error && !table.data) return t("widget.tableFailed");
  if (!table.data) return t("common:loading");
  if (shown.length === 0) return t("widget.fieldsDeleted");
  return null;
}

/** A cell as the widgets show it: the files of a files cell as thumbnails, a link by its row's label, the rest read-only. */
export function WidgetCell({
  field,
  value,
  files,
  references,
}: {
  field: FieldSchema;
  value: Parameters<typeof CellView>[0]["value"];
  files: Files;
  references: References;
}) {
  if (field.type === "attachment") return Array.isArray(value) && value.length > 0 ? <AttachmentCell ids={value} files={files} /> : null;
  return <CellView field={field} value={value} references={references} />;
}

/** Why a summary widget has nothing to show, and the way to ask again. */
export function SummaryFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useTranslation(["data", "common"]);
  return (
    <div className="grid gap-2">
      <p role="status">{refusal(error, t("summary.failed"))}</p>
      <Button variant="outline" size="sm" className="justify-self-start" onClick={onRetry}>
        {t("common:routeError.retry")}
      </Button>
    </div>
  );
}

/** What a summary widget works out, in words: "Sum of Amount", or "Sum" while its field isn't known. */
export function measureText(t: TFunction<["dashboard", "common", "data"]>, op: Measure["op"], field: string | undefined): string {
  if (op === "count") return t("widget.measure.count");
  return field === undefined ? t(`data:total.${op}`) : t(`widget.measure.${op}`, { field });
}

/** "Showing 100 of N · Open in Data", on the rows `filters` keep. */
export function OpenInData({ tableId, shown = 0, total = 0, filters = [] }: { tableId: string; shown?: number; total?: number; filters?: Filter[] }) {
  const { t } = useTranslation("dashboard");
  const { number } = useFormat();
  return (
    <p className="px-5 py-2 text-[13px] text-muted">
      <Trans
        t={t}
        i18nKey={shown < total ? "widget.showingOpenInData" : "widget.openInData"}
        values={{ shown: number(shown), total: number(total) }}
        components={{
          go: <Link to="/settings/data/$tableId" params={{ tableId }} search={toDataSearch({ filters, sort: [] })} className="text-accent hover:underline" />,
        }}
      />
    </p>
  );
}
