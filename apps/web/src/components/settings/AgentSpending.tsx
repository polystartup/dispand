import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { Choice } from "../spending/Choice.tsx";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import { SpendAmount, useResetDate } from "../spending/ThisMonth.tsx";

type Read = Awaited<ReturnType<typeof api.spending.agent>>;
type Period = "day" | "month";
type Other = Read["others"][number];

/**
 * An agent's Spending section, after what its Jobs may do: its budget (none, per day or per month)
 * with this period's spend, its limit per Job (the workspace default or its own), and the other
 * limits on the same work. A callout heads it while its budget is reached. A person's own Stem has
 * Stem's budget for each person, set on Settings › Spending, and no limit per Job. Managers change
 * it, saved apart from the agent's other fields; members read it as text.
 */
export function AgentSpending({ agentId, name }: { agentId: string; name: string }) {
  const { t } = useTranslation(["agents", "spending"]);
  const read = useQuery(orpc.spending.agent.queryOptions({ input: { agentId } }));
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";
  const [saved, setSaved] = useState(false);
  if (read.error)
    return (
      <p role="alert" className="text-[13px] text-danger">
        {t("spending.failed")}
      </p>
    );
  if (!read.data) return null;
  const stem = read.data.jobLimit === null;
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("spending.title")}</legend>
      {read.data.budget?.reached && <Reached name={name} budget={read.data.budget} />}
      {manages && !stem ? (
        // Saved values in its key: once saved, or changed elsewhere, the fields start again from them.
        <>
          <Fields
            key={JSON.stringify([read.data.budget?.cents, read.data.budget?.period, read.data.jobLimit])}
            agentId={agentId}
            read={read.data}
            onSaved={setSaved}
          />
          {/* Outside the keyed fields, which start again from what was saved. */}
          <p role="status" className="text-[13px] text-muted">
            {saved ? t("spending:workspace.saved") : ""}
          </p>
        </>
      ) : (
        <Values read={read.data} />
      )}
      {read.data.budget && <State budget={read.data.budget} />}
      {read.data.others.length > 0 && <Others others={read.data.others} />}
      {!manages && !stem && <p className="text-[13px] text-muted">{t("spending:workspace.managersChange")}</p>}
    </fieldset>
  );
}

/** "Mail triage reached its daily budget at 14:02", then what it holds, as the budget item counts it. */
function Reached({ name, budget }: { name: string; budget: NonNullable<Read["budget"]> }) {
  const { t } = useTranslation(["agents", "questions"]);
  const format = useFormat();
  const waiting = budget.waiting;
  const of = (kinds: (keyof NonNullable<typeof waiting>)[]) =>
    waiting ? kinds.filter((k) => waiting[k] > 0).map((k) => t(`questions:budget.count.${k}`, { count: waiting[k] })) : [];
  const paused = of(["jobs", "chats", "consults", "workflowRuns"]);
  const held = of(["pollItems", "tableChanges"]);
  return (
    <div role="status" className="rounded-xl bg-hover px-4 py-3 text-[14px]">
      <p className="font-medium">
        {budget.reachedAt
          ? t(`spending.reachedAt_${budget.period}`, { name, time: format.time(budget.reachedAt) })
          : t(`spending.reached_${budget.period}`, { name })}
      </p>
      {paused.length > 0 && <p>{t("questions:budget.body.paused", { list: format.list(paused) })}</p>}
      {held.length > 0 && <p>{t("questions:budget.body.waiting", { list: format.list(held) })}</p>}
    </div>
  );
}

/** What it spent this period against its budget, and when it resets: "$8.10 of $10 today · resets at midnight". */
function State({ budget }: { budget: NonNullable<Read["budget"]> }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const resetDate = useResetDate();
  const reset = budget.period === "day" ? t("spending.midnight") : resetDate(budget.resetsAt, Intl.DateTimeFormat().resolvedOptions().timeZone);
  return (
    <div className="text-[14px]">
      <p>
        {t(`spending.state_${budget.period}`, {
          spent: format.money.spend(budget.spend.estimatedMicros + budget.spend.subscriptionMicros),
          limit: format.money.limit(budget.limitMicros / 10_000),
          reset,
        })}
      </p>
      {budget.spend.subscriptionMicros > 0 && (
        <p className="text-[13px] text-muted">
          <SpendAmount spend={budget.spend} />
        </p>
      )}
    </div>
  );
}

/** "Also limited by:", then one line per limit on the same work. */
function Others({ others }: { others: Other[] }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const line = (o: Other) => {
    if (o.scope === "another") return t("spending.another");
    const values = {
      name: o.scope === "agent" || o.scope === "trigger" ? o.name : "",
      left: format.money.spend(o.leftMicros),
      limit: format.money.limit(o.limitMicros / 10_000),
    };
    const state = o.reached ? t("spending.otherReached", values) : t("spending.otherLeft", values);
    return `${t(`spending.other_${o.scope}_${o.period}`, values)}: ${state}`;
  };
  return (
    <div className="text-[14px]">
      <p className="text-[13px] font-medium text-muted">{t("spending.alsoLimited")}</p>
      <ul className="list-inside list-disc">
        {others.map((o, i) => (
          <li key={i}>{line(o)}</li>
        ))}
      </ul>
    </div>
  );
}

/** A member's reading: the budget and the limit per Job, as text. */
function Values({ read }: { read: Read }) {
  const { t } = useTranslation(["agents", "spending"]);
  const format = useFormat();
  const budget = read.budget
    ? t(`spending:workspace.stemValue_${read.budget.period}`, { amount: format.money.limit(read.budget.cents) })
    : t("spending:workspace.none");
  return (
    <dl className="space-y-2 text-[14px]">
      <div>
        <dt className="text-[13px] font-medium text-muted">{read.jobLimit === null ? t("spending:workspace.stem") : t("spending.budget")}</dt>
        <dd>{budget}</dd>
      </div>
      {read.jobLimit && (
        <div>
          <dt className="text-[13px] font-medium text-muted">{t("spending:workspace.jobLimit")}</dt>
          <dd>
            {read.jobLimit.cents === null
              ? t("spending.inherited", { amount: format.money.limit(read.jobLimit.workspaceCents) })
              : format.money.limit(read.jobLimit.cents)}
          </dd>
        </div>
      )}
    </dl>
  );
}

/** A manager's fields: the budget and the limit per Job, saved together with their own button. */
function Fields({ agentId, read, onSaved }: { agentId: string; read: Read; onSaved: (saved: boolean) => void }) {
  const { t, i18n } = useTranslation(["agents", "spending"]);
  const format = useFormat();
  const client = useQueryClient();
  const text = (cents: number) => amountText(cents, i18n.language);
  const jobLimit = read.jobLimit!;
  const [period, setPeriod] = useState<Period | "none">(read.budget?.period ?? "none");
  const [budget, setBudget] = useState(text(read.budget?.cents ?? 1000));
  const [own, setOwn] = useState(jobLimit.cents !== null);
  const [limit, setLimit] = useState(text(jobLimit.cents ?? jobLimit.workspaceCents));
  const cents = { budget: parseCents(budget), limit: parseCents(limit) };
  const valid = (period === "none" || cents.budget !== null) && (!own || (cents.limit !== null && cents.limit > 0));
  const save = useMutation({
    // Only what was changed, one after the other: each write lets held work go on with what it changed.
    mutationFn: async () => {
      const budgetNow = period === "none" ? null : { period, cents: cents.budget! };
      const budgetBefore = read.budget ? { period: read.budget.period, cents: read.budget.cents } : null;
      if (JSON.stringify(budgetNow) !== JSON.stringify(budgetBefore)) await api.spending.setBudget({ scope: "agent", agentId, budget: budgetNow });
      const limitNow = own ? cents.limit! : null;
      if (limitNow !== jobLimit.cents) await api.spending.setJobLimit({ scope: "agent", agentId, cents: limitNow });
    },
    onMutate: () => onSaved(false),
    onSuccess: () => onSaved(true),
    onSettled: () => client.invalidateQueries({ queryKey: orpc.spending.agent.key({ input: { agentId } }) }),
  });
  // Enter in an amount saves these, not the agent's other fields.
  const enter = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (valid) save.mutate();
  };
  return (
    <div className="space-y-3">
      <div>
        <p id={`budget-${agentId}`} className="text-[14px]">
          {t("spending.budget")}
        </p>
        <p className="mb-1.5 text-[12px] text-faint">{t("spending:workspace.budgetHint")}</p>
        <Choice<Period | "none">
          label={t("spending.budget")}
          value={period}
          options={[
            { value: "none", label: t("spending:workspace.none") },
            { value: "day", label: t("spending:workspace.perDay") },
            { value: "month", label: t("spending:workspace.perMonth") },
          ]}
          onChange={setPeriod}
        />
        {period !== "none" && (
          <MoneyInput aria-labelledby={`budget-${agentId}`} value={budget} onChange={setBudget} onKeyDown={enter} aria-invalid={cents.budget === null} />
        )}
      </div>
      <div>
        <p id={`limit-${agentId}`} className="text-[14px]">
          {t("spending:workspace.jobLimit")}
        </p>
        <p className="mb-1.5 text-[12px] text-faint">{t("spending:workspace.jobLimitHint")}</p>
        <Choice<"inherited" | "own">
          label={t("spending:workspace.jobLimit")}
          value={own ? "own" : "inherited"}
          options={[
            { value: "inherited", label: t("spending.inherited", { amount: format.money.limit(jobLimit.workspaceCents) }) },
            { value: "own", label: t("spending.own") },
          ]}
          onChange={(v) => setOwn(v === "own")}
        />
        {own && (
          <MoneyInput
            aria-labelledby={`limit-${agentId}`}
            value={limit}
            onChange={setLimit}
            onKeyDown={enter}
            aria-invalid={cents.limit === null || cents.limit === 0}
          />
        )}
      </div>
      {!valid && <p className="text-[13px] text-danger">{t("spending:workspace.invalidAmount", { max: format.money.limit(MAX_CENTS) })}</p>}
      <Button type="button" variant="outline" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
        {t("spending.save")}
      </Button>
      {save.error && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(save.error, t("spending.saveFailed"), ["FORBIDDEN", "BAD_REQUEST"])}
        </p>
      )}
    </div>
  );
}
