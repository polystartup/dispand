import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Choice } from "./Choice.tsx";
import { type Day, dayDate, daysOf, type Range, RANGES, rangeOf } from "./days.ts";
import { cell, SpendingSection, SpendingTable } from "./Table.tsx";
import { MAX_SERIES, type Series, UsageChart } from "./UsageChart.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Usage = Awaited<ReturnType<typeof api.spending.usage>>;
type Row = Usage["rows"][number];
export type View = "tokens" | "cost";

/** Its slot in the chart's colours, by provider and never by rank: a filter never repaints the others. */
const PROVIDER_SLOT: Record<string, number> = { anthropic: 0, openai: 1 };
export const slotOf = (provider: string | null) => PROVIDER_SLOT[provider ?? ""] ?? MAX_SERIES - 1;
/** A provider as a filter value: a deleted harness's calls have none, and Select reserves "". */
const providerOf = (r: Row) => r.provider ?? "unknown";

/** The workspace's calls that count toward its budgets: its keys and runners' shared plans. A person's own subscription never shows here. */
const counted = (r: Row) => r.credential === "key" || r.credential === "shared";

/** Tokens processed: in (of which cached) and out. */
export const tokensOf = (r: Pick<Row, "inputTokens" | "outputTokens">) => r.inputTokens + r.outputTokens;

/**
 * Usage: the workspace's use over a date range, in tokens or in what it counted toward its budgets,
 * by provider and day, then by model or by day. Its filters change the chart and rows only; the
 * budgets above always count their current period. Personal subscriptions are left out.
 */
export function WorkspaceUsage({ timeZone }: { timeZone: string }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const [view, setView] = useState<View>("tokens");
  const [provider, setProvider] = useState("all");
  const [range, setRange] = useState<Range>("month");
  const [group, setGroup] = useState<Group>("model");
  const asked = rangeOf(range, timeZone);
  const read = useQuery({ ...orpc.spending.usage.queryOptions({ input: asked }), placeholderData: keepPreviousData });
  // The dates of the rows shown: the previous range's until the new one is read, never mixed.
  const { from, to } = read.data ?? asked;
  const all = (read.data?.rows ?? []).filter(counted);
  // Personal subscriptions' use, left out here: an empty table then says it counted nothing, not that nothing was used.
  const leftOut = all.length < (read.data?.rows.length ?? 0);
  const providers = [...new Set(all.map(providerOf))].sort((a, b) => a.localeCompare(b));
  const selected = providers.includes(provider) ? provider : "all";
  const rows = all.filter((r) => selected === "all" || providerOf(r) === selected);
  const measure = (r: Row) => (view === "tokens" ? tokensOf(r) : r.costMicros);
  const shown = (n: number) => (view === "tokens" ? format.number(n, { notation: "compact", maximumFractionDigits: 2 }) : format.money.spend(n));
  const providerName = (p: string) => t(`usage.provider.${p}`, { defaultValue: p });
  const series: Series[] = [...new Map(rows.map((r) => [slotOf(r.provider), providerOf(r)])).entries()]
    .sort(([a], [b]) => a - b)
    .map(([slot, p]) => ({
      key: String(slot),
      slot,
      label: slot === MAX_SERIES - 1 && providers.length > MAX_SERIES ? t("usage.otherProviders") : providerName(p),
    }));
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(`${r.day}/${slotOf(r.provider)}`, (byDay.get(`${r.day}/${slotOf(r.provider)}`) ?? 0) + measure(r));
  const total = rows.reduce((n, r) => n + measure(r), 0);
  const keptFrom = read.data?.keptFrom ?? null;
  const days = daysOf(from, to);

  return (
    <SpendingSection id="spending-usage" title={t("usage.title")}>
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <Choice<View>
          label={t("usage.view")}
          value={view}
          options={[
            { value: "tokens", label: t("usage.tokens") },
            { value: "cost", label: t("usage.costs") },
          ]}
          onChange={setView}
        />
        <div className="flex flex-col gap-2 sm:flex-row">
          <Select value={selected} onValueChange={setProvider}>
            <SelectTrigger aria-label={t("usage.providerFilter")} className="w-full sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("usage.allProviders")}</SelectItem>
              {providers.map((p) => (
                <SelectItem key={p} value={p}>
                  {providerName(p)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={range} onValueChange={(v) => setRange(v as Range)}>
            <SelectTrigger aria-label={t("usage.rangeFilter")} className="w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RANGES.map((r) => (
                <SelectItem key={r} value={r}>
                  {t(`usage.range.${r}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {read.isError && !read.data ? (
        <p role="alert" className="text-[14px] text-danger">
          {t("usage.failed")}
        </p>
      ) : !read.data ? (
        <p className="text-[14px] text-muted">{t("usage.reading")}</p>
      ) : (
        <>
          <p className="text-[20px] font-medium" data-slot="usage-total">
            {view === "tokens" ? t("usage.tokensTotal", { total: shown(total) }) : t("usage.costTotal", { total: shown(total) })}
          </p>
          <p className="mb-3 text-[13px] text-muted">{view === "tokens" ? t("usage.tokensNote") : t("usage.costNote")}</p>
          <UsageTrend
            from={from}
            to={to}
            keptFrom={keptFrom}
            series={series}
            byDay={byDay}
            shown={shown}
            heading={view === "tokens" ? t("usage.tokenBreakdown") : t("usage.costBreakdown")}
            group={group}
            onGroup={setGroup}
          />
          {group === "model" ? (
            <ModelRows rows={rows} measure={measure} total={total} nothing={leftOut ? t("usage.nothingCounted") : t("usage.nothing")} />
          ) : (
            <DayRows days={days} rows={rows} keptFrom={keptFrom} amount={(r) => r.costMicros} amountHead={t("usage.counted")} />
          )}
        </>
      )}
    </SpendingSection>
  );
}

export type Group = "model" | "day";

/** The range's coverage, its chart by day and the heading of its rows, with how they are grouped. */
export function UsageTrend(props: {
  readonly from: Day;
  readonly to: Day;
  readonly keptFrom: Day | null;
  readonly series: Series[];
  readonly byDay: ReadonlyMap<string, number>;
  readonly shown: (n: number) => string;
  readonly heading: string;
  readonly group: Group;
  readonly onGroup: (g: Group) => void;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const { from, to, keptFrom, byDay } = props;
  return (
    <>
      <Coverage from={from} keptFrom={keptFrom} />
      <UsageChart
        label={t("usage.chart", { from: shortDay(format, from), to: shortDay(format, to) })}
        days={daysOf(from, to)}
        series={props.series}
        value={(d, key) => byDay.get(`${d}/${key}`) ?? 0}
        keptFrom={keptFrom}
        format={props.shown}
      />
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 id="spending-usage-rows" className="text-[15px] font-medium">
          {props.heading}
        </h3>
        <Choice<Group>
          label={t("usage.groupBy")}
          value={props.group}
          options={[
            { value: "model", label: t("usage.byModel") },
            { value: "day", label: t("usage.byDay") },
          ]}
          onChange={props.onGroup}
        />
      </div>
    </>
  );
}

/** Formats, outside the markup. */
const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 1 };
const COMPACT: Intl.NumberFormatOptions = { notation: "compact", maximumFractionDigits: 1 };
const WEEKDAY: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" };

export const shortDay = (format: ReturnType<typeof useFormat>, d: Day) => format.date(dayDate(d), { month: "short", day: "numeric", timeZone: "UTC" });

/** What the range starts before: days no longer kept are said, never shown as 0. */
export function Coverage({ from, keptFrom }: { from: Day; keptFrom: Day | null }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  if (keptFrom !== null && keptFrom <= from) return null;
  return <p className="mb-2 text-[13px] text-muted">{keptFrom === null ? t("usage.noneKept") : t("usage.keptFrom", { date: shortDay(format, keptFrom) })}</p>;
}

/** By model: each harness, model and kind of credential, with its tokens in (cached) and out, its share of the view's total and what it counted. */
function ModelRows({ rows, measure, total, nothing }: { rows: Row[]; measure: (r: Row) => number; total: number; nothing: string }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const groups = new Map<string, Row>();
  for (const r of rows) {
    const key = `${r.harnessId}/${r.model}/${r.credential}`;
    const g = groups.get(key);
    groups.set(
      key,
      g
        ? {
            ...g,
            calls: g.calls + r.calls,
            inputTokens: g.inputTokens + r.inputTokens,
            cachedTokens: g.cachedTokens + r.cachedTokens,
            outputTokens: g.outputTokens + r.outputTokens,
            costMicros: g.costMicros + r.costMicros,
            valueMicros: g.valueMicros + r.valueMicros,
            unpricedCalls: g.unpricedCalls + r.unpricedCalls,
            estimatedCalls: g.estimatedCalls + r.estimatedCalls,
          }
        : r,
    );
  }
  const sorted = [...groups.values()].sort((a, b) => measure(b) - measure(a) || a.model.localeCompare(b.model));
  if (sorted.length === 0) return <p className="text-[14px] text-muted">{nothing}</p>;
  const compact = (n: number) => format.number(n, COMPACT);
  return (
    <SpendingTable labelledBy="spending-usage-rows" head={[t("byModel.model"), t("byModel.tokens"), t("usage.share"), t("usage.counted")]}>
      {sorted.map((r) => {
        const share = total > 0 ? format.number(measure(r) / total, PERCENT) : t("usage.noShare");
        return (
          <tr key={`${r.harnessId}/${r.model}/${r.credential}`}>
            <th scope="row" className={`${cell} font-normal`}>
              {r.harnessName ? t("byModel.named", { harness: r.harnessName, model: r.model }) : r.model}
              <span className="block text-[12px] text-muted">{r.credential === "shared" ? t("usage.included") : t("usage.estimated")}</span>
              {r.unpricedCalls > 0 && <span className="block text-[12px] text-warning">{t("usage.unpriced", { count: r.unpricedCalls })}</span>}
            </th>
            <td className={cell}>
              {t("byModel.tokenValues", { input: compact(r.inputTokens), cached: compact(r.cachedTokens), output: compact(r.outputTokens) })}
            </td>
            <td className={cell}>{share}</td>
            <td className={cell}>{format.money.spend(r.costMicros)}</td>
          </tr>
        );
      })}
    </SpendingTable>
  );
}

type DayRow = Pick<Row, "day" | "inputTokens" | "outputTokens">;

/** By day, latest first: its tokens and `amount` (what it counted, or its value); a day no longer kept says so. */
export function DayRows<R extends DayRow>({
  days,
  rows,
  keptFrom,
  amount,
  amountHead,
}: {
  days: Day[];
  rows: R[];
  keptFrom: Day | null;
  amount: (r: R) => number;
  amountHead: string;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const sums = new Map<Day, { tokens: number; cost: number }>();
  for (const r of rows) {
    const s = sums.get(r.day) ?? { tokens: 0, cost: 0 };
    sums.set(r.day, { tokens: s.tokens + tokensOf(r), cost: s.cost + amount(r) });
  }
  return (
    <SpendingTable labelledBy="spending-usage-rows" head={[t("usage.day"), t("usage.tokens"), amountHead]}>
      {[...days].reverse().map((d) => {
        const s = sums.get(d);
        const kept = keptFrom !== null && d >= keptFrom;
        return (
          <tr key={d}>
            <th scope="row" className={`${cell} font-normal`}>
              {format.date(dayDate(d), WEEKDAY)}
            </th>
            {kept ? (
              <>
                <td className={cell}>{format.number(s?.tokens ?? 0, COMPACT)}</td>
                <td className={cell}>{format.money.spend(s?.cost ?? 0)}</td>
              </>
            ) : (
              <td colSpan={2} className={`${cell} text-muted`}>
                {t("chart.notKept")}
              </td>
            )}
          </tr>
        );
      })}
    </SpendingTable>
  );
}
