import type { FieldSchema } from "@dispand/domain/data/fields";
import { MAX_GROUPS } from "@dispand/domain/data/query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import type { Group } from "../charts/plot.ts";
import { SummaryChart } from "../charts/SummaryChart.tsx";
import { useFormat } from "../../lib/format.ts";
import { figureText } from "../data/use-totals.ts";
import { DataWidgetSettings } from "../dashboard/DataWidgetSettings.tsx";
import { addDays, dayDate } from "../spending/days.ts";
import { ChartLoading, type ChartWidgetData, DataWidgetFrame, measureText, OpenInData, SummaryFailed } from "./data-widget.tsx";
import { Slow, useSummaryWidget } from "./summary-widget.tsx";

type Config = ChartWidgetData["config"];
type Summary = NonNullable<ReturnType<typeof useSummaryWidget>["data"]>;

/** A figure for each group of the rows its filters keep, as bars, as a line over time, or as a table of the same figures. */
export function ChartWidget({ widget, editing }: { widget: ChartWidgetData; editing: boolean }) {
  const { t } = useTranslation(["dashboard", "data"]);
  const { config } = widget;
  const { fields, tableFailed, gone, data, failure, retry, loading, late, measured } = useSummaryWidget(widget);
  return (
    <DataWidgetFrame widget={widget} editing={editing} extra={<DataWidgetSettings widget={widget} />} notice={gone}>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-5 text-[14px] text-muted">
        {failure && <SummaryFailed error={failure} onRetry={retry} />}
        {!failure && tableFailed && <p role="status">{t("widget.tableFailed")}</p>}
        {!tableFailed && (loading || (data && !fields)) && (
          <>
            <ChartLoading />
            <Slow />
          </>
        )}
        {data && fields && data.rows === 0 && <p>{config.filters.length > 0 ? t("widget.noMatch") : t("widget.noRows")}</p>}
        {data && fields && data.rows > 0 && <Figures widgetId={widget.id} config={config} data={data} fields={fields} measured={measured} />}
        {late && <p className="text-[13px]">{late}</p>}
      </div>
      <OpenInData tableId={widget.tableId} filters={config.filters} />
    </DataWidgetFrame>
  );
}

type FiguresProps = { widgetId: string; config: Config; data: Summary; fields: FieldSchema[]; measured: string | undefined };

/** The chart, or its table, and the switch between them. */
function Figures({ widgetId, config: { measure, groupBy, showAs }, data: read, fields, measured }: FiguresProps) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const format = useFormat();
  const [asTable, setAsTable] = useAsTable(widgetId);
  const field = "fieldId" in groupBy ? fields.find((f) => f.id === groupBy.fieldId) : undefined;
  const dated = !field || field.type === "date";
  const line = showAs === "line" && dated;
  const data = dated ? withEmptyPeriods(read, groupBy.step, measure.op) : read;
  const what = measureText(t, measure.op, measured);
  const name = field?.name ?? t("form.creationTime");
  const by = dated ? t("chart.dated", { field: name, per: t(`chart.per.${groupBy.step}`) }) : name;
  const groups = groupsOf(data, { field, step: groupBy.step, op: measure.op, t, format });
  return (
    <>
      {asTable ? (
        <GroupTable caption={t("chart.by", { measure: what, group: by })} head={[by, what]} groups={groups} />
      ) : (
        <>
          <p className="shrink-0 truncate text-[13px]">{what}</p>
          <SummaryChart
            label={summaryOf(t, groups, { line, measure: what, group: by })}
            groups={groups}
            line={line}
            dated={dated}
            whole={measure.op === "count"}
          />
        </>
      )}
      {data.truncated && <p className="shrink-0 text-[13px]">{t("chart.truncated")}</p>}
      <label className="flex min-h-9 shrink-0 items-center gap-2 self-start text-[13px]">
        <Switch checked={asTable} onChange={(e) => setAsTable(e.target.checked)} className="size-4 accent-[var(--color-accent)]" />
        {t("chart.showTable")}
      </label>
    </>
  );
}

type Reading = {
  field: FieldSchema | undefined;
  step: Config["groupBy"]["step"];
  op: Config["measure"]["op"];
  t: TFunction<["dashboard", "common", "data"]>;
  format: ReturnType<typeof useFormat>;
};

/** The first day of the period after `day`'s. */
const nextPeriod = (day: string, step: Reading["step"]) => (step === "month" ? `${addDays(day, 31).slice(0, 8)}01` : addDays(day, step === "week" ? 7 : 1));

/**
 * The periods without rows between the first and the last date: 0 of a count or a sum, no figure of
 * the others. They have the fewest rows, so past `MAX_GROUPS` they are the ones left out.
 */
function withEmptyPeriods(data: Summary, step: Reading["step"], op: Reading["op"]): Summary {
  if (!data.groups) return data;
  const { groups } = data;
  const value = op === "count" || op === "sum" ? "0" : null;
  let room = MAX_GROUPS - groups.length;
  let truncated = data.truncated;
  const filled = groups.flatMap((group, i) => {
    const before = groups[i - 1]?.key;
    const empty: typeof groups = [];
    if (before && group.key)
      for (let key = nextPeriod(before, step); key < group.key; key = nextPeriod(key, step)) {
        if (room === 0) {
          truncated = true;
          break;
        }
        empty.push({ key, value, rows: 0 });
        room--;
      }
    return [...empty, group];
  });
  return { ...data, groups: filled, truncated };
}

/** The groups in the order they are drawn, each with its name and its figure as text. */
function groupsOf({ groups = [], references = {}, decimals }: Summary, { field, step, op, t, format }: Reading): Group[] {
  const keys = groups.flatMap((g) => g.key ?? []);
  const day = (key: string, options?: Intl.DateTimeFormatOptions) => format.date(dayDate(key), { ...(options ?? { dateStyle: "medium" }), timeZone: "UTC" });
  const oneYear = keys[0]?.slice(0, 4) === keys.at(-1)?.slice(0, 4);
  const nameOf = (key: string, label: string | undefined) => {
    if (field?.type === "checkbox") return key === "true" ? t("data:cell.checked") : t("data:cell.unchecked");
    if (field && field.type !== "date") return label || references[key]?.label || key;
    return day(key, step === "month" ? { month: "short", year: "numeric" } : undefined);
  };
  const read = groups.map(({ key, label, value }): Group => {
    const name = key === null ? t("data:summary.empty") : nameOf(key, label);
    const short = key !== null && step !== "month" && oneYear && (!field || field.type === "date") ? day(key, { month: "short", day: "numeric" }) : name;
    return {
      key,
      name,
      short,
      text: figureText(format.decimal, op, { value, decimals }) ?? t("data:summary.noValue"),
      value: value === null ? null : Number(value),
    };
  });
  // The read gives a box checked first, and links by their number of rows: here not checked first, and the largest figure first.
  if (field?.type === "checkbox") return read.reverse();
  if (field?.type !== "reference") return read;
  // As numbers: figures beyond about 15 significant digits may be ordered wrongly, while every figure shown stays exact.
  const height = (g: Group) => g.value ?? -Number.MAX_VALUE;
  return read.sort((a, b) => Number(a.key === null) - Number(b.key === null) || height(b) - height(a));
}

/** The chart in one sentence, for a screen reader. */
function summaryOf(t: Reading["t"], groups: Group[], { line, measure, group }: { line: boolean; measure: string; group: string }): string {
  const known = groups.filter((g) => g.value !== null);
  // As numbers: figures beyond about 15 significant digits may be ordered wrongly, while every figure shown stays exact.
  const pick = (better: (a: number, b: number) => boolean) => known.reduce((best, g) => (better(g.value!, best.value!) ? g : best), known[0] ?? groups[0]!);
  const named = ({ name, text }: Group) => t("chart.named", { group: name, value: text });
  const ends = { top: named(pick((a, b) => a > b)), bottom: named(pick((a, b) => a < b)) };
  if (!line) return t("chart.summaryBars", { measure, group, count: groups.length, ...ends });
  const dates = groups.filter((g) => g.key !== null);
  return t("chart.summaryLine", { measure, group, from: (dates[0] ?? groups[0]!).name, to: (dates.at(-1) ?? groups[0]!).name, ...ends });
}

/** The chart's figures as rows, in its order. */
function GroupTable({ caption, head, groups }: { caption: string; head: [string, string]; groups: Group[] }) {
  return (
    // Focusable, so the keys scroll it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div role="region" aria-label={caption} tabIndex={0} className="min-h-32 flex-1 overflow-y-auto">
      <table className="w-full text-left text-fg">
        <caption className="pb-1 text-left text-[13px] text-muted">{caption}</caption>
        <thead>
          <tr className="border-b border-line text-[13px] text-muted">
            <th scope="col" className="py-1.5 pr-3 font-medium">
              {head[0]}
            </th>
            <th scope="col" className="py-1.5 text-right font-medium">
              {head[1]}
            </th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.key} className="border-b border-line">
              <th scope="row" className="py-1.5 pr-3 font-normal [overflow-wrap:anywhere]">
                {g.name}
              </th>
              <td className="py-1.5 text-right tabular-nums [overflow-wrap:anywhere]">{g.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Whether the widget shows its table, kept in the browser: under the widget's id, which is on one person's page. */
function useAsTable(widgetId: string) {
  const key = `dispand.chart.${widgetId}`;
  const [asTable, setAsTable] = useState(() => {
    try {
      return localStorage.getItem(key) === "table";
    } catch {
      return false; // Storage unavailable.
    }
  });
  const choose = (next: boolean) => {
    setAsTable(next);
    try {
      if (next) localStorage.setItem(key, "table");
      else localStorage.removeItem(key);
    } catch {
      // Storage unavailable: the choice lasts until the page is left.
    }
  };
  return [asTable, choose] as const;
}
