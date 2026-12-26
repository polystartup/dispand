import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { useTableWatch } from "../../lib/table-watch.ts";
import { figureText, REFRESH_MS, summaryQuery, useOnline } from "../data/use-totals.ts";
import { DataWidgetSettings } from "../dashboard/DataWidgetSettings.tsx";
import { DataWidgetFrame, measureText, type NumberWidgetData, OpenInData, SummaryFailed } from "./data-widget.tsx";

const SLOW_MS = 3000;

/** One figure over the rows its filters keep: what it measures, over how many rows, and the way to them. */
export function NumberWidget({ widget, editing }: { widget: NumberWidgetData; editing: boolean }) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const { tableId } = widget;
  const { filters, measure } = widget.config;
  const queryClient = useQueryClient();
  const online = useOnline();
  const table = useQuery(orpc.tables.get.queryOptions({ input: { id: tableId } }));
  const fields = table.data?.fields;
  const has = (id: string) => !fields || fields.some((f) => f.id === id);

  let gone: string | undefined;
  if ((table.error as { code?: string } | null)?.code === "NOT_FOUND") gone = t("widget.tableGone");
  else if (measure.op !== "count" && !has(measure.fieldId)) gone = t("widget.measureGone");
  else if (!filters.every((f) => has(f.fieldId))) gone = t("widget.filterGone");

  const query = summaryQuery({ tableId, query: { filters }, measure });
  const summary = useQuery({ ...query, enabled: !gone });
  useTableWatch(
    tableId,
    () => {
      // This figure alone: each widget of the table reads its own.
      void queryClient.invalidateQueries({ queryKey: query.queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.tables.get.key({ input: { id: tableId } }) });
    },
    { every: REFRESH_MS },
  );

  const { data } = summary;
  const measured = measure.op === "count" ? undefined : fields?.find((f) => f.id === measure.fieldId)?.name;
  let late: string | undefined;
  if (!online) late = t("data:summary.offline");
  else if (data && summary.isError) late = refusal(summary.error, t("data:summary.stale"));
  return (
    <DataWidgetFrame widget={widget} editing={editing} extra={<DataWidgetSettings widget={widget} />} notice={gone}>
      <div className="@container min-h-0 flex-1 overflow-y-auto px-5 text-[14px] text-muted">
        {!data && summary.isError ? (
          <SummaryFailed error={summary.error} onRetry={() => void summary.refetch()} />
        ) : (
          <>
            <Figure data={data} op={measure.op} loading={!data && online} />
            <p className="[overflow-wrap:anywhere] text-fg">{measureText(t, measure.op, measured)}</p>
            {data && measure.op !== "count" && <Rows rows={data.rows} filtered={filters.length > 0} empty={data.value === null} />}
            {!data && online && <Slow />}
            {late && <p className="mt-1 text-[13px]">{late}</p>}
          </>
        )}
      </div>
      <OpenInData tableId={tableId} filters={filters} />
    </DataWidgetFrame>
  );
}

type Data = { value: string | null; decimals: number };

/** The figure on one line, smaller as it gets longer: a share of the box's width by its characters, each about 0.6em wide. */
function Figure({ data, op, loading }: { data: Data | undefined; op: string; loading: boolean }) {
  const { decimal } = useFormat();
  const text = loading ? "…" : ((data && figureText(decimal, op, data)) ?? "—");
  return (
    <p
      aria-busy={loading || undefined}
      className="font-heading font-semibold leading-tight tracking-tight whitespace-nowrap text-fg tabular-nums"
      style={{ fontSize: `min(2.75rem, ${Math.max(1, Math.floor(160 / text.length))}cqi)` }}
    >
      {text}
    </p>
  );
}

/** How many rows the figure covers, or why there is none. */
function Rows({ rows, filtered, empty }: { rows: number; filtered: boolean; empty: boolean }) {
  const { t } = useTranslation(["dashboard", "data"]);
  if (rows === 0) return <p>{filtered ? t("widget.noMatch") : t("widget.noRows")}</p>;
  return (
    <>
      {empty && <p>{t("data:summary.noValue")}</p>}
      <p>{t("widget.of", { count: rows })}</p>
    </>
  );
}

/** Mounted while the figure is awaited: says so once that takes long. */
function Slow() {
  const { t } = useTranslation("data");
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <p>{t("summary.slow")}</p> : null;
}
