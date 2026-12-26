import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { figureText } from "../data/use-totals.ts";
import { DataWidgetSettings } from "../dashboard/DataWidgetSettings.tsx";
import { DataWidgetFrame, measureText, type NumberWidgetData, OpenInData, SummaryFailed } from "./data-widget.tsx";
import { Slow, useSummaryWidget } from "./summary-widget.tsx";

/** One figure over the rows its filters keep: what it measures, over how many rows, and the way to them. */
export function NumberWidget({ widget, editing }: { widget: NumberWidgetData; editing: boolean }) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const { filters, measure } = widget.config;
  const { gone, data, failure, retry, loading, late, measured } = useSummaryWidget(widget);
  return (
    <DataWidgetFrame widget={widget} editing={editing} extra={<DataWidgetSettings widget={widget} />} notice={gone}>
      <div className="@container min-h-0 flex-1 overflow-y-auto px-5 text-[14px] text-muted">
        {failure ? (
          <SummaryFailed error={failure} onRetry={retry} />
        ) : (
          <>
            <Figure data={data} op={measure.op} loading={loading} />
            <p className="[overflow-wrap:anywhere] text-fg">{measureText(t, measure.op, measured)}</p>
            {data && measure.op !== "count" && <Rows rows={data.rows} filtered={filters.length > 0} empty={data.value === null} />}
            {loading && <Slow />}
            {late && <p className="mt-1 text-[13px]">{late}</p>}
          </>
        )}
      </div>
      <OpenInData tableId={widget.tableId} filters={filters} />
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
