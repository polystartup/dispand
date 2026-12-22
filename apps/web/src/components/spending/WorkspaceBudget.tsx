import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { BudgetEditor, type useEditing } from "./BudgetEditor.tsx";
import type { MonthReads } from "./BudgetTables.tsx";
import { ByModel } from "./Breakdowns.tsx";
import { useResetDate, type WorkspaceSpending } from "./ThisMonth.tsx";

type Prices = Awaited<ReturnType<typeof api.spending.prices>>;

/** The workspace budget's key among the page's editors. */
export const WORKSPACE_KEY = "workspace";

/**
 * Workspace budget: the percent of this month's budget used and the dollars left, what it counted
 * by kind (estimated API cost apart from subscription use at list price), and the month's tokens,
 * which open to each harness and model. No budget, a $0 budget and a reached one each say so in words.
 */
export function WorkspaceBudget({
  spending,
  month,
  prices,
  manages,
  edit,
}: {
  spending: WorkspaceSpending;
  month: MonthReads | undefined;
  prices: Prices;
  manages: boolean;
  edit: ReturnType<typeof useEditing>;
}) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const resetDate = useResetDate();
  const tokensId = useId();
  const [tokensOpen, setTokensOpen] = useState(false);
  const { month: m, timeZone } = spending;
  const date = resetDate(m.end, timeZone);
  const monthName = format.date(m.start, { month: "long", year: "numeric", timeZone });
  const percent = m.limitMicros ? Math.round((m.spentMicros / m.limitMicros) * 100) : null;
  const tokens = month?.byModel.reduce((a, r) => ({ input: a.input + r.inputTokens, cached: a.cached + r.cachedTokens, output: a.output + r.outputTokens }), {
    input: 0,
    cached: 0,
    output: 0,
  });
  const compact = (n: number) => format.number(n, { notation: "compact", maximumFractionDigits: 1 });
  const mode = edit.mode(WORKSPACE_KEY);
  return (
    <section aria-labelledby="spending-month" className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="spending-month" className="text-[17px] font-medium tracking-tight">
            {t("summary.title")}
          </h2>
          <p className="text-[13px] text-muted first-letter:uppercase">
            {monthName}
            {m.since && ` · ${t("month.since", { date: format.date(m.since, { day: "numeric", month: "long", timeZone }) })}`}
          </p>
        </div>
        {manages && (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            {spending.budget && m.limitMicros !== null && (
              <Button variant="secondary" className="w-full sm:w-auto" aria-expanded={mode === "topUp"} onClick={edit.open(WORKSPACE_KEY, "topUp")}>
                {t("summary.topUp")}
              </Button>
            )}
            <Button className="w-full sm:w-auto" aria-expanded={mode === "recurring"} onClick={edit.open(WORKSPACE_KEY, "recurring")}>
              {spending.budget ? t("summary.edit") : t("summary.set")}
            </Button>
          </div>
        )}
      </div>
      {mode && (
        <BudgetEditor subject={{ scope: "workspace" }} name={t("budgets.workspace")} mode={mode} timeZone={timeZone} monthEnd={m.end} onClose={edit.close} />
      )}
      {m.limitMicros === null ? (
        <>
          <p className="mt-3 text-[20px] font-medium">{t("summary.noBudget")}</p>
          <p className="text-[13px] text-muted">{t("month.noBudget")}</p>
        </>
      ) : m.limitMicros === 0 ? (
        <>
          <p className="mt-3 text-[20px] font-medium">{t("summary.zero")}</p>
          <p className="text-[13px] text-muted">{t("summary.zeroText")}</p>
        </>
      ) : (
        <>
          <p className="mt-3 flex flex-wrap items-baseline gap-x-2">
            <span className="text-[24px] font-medium">{t("summary.used", { percent: format.number(percent!) })}</span>
            <span className="text-[15px] text-muted">
              {t("summary.of", { spent: format.money.spend(m.spentMicros), limit: format.money.spend(m.limitMicros) })}
            </span>
          </p>
          {/* The words carry the state; the bar only repeats it. The same node across reads: a new total moves it from the last one. */}
          <div aria-hidden="true" data-slot="spending-bar" className="mt-2 h-1.5 overflow-hidden rounded-full bg-active">
            <div
              data-slot="spending-fill"
              className={cn(
                "h-full transition-[width] duration-[335ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
                m.reached ? "bg-danger" : "bg-primary",
              )}
              style={{ width: `${Math.min(100, percent!)}%` }}
            />
          </div>
          <p className={cn("mt-1 text-[14px]", m.reached ? "text-danger" : "font-medium")}>
            {m.reached ? t("month.reached", { date }) : t("month.left", { left: format.money.spend(m.leftMicros ?? 0), date })}
          </p>
        </>
      )}
      {m.spentMicros === 0 ? (
        <p className="mt-3 text-[14px]">{t("month.nothing")}</p>
      ) : (
        // Two kinds, labelled apart and never summed here: what a bill may charge, and what plans include.
        <dl className="mt-3 grid gap-3 text-[14px] sm:grid-cols-2">
          <div>
            <dt className="text-[13px] text-muted">{t("summary.estimated")}</dt>
            <dd className="font-medium">{format.money.spend(m.estimatedMicros)}</dd>
            <dd className="text-[12px] text-faint">{t("counted")}</dd>
          </div>
          <div>
            <dt className="text-[13px] text-muted">{t("summary.included")}</dt>
            <dd className="font-medium">{format.money.spend(m.subscriptionMicros)}</dd>
            <dd className="text-[12px] text-faint">{t("summary.includedText")}</dd>
          </div>
        </dl>
      )}
      {tokens && month && month.byModel.length > 0 && (
        <div className="mt-3">
          <button
            type="button"
            aria-expanded={tokensOpen}
            aria-controls={tokensId}
            onClick={() => setTokensOpen(!tokensOpen)}
            className="inline-flex min-h-11 w-full items-center gap-1 text-left text-[14px]"
          >
            <ChevronRight size={14} aria-hidden className={tokensOpen ? "rotate-90 transition" : "transition"} />
            <span className="font-medium">{t("summary.tokens", { total: compact(tokens.input + tokens.output) })}</span>
            <span className="text-muted">
              {" · "}
              {t("summary.tokenSplit", { input: compact(tokens.input), cached: compact(tokens.cached), output: compact(tokens.output) })}
            </span>
          </button>
          <div id={tokensId} hidden={!tokensOpen}>
            {tokensOpen && <ByModel byModel={month.byModel} prices={prices} />}
          </div>
        </div>
      )}
    </section>
  );
}
