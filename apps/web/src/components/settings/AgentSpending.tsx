import { useMutation, useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { SaveButton } from "@/components/ui/save";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { refused } from "../../lib/run-watch.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { managesWorkspace } from "../../lib/roles.ts";
import { Choice } from "../spending/Choice.tsx";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import { SpendAmount, useResetDate } from "../spending/ThisMonth.tsx";
import type { Outcome } from "../spending/ThisWorkspace.tsx";
import { SeeWhatWaits, type WaitsSubject } from "../spending/WhatWaits.tsx";

type AgentRead = Awaited<ReturnType<typeof api.spending.agent>>;
/** An agent's or a trigger's limits, as `spending.agent` and `spending.trigger` read them: a trigger's limit per Job inherits its agent's. */
type Read = Omit<AgentRead, "jobLimit"> & { jobLimit: (NonNullable<AgentRead["jobLimit"]> & { agentCents?: number | null }) | null };
type Period = "day" | "month";
type Other = Read["others"][number];

/** Whose limits: an agent's, or one of its triggers' (a schedule waits, then fires once). */
export type SpendingSubject = { scope: "agent"; agentId: string } | { scope: "trigger"; triggerId: string; schedule: boolean };

const idOf = (s: SpendingSubject) => (s.scope === "agent" ? s.agentId : s.triggerId);

/**
 * An agent's Spending section, after what its Jobs may do: its budget (none, per day or per month)
 * with this period's spend, its limit per Job (the workspace default or its own), and the other
 * limits on the same work. A callout heads it while its budget is reached. Managers change
 * it, saved apart from the agent's other fields; members read it as text.
 */
export function AgentSpending({ agentId, name }: { agentId: string; name: string }) {
  return <SpendingLimits subject={{ scope: "agent", agentId }} name={name} />;
}

/** An agent's or a trigger's Spending section (`AgentSpending`); a trigger's says its fields apply at once, to Jobs already running. */
export function SpendingLimits({ subject, name }: { subject: SpendingSubject; name: string }) {
  const { t } = useTranslation(["agents", "spending"]);
  const read = useQuery<Read>(
    subject.scope === "agent"
      ? orpc.spending.agent.queryOptions({ input: { agentId: subject.agentId } })
      : orpc.spending.trigger.queryOptions({ input: { triggerId: subject.triggerId } }),
  );
  const { current } = useWorkspaces();
  const manages = managesWorkspace(current?.role);
  const [outcome, setOutcome] = useState<Outcome>(null);
  if (refused(read.error) || (read.error && !read.data))
    return (
      <p role="alert" className="text-[13px] text-danger">
        {t("spending.failed")}
      </p>
    );
  if (!read.data) return null;
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("spending.title")}</legend>
      {subject.scope === "trigger" && <p className="text-[12px] text-faint">{t("spending.atOnce")}</p>}
      {read.data.budget?.reached && (
        <Reached
          name={name}
          budget={read.data.budget}
          manages={manages}
          waits={subject.scope === "agent" ? subject : { scope: "trigger", triggerId: subject.triggerId }}
        />
      )}
      {manages ? (
        // Saved values in its key: once saved, or changed elsewhere, the fields start again from them.
        <>
          <Fields
            key={JSON.stringify([read.data.budget?.cents, read.data.budget?.period, read.data.jobLimit])}
            subject={subject}
            name={name}
            read={read.data}
            onOutcome={setOutcome}
          />
          {/* Outside the keyed fields, which start again from what was saved, a part of it too. */}
          <p role="status" className="text-[13px] text-muted">
            {outcome?.saved ? t("spending:workspace.saved") : ""}
          </p>
          {outcome?.error && (
            <p role="alert" className="text-[13px] text-danger">
              {outcome.error}
            </p>
          )}
        </>
      ) : (
        <Values read={read.data} />
      )}
      {read.data.setBy && <SetBy setBy={read.data.setBy} />}
      {read.data.budget && <State budget={read.data.budget} />}
      {read.data.others.length > 0 && <Others others={read.data.others} />}
      {!manages && <p className="text-[13px] text-muted">{t("spending:workspace.managersChange")}</p>}
    </fieldset>
  );
}

/** To a private agent's owner, who set each of its limits, while they are in the workspace. */
function SetBy({ setBy }: { setBy: NonNullable<Read["setBy"]> }) {
  const { t } = useTranslation("agents");
  return (["budget", "jobLimit"] as const).map(
    (limit) =>
      setBy[limit] && (
        <p key={limit} className="text-[13px] text-muted">
          {t(`spending.setBy_${limit}`, { person: setBy[limit] })}
        </p>
      ),
  );
}

/** "Mail triage reached its daily budget at 14:02" (or, its period not spent, has too little left for the next call), then what it holds, as the budget item counts it, and "See what waits". */
function Reached({ name, budget, manages, waits }: { name: string; budget: NonNullable<Read["budget"]>; manages: boolean; waits: WaitsSubject }) {
  const { t } = useTranslation(["agents", "questions"]);
  const format = useFormat();
  const waiting = budget.waiting;
  const of = (kinds: (keyof NonNullable<typeof waiting>)[]) =>
    waiting ? kinds.filter((k) => waiting[k] > 0).map((k) => t(`questions:budget.count.${k}`, { count: waiting[k] })) : [];
  const paused = of(["jobs", "chats", "consults", "workflowRuns"]);
  const held = of(["pollItems", "tableChanges"]);
  // Held with its period not spent: only the next call's worst case doesn't fit what is left.
  const kind = budget.spend.estimatedMicros + budget.spend.subscriptionMicros < budget.limitMicros ? "short" : "reached";
  const title = budget.reachedAt
    ? t(`spending.${kind}At_${budget.period}`, { name, time: format.time(budget.reachedAt) })
    : t(`spending.${kind}_${budget.period}`, { name });
  return (
    <div className="rounded-xl bg-hover px-4 py-3 text-[14px]">
      <div role="status">
        <p className="font-medium">{title}</p>
        {paused.length > 0 && <p>{t("questions:budget.body.paused", { list: format.list(paused) })}</p>}
        {held.length > 0 && <p>{t("questions:budget.body.waiting", { list: format.list(held) })}</p>}
      </div>
      <SeeWhatWaits budgets={[{ subject: waits, period: budget.period, about: title }]} manages={manages} className="mt-2 w-full sm:w-auto" />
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
    const values = {
      name: o.scope === "agent" || o.scope === "trigger" ? o.name : "",
      left: format.money.spend(o.leftMicros),
      limit: format.money.limit(o.limitMicros / 10_000),
    };
    const state = o.reached ? t("spending.otherReached", values) : t("spending.otherLeft", values);
    return t("spending.otherLine", { name: t(`spending.other_${o.scope}_${o.period}`, values), state });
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
  const inheritedText = useInheritedText();
  const format = useFormat();
  const budget = read.budget
    ? t(`spending:workspace.budgetValue_${read.budget.period}`, { amount: format.money.limit(read.budget.cents) })
    : t("spending:workspace.none");
  return (
    <dl className="space-y-2 text-[14px]">
      <div>
        <dt className="text-[13px] font-medium text-muted">{t("spending.budget")}</dt>
        <dd>{budget}</dd>
      </div>
      {read.jobLimit && (
        <div>
          <dt className="text-[13px] font-medium text-muted">{t("spending:workspace.jobLimit")}</dt>
          <dd>{read.jobLimit.cents === null ? inheritedText(read.jobLimit) : format.money.limit(read.jobLimit.cents)}</dd>
        </div>
      )}
    </dl>
  );
}

/** A manager's fields: the budget and the limit per Job, saved together with their own button. */
function Fields({ subject, name, read, onOutcome }: { subject: SpendingSubject; name: string; read: Read; onOutcome: (outcome: Outcome) => void }) {
  const id = idOf(subject);
  const { t, i18n } = useTranslation(["agents", "spending"]);
  const format = useFormat();
  const resetDate = useResetDate();
  const inheritedText = useInheritedText();
  const text = (cents: number) => amountText(cents, i18n.language);
  // None on a chat trigger: chats have no limit per Job.
  const jobLimit = read.jobLimit;
  const [period, setPeriod] = useState<Period | "none">(read.budget?.period ?? "none");
  const [budget, setBudget] = useState(text(read.budget?.cents ?? 1000));
  const [own, setOwn] = useState(!!jobLimit && jobLimit.cents !== null);
  const [limit, setLimit] = useState(text(jobLimit?.cents ?? jobLimit?.agentCents ?? jobLimit?.workspaceCents ?? 500));
  const cents = { budget: parseCents(budget), limit: parseCents(limit) };
  const valid = (period === "none" || cents.budget !== null) && (!own || cents.limit !== null);
  const budgetNow = period === "none" ? null : { period, cents: cents.budget! };
  const budgetBefore = read.budget ? { period: read.budget.period, cents: read.budget.cents } : null;
  const limitNow = own ? cents.limit! : null;
  const changed = { budget: JSON.stringify(budgetNow) !== JSON.stringify(budgetBefore), limit: !!jobLimit && limitNow !== jobLimit.cents };
  const save = useMutation({
    // Keyed as its last write, which reads its limits and the trigger list's "Waiting for a budget" again once both are done: a read
    // between them would remount the form (its saved budget is its key) while it still saves.
    mutationKey: orpc.spending.setJobLimit.mutationKey(),
    // Only what was changed, one after the other: each write lets held work go on with what it changed.
    mutationFn: async () => {
      if (changed.budget)
        await api.spending.setBudget(
          subject.scope === "agent" ? { scope: "agent", agentId: id, budget: budgetNow } : { scope: "trigger", triggerId: id, budget: budgetNow },
        );
      if (changed.limit)
        await api.spending.setJobLimit(
          subject.scope === "agent" ? { scope: "agent", agentId: id, cents: limitNow } : { scope: "trigger", triggerId: id, cents: limitNow },
        );
    },
    onMutate: () => onOutcome(null),
    onSuccess: () => onOutcome({ saved: true }),
    onError: (error) => onOutcome({ error: refusal(error, t("spending.saveFailed"), ["FORBIDDEN", "BAD_REQUEST"]) }),
  });
  // Nothing to save once a part of it was: the fields started again from it, so a press would say "Saved." of nothing.
  const ready = valid && (changed.budget || changed.limit) && !save.isPending;
  // Lowered below what it spent this period: its work pauses as soon as it is saved, and no item goes out.
  const spent = read.budget ? read.budget.spend.estimatedMicros + read.budget.spend.subscriptionMicros : 0;
  const lowered =
    read.budget && period === read.budget.period && cents.budget !== null && cents.budget * 10_000 < spent
      ? t(`spending.lowered_${period}`, {
          name,
          spent: format.money.spend(spent),
          limit: format.money.limit(cents.budget),
          date: resetDate(read.budget.resetsAt, Intl.DateTimeFormat().resolvedOptions().timeZone),
        })
      : null;
  // Enter in an amount saves these, not the agent's other fields.
  const enter = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (ready) save.mutate();
  };
  return (
    // Changed but not applied: a form around it (a trigger's sheet) refuses its own Save, and says so.
    <div className="space-y-3" data-unsaved={changed.budget || changed.limit ? "budget" : undefined}>
      <div>
        <p id={`budget-${id}`} className="text-[14px]">
          {t("spending.budget")}
        </p>
        <p className="mb-1.5 text-[12px] text-faint">
          {subject.scope === "trigger" && subject.schedule ? t("spending.scheduleHint") : t("spending:workspace.budgetHint")}
        </p>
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
          <MoneyInput aria-labelledby={`budget-${id}`} value={budget} onChange={setBudget} onKeyDown={enter} aria-invalid={cents.budget === null} />
        )}
        {lowered && <p className="mt-1.5 text-[13px] text-fg">{lowered}</p>}
      </div>
      {jobLimit && (
        <div>
          <p id={`limit-${id}`} className="text-[14px]">
            {t("spending:workspace.jobLimit")}
          </p>
          <p className="mb-1.5 text-[12px] text-faint">{t("spending:workspace.jobLimitHint")}</p>
          <Choice<"inherited" | "own">
            label={t("spending:workspace.jobLimit")}
            value={own ? "own" : "inherited"}
            options={[
              { value: "inherited", label: inheritedText(jobLimit) },
              { value: "own", label: t("spending.own") },
            ]}
            onChange={(v) => setOwn(v === "own")}
          />
          {own && <MoneyInput aria-labelledby={`limit-${id}`} value={limit} onChange={setLimit} onKeyDown={enter} aria-invalid={cents.limit === null} />}
        </div>
      )}
      {!valid && <p className="text-[13px] text-danger">{t("spending:workspace.invalidAmount", { max: format.money.limit(MAX_CENTS) })}</p>}
      <SaveButton type="button" pending={save.isPending} variant="outline" disabled={!ready} onClick={() => save.mutate()}>
        {t("spending.save")}
      </SaveButton>
    </div>
  );
}

/** An inherited limit per Job: the workspace's, or, on a trigger, its agent's ("Agent's limit ($5, the workspace default)"). */
function useInheritedText() {
  const { t } = useTranslation("agents");
  const format = useFormat();
  return (jobLimit: NonNullable<Read["jobLimit"]>) => {
    if (jobLimit.agentCents === undefined) return t("spending.inherited", { amount: format.money.limit(jobLimit.workspaceCents) });
    return jobLimit.agentCents === null
      ? t("spending.agentDefault", { amount: format.money.limit(jobLimit.workspaceCents) })
      : t("spending.agentLimit", { amount: format.money.limit(jobLimit.agentCents) });
  };
}

/** Whether a stored message is the scheduler's "waiting for a budget", which names the budget that holds the item (`spending/waits.ts`). */
export const waitsForBudget = (message: string | undefined) => !!message?.includes('"spending.waitingAt.');
