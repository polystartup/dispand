import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { BudgetEditor, type useEditing } from "./BudgetEditor.tsx";
import { type Spend, SpendAmount, useResetDate } from "./ThisMonth.tsx";
import { cell, SpendingSection, SpendingTable } from "./Table.tsx";
import { SeeWhatWaits, waitsSubject } from "./WhatWaits.tsx";

/** This month's reads, as `spending.month` gives them. */
export type MonthReads = Awaited<ReturnType<typeof api.spending.month>>;
type BudgetRow = MonthReads["budgets"][number];
type JobLimitRow = MonthReads["jobLimits"][number];
type Edit = ReturnType<typeof useEditing>;

const NONE: Spend = { estimatedMicros: 0, subscriptionMicros: 0 };
const spentOf = (s: Spend) => s.estimatedMicros + s.subscriptionMicros;

/** A trigger as a table names it: "New invoice, a trigger of Invoice clerk", or "Old mail (Deleted)" once it is gone. */
function useTriggerName() {
  const { t } = useTranslation("spending");
  return (row: { name: string; deleted: boolean; agentName: string | null }) =>
    row.deleted || row.agentName === null ? t("deleted", { name: row.name }) : t("triggerOf", { name: row.name, agent: row.agentName });
}

/** A budget row's key among the page's editors, and its subject. */
const keyOf = (row: BudgetRow) => (row.scope === "agent" ? `agent:${row.agentId}` : row.scope === "trigger" ? `trigger:${row.triggerId}` : "workspace");
const subjectOf = (row: BudgetRow) => waitsSubject(row.scope, row.scope === "agent" ? row.agentId : row.scope === "trigger" ? row.triggerId : null);
/** A deleted trigger's budget holds its Jobs until its reset, and nobody changes it. */
const editable = (row: BudgetRow) => !(row.scope === "trigger" && row.deleted);

/** When a budget resets, in words: "midnight", "midnight (Europe/Paris)", "January 1". */
function useReset(timeZone: string) {
  const { t } = useTranslation("spending");
  const resetDate = useResetDate();
  return (row: { period: "day" | "month"; resetsAt: Date }) =>
    row.period === "month"
      ? t("budgets.on", { date: resetDate(row.resetsAt, timeZone) })
      : timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone
        ? t("budgets.midnight")
        : t("budgets.midnightZoned", { zone: timeZone });
}

/** A budget's state in words: under it, reached at a time (a day's today, a month's on a day of it), or too short for the next call. */
function useBudgetState(timeZone: string) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const reset = useReset(timeZone);
  return (row: BudgetRow) => {
    if (row.limitMicros === null) return "";
    if (!row.reached) return t("budgets.under", { reset: reset(row) });
    // Held with its period not spent: only the next call's worst case doesn't fit what is left.
    const kind = spentOf(row.spend) < row.limitMicros ? "short" : "reached";
    if (!row.reachedAt) return t(`budgets.${kind}`, { reset: reset(row) });
    const time =
      row.period === "day" ? format.time(row.reachedAt) : format.dateTime(row.reachedAt, { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
    return t(`budgets.${kind}At`, { time, reset: reset(row) });
  };
}

/** "$3 of $3 today", "$14 of $20 this month". */
function useOfLimit() {
  const { t } = useTranslation("spending");
  const format = useFormat();
  return (row: BudgetRow) => t(`budgets.of_${row.period}`, { spent: format.money.spend(spentOf(row.spend)), limit: format.money.spend(row.limitMicros ?? 0) });
}

/**
 * The pause alerts, first on the page: one per budget that holds work now, naming it, with what it
 * spent against its limit and when it resets, "See what waits" for every reader, and for managers
 * "Top up this period" and "Edit recurring budget", each opening its editor beneath.
 */
export function PauseAlerts({
  budgets,
  timeZone,
  monthEnd,
  manages,
  edit,
}: {
  budgets: BudgetRow[];
  timeZone: string;
  monthEnd: Date;
  manages: boolean;
  edit: Edit;
}) {
  const { t } = useTranslation("spending");
  const triggerName = useTriggerName();
  const state = useBudgetState(timeZone);
  const ofLimit = useOfLimit();
  // An alert whose editor is open stays until it is closed, to say what its save did once the budget lets go.
  const reached = budgets.filter((b) => (b.reached && b.limitMicros !== null) || edit.mode(`alert:${keyOf(b)}`));
  if (reached.length === 0) return null;
  const subject = (row: BudgetRow) => (row.scope === "workspace" ? t("budgets.workspace") : row.scope === "agent" ? row.name : triggerName(row));
  return (
    <div className="space-y-3">
      {reached.map((row) => {
        const key = `alert:${keyOf(row)}`;
        const mode = edit.mode(key);
        return (
          <section
            key={key}
            aria-label={row.reached ? t("alert.label", { name: subject(row) }) : subject(row)}
            className="rounded-2xl bg-surface px-5 py-4 shadow-card"
          >
            <div role="status">
              <p className={cn("text-[15px] font-medium", row.reached && "text-warning")}>
                {row.reached ? t("alert.title", { name: subject(row) }) : subject(row)}
              </p>
              <p className="text-[13px] text-muted">
                {ofLimit(row)} · {state(row)}
              </p>
            </div>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <SeeWhatWaits
                manages={manages}
                budgets={[{ subject: subjectOf(row), period: row.period, about: subject(row) }]}
                label={row.scope === "workspace" ? t("waits.seeWorkspace") : t("waits.seeOf", { name: row.name })}
                className="w-full sm:w-auto"
              />
              {manages && editable(row) && (
                <>
                  <Button variant="secondary" className="w-full sm:w-auto" aria-expanded={mode === "topUp"} onClick={edit.open(key, "topUp")}>
                    {t("alert.topUp")}
                  </Button>
                  <Button variant="secondary" className="w-full sm:w-auto" aria-expanded={mode === "recurring"} onClick={edit.open(key, "recurring")}>
                    {t("alert.edit")}
                  </Button>
                </>
              )}
            </div>
            {mode && <BudgetEditor subject={subjectOf(row)} name={subject(row)} mode={mode} timeZone={timeZone} monthEnd={monthEnd} onClose={edit.close} />}
          </section>
        );
      })}
    </div>
  );
}

type Line = {
  key: string;
  name: string;
  spend: Spend;
  budget: BudgetRow | null;
  /** Whose budget it is, for its editor; null: none of its own (chats and other work, steps with no agent). */
  subject: { scope: "agent"; agentId: string } | { scope: "trigger"; triggerId: string } | null;
  /** A manager may set one here when it has none: not on a deleted agent or trigger. */
  settable: boolean;
  nested?: boolean;
  note?: string;
};
type AgentLines = { line: Line; other: Spend; triggers: Line[] };

/** Every agent that spent this month or has a budget, each with its triggers that spent or have one; and the budgets of triggers whose agent is gone. */
function useAgentLines(month: MonthReads) {
  const { t } = useTranslation("spending");
  const agentBudget = new Map(month.budgets.flatMap((b) => (b.scope === "agent" ? [[b.agentId, b] as const] : [])));
  const triggerLine = (triggerId: string, name: string, deleted: boolean, spend: Spend): Line => ({
    key: `trigger:${triggerId}`,
    name: deleted ? t("deleted", { name }) : name,
    spend,
    budget: month.budgets.find((b) => b.scope === "trigger" && b.triggerId === triggerId) ?? null,
    subject: { scope: "trigger", triggerId },
    settable: !deleted,
    nested: true,
  });
  const agentLine = (agentId: string | null, name: string, spend: Spend, deleted = false): Line => ({
    key: agentId ? `agent:${agentId}` : `name:${name}`,
    name,
    spend,
    budget: (agentId && agentBudget.get(agentId)) || null,
    subject: agentId ? { scope: "agent", agentId } : null,
    settable: !!agentId && !deleted,
  });
  const agents: AgentLines[] = month.byAgent.map((a) => ({
    line: agentLine(a.agentId, a.agentId === null && !a.name ? t("byAgent.noAgent") : a.deleted ? t("deleted", { name: a.name }) : a.name, a.spend, a.deleted),
    other: a.other,
    triggers: a.triggers.map((tr) => triggerLine(tr.triggerId, tr.name, tr.deleted, tr.spend)),
  }));
  for (const b of agentBudget.values())
    if (!agents.some((a) => a.line.key === `agent:${b.agentId}`)) agents.push({ line: agentLine(b.agentId, b.name, NONE), other: NONE, triggers: [] });
  const orphans: Line[] = [];
  for (const b of month.budgets) {
    if (b.scope !== "trigger" || agents.some((a) => a.triggers.some((l) => l.key === `trigger:${b.triggerId}`))) continue;
    const line = triggerLine(b.triggerId, b.name, b.deleted, NONE);
    const owner = !b.deleted && b.agentId ? agents.find((a) => a.line.key === `agent:${b.agentId}`) : undefined;
    if (owner) owner.triggers.push(line);
    else if (!b.deleted && b.agentId && b.agentName) agents.push({ line: agentLine(b.agentId, b.agentName, NONE), other: NONE, triggers: [line] });
    else orphans.push({ ...line, nested: false });
  }
  return { agents, orphans };
}

/** A line's budget: what it spent of its limit in its period, a bar that repeats it, its state, and what waits once reached. */
function BudgetCell({ line, timeZone, manages }: { line: Line; timeZone: string; manages: boolean }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const state = useBudgetState(timeZone);
  const ofLimit = useOfLimit();
  const b = line.budget;
  if (!b || b.limitMicros === null) return <span className="text-muted">{line.note ?? t("budgets.none")}</span>;
  const percent = b.limitMicros ? Math.min(100, Math.round((spentOf(b.spend) / b.limitMicros) * 100)) : 100;
  const percentText = format.number(percent / 100, { style: "percent" });
  const name = b.scope === "workspace" ? t("budgets.workspace") : b.name;
  return (
    <>
      <span className="flex justify-between gap-2">
        <span>{ofLimit(b)}</span>
        <span className={b.reached ? "text-danger" : "text-muted"}>{percentText}</span>
      </span>
      <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-active">
        <span className={cn("block h-full", b.reached ? "bg-danger" : "bg-primary")} style={{ width: `${percent}%` }} />
      </span>
      <span className={cn("mt-1 block text-[12px]", b.reached ? "text-danger" : "text-muted")}>{state(b)}</span>
      {b.reached && (
        <SeeWhatWaits
          manages={manages}
          budgets={[{ subject: subjectOf(b), period: b.period, about: name }]}
          label={t("waits.seeOf", { name })}
          className="mt-1 w-full sm:w-auto"
        />
      )}
    </>
  );
}

/** The columns of a line, on a phone two rows: name and month, then budget and action. */
const columns = "grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1.2fr)_6rem_minmax(0,1.6fr)_7rem] sm:items-start";

/** One line of Agents and triggers, with its manager's Edit or Set budget, and its editor beneath once opened. */
function LineRow({ line, toggle, ctx }: { line: Line; toggle?: ReactNode; ctx: Ctx }) {
  const { t } = useTranslation("spending");
  const { edit, manages, timeZone, monthEnd } = ctx;
  const mode = edit.mode(line.key);
  const has = !!line.budget && line.budget.limitMicros !== null;
  const acts = manages && !!line.subject && (has ? editable(line.budget!) : line.settable);
  return (
    <li className="rounded-xl px-3 py-2.5 odd:bg-stripe">
      <div className={columns}>
        <div className={cn("[overflow-wrap:anywhere]", line.nested && "pl-6 text-muted")}>{toggle ?? line.name}</div>
        <div className="text-right">
          <span className="sr-only sm:hidden">{t("byAgent.month")}: </span>
          <SpendAmount spend={line.spend} />
        </div>
        <div className="col-span-2 text-[14px] sm:col-span-1">
          <BudgetCell line={line} timeZone={timeZone} manages={manages} />
        </div>
        <div className="col-span-2 sm:col-span-1 sm:text-right">
          {acts && (
            <Button
              variant="secondary"
              size="sm"
              className="w-full sm:w-auto"
              aria-label={has ? t("budgets.editOf", { name: line.name }) : t("budgets.setOf", { name: line.name })}
              aria-expanded={edit.isOpen(line.key)}
              onClick={edit.open(line.key, "recurring")}
            >
              {has ? t("budgets.edit") : t("budgets.set")}
            </Button>
          )}
        </div>
      </div>
      {mode && line.subject && (
        <BudgetEditor subject={line.subject} name={line.name} mode={mode} timeZone={timeZone} monthEnd={monthEnd} onClose={edit.close} />
      )}
    </li>
  );
}

type Ctx = { timeZone: string; monthEnd: Date; manages: boolean; edit: Edit };

/**
 * Agents and triggers: each agent's spend this month beside its own budget in its own period, opening
 * to its triggers and the rest of its work. A manager edits a budget, or sets one where there is
 * none, in an editor beneath its row; anyone opens what a reached one holds.
 */
export function AgentsAndTriggers({ month, ...ctx }: Ctx & { month: MonthReads }) {
  const { t } = useTranslation("spending");
  const { agents, orphans } = useAgentLines(month);
  // Opened at first where a trigger's budget holds work.
  const [open, setOpen] = useState<string[]>(() => agents.filter((a) => a.triggers.some((l) => l.budget?.reached)).map((a) => a.line.key));
  const empty = agents.length === 0 && orphans.length === 0;
  if (empty && !ctx.manages) return null;
  return (
    <SpendingSection id="spending-by-agent" title={t("byAgent.title")}>
      {/* A manager reads no rows before any spend, and still sets a first budget below. */}
      {!empty && (
        <>
          <div aria-hidden="true" className={cn(columns, "hidden px-3 pb-1 text-[13px] font-medium text-muted sm:grid")}>
            <span>{t("byAgent.agent")}</span>
            <span className="text-right">{t("byAgent.month")}</span>
            <span>{t("byAgent.budget")}</span>
          </div>
          <ul aria-labelledby="spending-by-agent" className="space-y-1">
            {agents.map(({ line, other, triggers }) => {
              const expanded = open.includes(line.key);
              const others = spentOf(other) > 0;
              const toggle =
                triggers.length > 0 || others ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setOpen(expanded ? open.filter((k) => k !== line.key) : [...open, line.key])}
                    className="-my-2 inline-flex min-h-11 items-center gap-1 text-left font-medium hover:text-fg"
                  >
                    <ChevronRight size={14} aria-hidden className={expanded ? "rotate-90 transition" : "transition"} />
                    {line.name}
                  </button>
                ) : (
                  <span className="font-medium">{line.name}</span>
                );
              const rest: Line = {
                key: `${line.key}/other`,
                name: t("byAgent.other"),
                spend: other,
                budget: null,
                subject: null,
                settable: false,
                nested: true,
                note: t("byAgent.agentApplies"),
              };
              return (
                <Fragment key={line.key}>
                  <LineRow line={line} toggle={toggle} ctx={ctx} />
                  {expanded && triggers.map((l) => <LineRow key={l.key} line={l} ctx={ctx} />)}
                  {expanded && others && <LineRow line={rest} ctx={ctx} />}
                </Fragment>
              );
            })}
            {orphans.map((l) => (
              <LineRow key={l.key} line={l} ctx={ctx} />
            ))}
          </ul>
        </>
      )}
      {ctx.manages && <SetBudget month={month} timeZone={ctx.timeZone} monthEnd={ctx.monthEnd} edit={ctx.edit} />}
    </SpendingSection>
  );
}

/** A manager sets a budget on an agent that has none and isn't listed above: picked, then the editor beneath. */
function SetBudget({ month, timeZone, monthEnd, edit }: { month: MonthReads; timeZone: string; monthEnd: Date; edit: Edit }) {
  const { t } = useTranslation("spending");
  const agents = useQuery(orpc.agents.list.queryOptions());
  const [agentId, setAgentId] = useState("");
  const listed = new Set([...month.byAgent.map((a) => a.agentId), ...month.budgets.map((b) => (b.scope === "agent" ? b.agentId : null))]);
  const key = `set:${agentId}`;
  const mode = edit.mode(key);
  // While its editor is open, the one picked stays a choice once its saved budget lists it above.
  const choices = (agents.data ?? []).filter((a) => !listed.has(a.id) || (a.id === agentId && !!mode));
  if (choices.length === 0) return null;
  const chosen = choices.find((a) => a.id === agentId);
  return (
    <div className="mt-4 rounded-xl bg-hover px-4 py-3">
      <label htmlFor="spending-set-agent" className="text-[13px] font-medium">
        {t("byAgent.setFor")}
      </label>
      <div className="mt-1 flex flex-col gap-2 sm:flex-row">
        <Select value={agentId} onValueChange={setAgentId}>
          <SelectTrigger id="spending-set-agent" className="w-full sm:w-64">
            <SelectValue placeholder={t("byAgent.pick")} />
          </SelectTrigger>
          <SelectContent>
            {choices.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="secondary" className="w-full sm:w-auto" disabled={!chosen} aria-expanded={!!mode} onClick={edit.open(key, "recurring")}>
          {t("budgets.set")}
        </Button>
      </div>
      {mode && chosen && (
        <BudgetEditor
          subject={{ scope: "agent", agentId: chosen.id }}
          name={chosen.name}
          mode={mode}
          timeZone={timeZone}
          monthEnd={monthEnd}
          onClose={edit.close}
        />
      )}
    </div>
  );
}

/** The Limits per Job table: the workspace's default, each agent's and trigger's own, and the Jobs paused at each now. */
export function JobLimits({ limits }: { limits: JobLimitRow[] }) {
  const { t } = useTranslation("spending");
  const format = useFormat();
  const triggerName = useTriggerName();
  return (
    <div>
      <h3 id="spending-job-limits" className="mb-2 text-[15px] font-medium">
        {t("jobLimits.title")}
      </h3>
      <SpendingTable labelledBy="spending-job-limits" head={[t("jobLimits.subject"), t("jobLimits.limit"), t("jobLimits.paused")]}>
        {limits.map((row) => (
          <tr key={row.scope === "agent" ? row.agentId : row.scope === "trigger" ? row.triggerId : row.scope}>
            <th scope="row" className={`${cell} font-normal`}>
              {row.scope === "workspace" ? t("jobLimits.workspace") : row.scope === "agent" ? row.name : triggerName(row)}
            </th>
            <td className={cell}>{format.money.limit(row.cents)}</td>
            <td className={cell}>{format.number(row.paused)}</td>
          </tr>
        ))}
      </SpendingTable>
    </div>
  );
}
