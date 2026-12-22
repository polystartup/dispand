import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { Choice } from "../components/spending/Choice.tsx";
import { daysOf, type Range, RANGES, rangeOf } from "../components/spending/days.ts";
import { type Enrollment, MyLimits, useEnrollmentName } from "../components/spending/MyLimits.tsx";
import { cell, SpendingSection, SpendingTable } from "../components/spending/Table.tsx";
import { UsageChart } from "../components/spending/UsageChart.tsx";
import { Coverage, DayRows, shortDay, slotOf, tokensOf } from "../components/spending/WorkspaceUsage.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { type api, orpc } from "../lib/api.ts";
import { useFormat } from "../lib/format.ts";

export const Route = createFileRoute("/_app/usage")({ component: YourUsage });

type Mine = Awaited<ReturnType<typeof api.spending.mine>>;
type Row = Mine["rows"][number];
type View = "limits" | "tokens" | "value";
type Provider = Enrollment["provider"];

const COMPACT: Intl.NumberFormatOptions = { notation: "compact", maximumFractionDigits: 1 };

/**
 * User › Your usage: the person's own Claude and ChatGPT subscriptions in this workspace. Limits
 * first (what is left of each window, as its runner last saw it), then the tokens their work here
 * used and its value at list price, which they don't pay and no budget counts. Its filters stay
 * as the view changes. Never anyone else's subscriptions.
 */
function YourUsage() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const name = useEnrollmentName();
  const [view, setView] = useState<View>("limits");
  const [provider, setProvider] = useState<"all" | Provider>("all");
  const [enrollment, setEnrollment] = useState("all");
  const [range, setRange] = useState<Range>("month");
  const zone = useQuery(orpc.spending.workspace.queryOptions());
  const asked = zone.data && rangeOf(range, zone.data.timeZone);
  const read = useQuery({ ...orpc.spending.mine.queryOptions({ input: asked! }), enabled: asked !== undefined, placeholderData: keepPreviousData });
  const mine = read.data;
  const enrollments = mine?.enrollments ?? [];
  const providers = [...new Set(enrollments.map((e) => e.provider))].sort((a, b) => a.localeCompare(b));
  // A choice whose option is gone from this range's answer falls back to all, in the control too.
  const chosen = providers.includes(provider as Provider) ? provider : "all";
  const ofProvider = enrollments.filter((e) => chosen === "all" || e.provider === chosen);
  const picked = ofProvider.some((e) => e.enrollmentId === enrollment) ? enrollment : "all";
  const shown = ofProvider.filter((e) => picked === "all" || e.enrollmentId === picked);
  const ids = new Set(shown.map((e) => e.enrollmentId));
  const rows = (mine?.rows ?? []).filter((r) => ids.has(r.enrollmentId));

  return (
    <>
      <PageHeader title={t("mine.title")} subtitle={t("mine.subtitle")} />
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <Choice<View>
          label={t("usage.view")}
          value={view}
          options={[
            { value: "limits", label: t("mine.limits") },
            { value: "tokens", label: t("usage.tokens") },
            { value: "value", label: t("usage.costs") },
          ]}
          onChange={setView}
        />
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Select value={chosen} onValueChange={(v) => setProvider(v as typeof provider)}>
            <SelectTrigger aria-label={t("usage.providerFilter")} className="w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("usage.allProviders")}</SelectItem>
              {providers.map((p) => (
                <SelectItem key={p} value={p}>
                  {t(`usage.provider.${p}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={picked} onValueChange={setEnrollment}>
            <SelectTrigger aria-label={t("mine.subscription")} className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("mine.allSubscriptions")}</SelectItem>
              {ofProvider.map((e) => (
                <SelectItem key={e.enrollmentId} value={e.enrollmentId}>
                  {name(e)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {view !== "limits" && (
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
          )}
        </div>
      </div>
      {(read.isError || zone.isError) && !mine ? (
        <p role="alert" className="text-[14px] text-danger">
          {t("mine.failed")}
        </p>
      ) : !mine ? (
        <p className="text-[14px] text-muted">{t("usage.reading")}</p>
      ) : view === "limits" ? (
        <>
          {(enrollments.every((e) => !e.live) || shown.some((e) => e.live)) && <MyLimits enrollments={shown.filter((e) => e.live)} />}
          {shown.some((e) => !e.live) && <p className="mt-4 text-[13px] text-muted">{t("mine.removedNote")}</p>}
        </>
      ) : (
        <MyHistory mine={mine} rows={rows} view={view} format={format} />
      )}
    </>
  );
}

/** Tokens or value over the range: the total, a chart by provider and day, then rows by subscription and model, or by day. */
function MyHistory({ mine, rows, view, format }: { mine: Mine; rows: Row[]; view: "tokens" | "value"; format: ReturnType<typeof useFormat> }) {
  const { t } = useTranslation("spending");
  const name = useEnrollmentName();
  const [group, setGroup] = useState<"model" | "day">("model");
  const measure = (r: Row) => (view === "tokens" ? tokensOf(r) : r.valueMicros);
  const shown = (n: number) => (view === "tokens" ? format.number(n, COMPACT) : format.money.spend(n));
  const total = rows.reduce((n, r) => n + measure(r), 0);
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(`${r.day}/${slotOf(r.provider)}`, (byDay.get(`${r.day}/${slotOf(r.provider)}`) ?? 0) + measure(r));
  const series = [...new Set(rows.map((r) => r.provider))]
    .sort((a, b) => a.localeCompare(b))
    .map((p) => ({ key: String(slotOf(p)), slot: slotOf(p), label: t(`usage.provider.${p}`) }));
  const enrollment = new Map(mine.enrollments.map((e) => [e.enrollmentId, e]));
  const groups = new Map<string, Row>();
  for (const r of rows) {
    const key = `${r.enrollmentId}/${r.model}`;
    const g = groups.get(key);
    groups.set(
      key,
      g
        ? {
            ...g,
            inputTokens: g.inputTokens + r.inputTokens,
            cachedTokens: g.cachedTokens + r.cachedTokens,
            outputTokens: g.outputTokens + r.outputTokens,
            valueMicros: g.valueMicros + r.valueMicros,
            unpricedCalls: g.unpricedCalls + r.unpricedCalls,
          }
        : r,
    );
  }
  const compact = (n: number) => format.number(n, COMPACT);
  return (
    <SpendingSection id="mine-history" title={view === "tokens" ? t("mine.tokensTitle") : t("mine.valueTitle")}>
      <p className="text-[20px] font-medium">
        {view === "tokens" ? t("usage.tokensTotal", { total: shown(total) }) : t("mine.valueTotal", { total: shown(total) })}
      </p>
      <p className="mb-3 text-[13px] text-muted">{view === "tokens" ? t("mine.tokensNote") : t("mine.valueNote")}</p>
      <Coverage from={mine.from} keptFrom={mine.keptFrom} />
      <UsageChart
        label={t("usage.chart", { from: shortDay(format, mine.from), to: shortDay(format, mine.to) })}
        days={daysOf(mine.from, mine.to)}
        series={series}
        value={(d, key) => byDay.get(`${d}/${key}`) ?? 0}
        keptFrom={mine.keptFrom}
        format={shown}
      />
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 id="spending-usage-rows" className="text-[15px] font-medium">
          {view === "tokens" ? t("usage.tokenBreakdown") : t("mine.valueBreakdown")}
        </h3>
        <Choice<"model" | "day">
          label={t("usage.groupBy")}
          value={group}
          options={[
            { value: "model", label: t("usage.byModel") },
            { value: "day", label: t("usage.byDay") },
          ]}
          onChange={setGroup}
        />
      </div>
      {group === "day" ? (
        <DayRows days={daysOf(mine.from, mine.to)} rows={rows} keptFrom={mine.keptFrom} amount={(r) => r.valueMicros} amountHead={t("mine.value")} />
      ) : groups.size === 0 ? (
        <p className="text-[14px] text-muted">{t("usage.nothing")}</p>
      ) : (
        <SpendingTable labelledBy="spending-usage-rows" head={[t("mine.subscriptionModel"), t("byModel.tokens"), t("mine.value")]}>
          {[...groups.values()]
            .sort((a, b) => measure(b) - measure(a) || a.model.localeCompare(b.model))
            .map((r) => {
              const e = enrollment.get(r.enrollmentId);
              return (
                <tr key={`${r.enrollmentId}/${r.model}`}>
                  <th scope="row" className={`${cell} font-normal`}>
                    {e ? t("byModel.named", { harness: name(e), model: r.model }) : r.model}
                    {r.unpricedCalls > 0 && <span className="block text-[12px] text-warning">{t("usage.unpriced", { count: r.unpricedCalls })}</span>}
                  </th>
                  <td className={cell}>
                    {t("byModel.tokenValues", { input: compact(r.inputTokens), cached: compact(r.cachedTokens), output: compact(r.outputTokens) })}
                  </td>
                  <td className={cell}>{format.money.spend(r.valueMicros)}</td>
                </tr>
              );
            })}
        </SpendingTable>
      )}
    </SpendingSection>
  );
}
