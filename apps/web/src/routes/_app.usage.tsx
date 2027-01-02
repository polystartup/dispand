import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../components/Placeholder.tsx";
import { Choice } from "../components/spending/Choice.tsx";
import { daysOf, type Range, RANGES, rangeOf } from "../components/spending/days.ts";
import { type Enrollment, MyLimits, useEnrollmentName } from "../components/spending/MyLimits.tsx";
import { cell, SpendingSection, SpendingTable } from "../components/spending/Table.tsx";
import { DayRows, type Group, slotOf, tokensOf, UsageTrend } from "../components/spending/WorkspaceUsage.tsx";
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
 * User › Your usage: the person's own Claude and ChatGPT subscriptions and Private harnesses in this workspace. Limits
 * first (what is left of each subscription's window, as its runner last saw it), then the tokens their work here
 * used and its value, which no budget counts. Its filters stay as the view changes. Never anyone else's.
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
  // Each subscription, then each Private harness, as the filter lists them.
  const sources = [
    ...enrollments.map((e) => ({ id: e.enrollmentId, provider: e.provider, label: name(e) })),
    ...(mine?.keys ?? []).map((k) => ({ id: k.harnessId, provider: k.provider, label: k.name ?? t("mine.removedHarness") })),
  ];
  // A harness's provider as each call recorded it too: a key whose provider changed keeps its earlier calls under theirs.
  const providers = [...new Set([...sources.map((e) => e.provider), ...(mine?.rows ?? []).map((r) => r.provider)])].sort((a, b) => a.localeCompare(b));
  // A choice whose option is gone from this range's answer falls back to all, in the control too.
  const chosen = providers.includes(provider as Provider) ? provider : "all";
  const ofProvider = sources.filter((e) => chosen === "all" || e.provider === chosen || mine?.rows.some((r) => r.harnessId === e.id && r.provider === chosen));
  const picked = ofProvider.some((e) => e.id === enrollment) ? enrollment : "all";
  const ids = new Set(ofProvider.filter((e) => picked === "all" || e.id === picked).map((e) => e.id));
  const shown = enrollments.filter((e) => ids.has(e.enrollmentId));
  const rows = (mine?.rows ?? []).filter((r) => ids.has(r.enrollmentId ?? r.harnessId ?? "") && (chosen === "all" || r.provider === chosen));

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
                <SelectItem key={e.id} value={e.id}>
                  {e.label}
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
          {mine.keys.some((k) => ids.has(k.harnessId)) && <p className="mt-4 text-[13px] text-muted">{t("mine.harnessesNote")}</p>}
        </>
      ) : (
        <MyHistory mine={mine} rows={rows} labels={new Map(sources.map((e) => [e.id, e.label]))} view={view} format={format} />
      )}
    </>
  );
}

/** Tokens or value over the range: the total, a chart by provider and day, then rows by subscription or harness and model, or by day. */
function MyHistory({
  mine,
  rows,
  labels,
  view,
  format,
}: {
  mine: Mine;
  rows: Row[];
  labels: Map<string, string>;
  view: "tokens" | "value";
  format: ReturnType<typeof useFormat>;
}) {
  const { t } = useTranslation("spending");
  const [group, setGroup] = useState<Group>("model");
  const measure = (r: Row) => (view === "tokens" ? tokensOf(r) : r.valueMicros);
  const shown = (n: number) => (view === "tokens" ? format.number(n, COMPACT) : format.money.spend(n));
  const total = rows.reduce((n, r) => n + measure(r), 0);
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(`${r.day}/${slotOf(r.provider)}`, (byDay.get(`${r.day}/${slotOf(r.provider)}`) ?? 0) + measure(r));
  const series = [...new Set(rows.map((r) => r.provider))]
    .sort((a, b) => a.localeCompare(b))
    .map((p) => ({ key: String(slotOf(p)), slot: slotOf(p), label: t(`usage.provider.${p}`) }));
  const sourceOf = (r: Row) => `${r.enrollmentId ?? r.harnessId ?? ""}/${r.provider}`;
  const groups = new Map<string, Row>();
  for (const r of rows) {
    const key = `${sourceOf(r)}/${r.model}`;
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
      <UsageTrend
        from={mine.from}
        to={mine.to}
        keptFrom={mine.keptFrom}
        series={series}
        byDay={byDay}
        shown={shown}
        heading={view === "tokens" ? t("usage.tokenBreakdown") : t("mine.valueBreakdown")}
        group={group}
        onGroup={setGroup}
      />
      {group === "day" ? (
        <DayRows days={daysOf(mine.from, mine.to)} rows={rows} keptFrom={mine.keptFrom} amount={(r) => r.valueMicros} amountHead={t("mine.value")} />
      ) : groups.size === 0 ? (
        <p className="text-[14px] text-muted">{t("usage.nothing")}</p>
      ) : (
        <SpendingTable labelledBy="spending-usage-rows" head={[t("mine.subscriptionModel"), t("byModel.tokens"), t("mine.value")]}>
          {[...groups.values()]
            .sort((a, b) => measure(b) - measure(a) || a.model.localeCompare(b.model))
            .map((r) => {
              const label = labels.get(r.enrollmentId ?? r.harnessId ?? "");
              return (
                <tr key={`${sourceOf(r)}/${r.model}`}>
                  <th scope="row" className={`${cell} font-normal`}>
                    {label ? t("byModel.named", { harness: label, model: r.model }) : r.model}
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
