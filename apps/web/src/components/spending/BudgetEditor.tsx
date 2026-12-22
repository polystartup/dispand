import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { invalidatePaths } from "../../lib/query-client.ts";
import { refusal } from "../../lib/refusal.ts";
import { Choice } from "./Choice.tsx";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "./MoneyInput.tsx";
import { useResetDate } from "./ThisMonth.tsx";
import { focusHolder, type WaitsSubject } from "./WhatWaits.tsx";

type Period = "day" | "month";
/** Which change: one for this period only, or the budget every period starts from. */
export type EditMode = "topUp" | "recurring";

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** A budget as the editor reads it now: its recurring amount, this period's limit (top-ups in it), what this period spent and when it resets. */
type Current = { period: Period; cents: number; limitMicros: number; spentMicros: number; resetsAt: Date; reached: boolean } | null;

/** Its subject's budget as its own read says now; undefined until read. */
function useCurrent(subject: WaitsSubject): { current: Current } | "failed" | undefined {
  const workspace = useQuery({ ...orpc.spending.workspace.queryOptions(), enabled: subject.scope === "workspace" });
  const agent = useQuery({
    ...orpc.spending.agent.queryOptions({ input: { agentId: subject.scope === "agent" ? subject.agentId : "" } }),
    enabled: subject.scope === "agent",
  });
  const trigger = useQuery({
    ...orpc.spending.trigger.queryOptions({ input: { triggerId: subject.scope === "trigger" ? subject.triggerId : "" } }),
    enabled: subject.scope === "trigger",
  });
  const query = subject.scope === "workspace" ? workspace : subject.scope === "agent" ? agent : trigger;
  if (!query.data && query.isError) return "failed";
  if (subject.scope === "workspace") {
    const w = workspace.data;
    if (!w) return undefined;
    return {
      current:
        w.budget && w.month.limitMicros !== null
          ? {
              period: "month",
              cents: w.budget.cents,
              limitMicros: w.month.limitMicros,
              spentMicros: w.month.spentMicros,
              resetsAt: w.month.end,
              reached: w.month.reached,
            }
          : null,
    };
  }
  const read = subject.scope === "agent" ? agent.data : trigger.data;
  if (!read) return undefined;
  const b = read.budget;
  return {
    current: b
      ? {
          period: b.period,
          cents: b.cents,
          limitMicros: b.limitMicros,
          spentMicros: b.spend.estimatedMicros + b.spend.subscriptionMicros,
          resetsAt: b.resetsAt,
          reached: b.reached,
        }
      : null,
  };
}

/**
 * Whether its own budget or another budget still holds its subject's work, read again once saved:
 * only a hold it finds is said. It doesn't see a limit per Job, so "nothing holds it" is left to a top-up's own answer.
 */
async function stillHeld(subject: WaitsSubject): Promise<boolean | null> {
  // The change is saved by then: a failed read leaves only whether anything holds the work unsaid.
  try {
    return await held(subject);
  } catch {
    return null;
  }
}

async function held(subject: WaitsSubject): Promise<boolean> {
  if (subject.scope === "workspace") return (await api.spending.workspace()).month.reached;
  const r = subject.scope === "agent" ? await api.spending.agent({ agentId: subject.agentId }) : await api.spending.trigger({ triggerId: subject.triggerId });
  return !!r.budget?.reached || r.others.some((o) => o.reached);
}

type Props = {
  subject: WaitsSubject;
  /** Its subject in words: "This workspace", "Mail triage". */
  name: string;
  mode: EditMode;
  timeZone: string;
  /** When this month resets, for a budget that becomes monthly. */
  monthEnd: Date;
  onClose: () => void;
};

/**
 * A budget's editor, opened beneath the row or the alert that offers it. A top-up lets this period
 * spend more and leaves the recurring budget as it is; a recurring change sets what every period
 * starts from. Each shows what it does before it is saved: the reset, and what this period's limit
 * and what is left become, from the server's total for that period (never one derived from
 * another period's). Once saved, it says whether another limit still holds the work.
 */
export function BudgetEditor(props: Props) {
  const { t } = useTranslation("spending");
  const read = useCurrent(props.subject);
  if (!read) return <p className="text-[13px] text-muted">{t("editor.reading")}</p>;
  if (read === "failed")
    return (
      <p role="alert" className="mt-2 text-[13px] text-danger">
        {t("editor.readFailed")}
      </p>
    );
  if (props.mode === "topUp" && !read.current) return <p className="text-[13px] text-muted">{t("editor.noBudget")}</p>;
  // Its own form per mode: a top-up never starts from a recurring amount, nor the reverse.
  return <EditorForm key={props.mode} {...props} current={read.current} />;
}

/** The editor's fields, preview and save, starting from the budget as read when it opened; `current` stays the latest read. */
function EditorForm({ subject, name, mode, timeZone, monthEnd, onClose, current }: Props & { current: Current }) {
  const { t, i18n } = useTranslation("spending");
  const format = useFormat();
  const resetDate = useResetDate();
  const queryClient = useQueryClient();
  const id = useId();
  const workspace = subject.scope === "workspace";
  const [period, setPeriod] = useState<Period | "none">(current?.period ?? (workspace ? "month" : "day"));
  // The recurring amount, or a quarter of it to top up, rounded up to a dollar.
  const [text, setText] = useState(() =>
    amountText(mode === "topUp" ? Math.ceil(current!.cents / 4 / 100) * 100 || 100 : (current?.cents ?? (workspace ? 5000 : 1000)), i18n.language),
  );
  const [said, setSaid] = useState("");
  // Once saved, the focus moves to Close: Save is disabled then, and the editor stays to say what it did.
  const closer = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (said) closer.current?.focus();
  }, [said]);
  const cents = parseCents(text);
  const reset = (p: Period, at?: Date) =>
    p === "month"
      ? t("editor.resetsOn", { date: resetDate(at ?? monthEnd, timeZone) })
      : timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone
        ? t("editor.resetsMidnight")
        : t("editor.resetsMidnightZoned", { zone: timeZone });

  const save = useMutation({
    mutationKey: orpc.spending.setBudget.mutationKey(),
    networkMode: "always",
    mutationFn: async (): Promise<boolean | null> => {
      if (mode === "topUp") {
        const { stillWaits } = await api.spending.topUp({
          subject,
          cents: cents!,
          // Bound to the budget as this form shows it: refused once its kind, amount or period changed.
          seen: { period: current!.period, cents: current!.cents, end: current!.resetsAt },
        });
        return stillWaits;
      }
      const budget = period === "none" ? null : { period, cents: cents! };
      if (subject.scope === "workspace") await api.spending.setBudget({ scope: "workspace", cents: budget?.cents ?? null });
      else if (subject.scope === "agent") await api.spending.setBudget({ scope: "agent", agentId: subject.agentId, budget });
      else await api.spending.setBudget({ scope: "trigger", triggerId: subject.triggerId, budget });
      return stillHeld(subject);
    },
    onMutate: () => setSaid(""),
    onSuccess: (held) => {
      setSaid(held ? t("editor.stillHeld") : mode === "topUp" && held === false ? t("editor.toppedUp") : t("editor.saved"));
      void invalidatePaths(queryClient, ["spending", "questions", "triggers"]);
    },
  });

  // The subject's own day and month totals, for a budget it doesn't have yet or another period.
  const totals = useQuery({ ...orpc.spending.periodTotals.queryOptions({ input: subject }), enabled: mode === "recurring" });
  const other = period === "none" || (current && current.period === period) ? undefined : (totals.data?.[period] ?? undefined);
  const preview = usePreview({ mode, period, cents, current, scope: subject.scope, reset, other });
  const changed = mode === "topUp" || (period === "none" ? current !== null : !current || current.period !== period || current.cents !== cents);
  const valid = mode === "topUp" ? (cents ?? 0) > 0 : period === "none" || cents !== null;
  // Once saved, a press would save it again (a top-up adds again): only after a field changes.
  const canSave = valid && changed && !save.isPending && !save.isSuccess;
  const enter = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (canSave) save.mutate();
    }
  };
  const failed =
    save.error &&
    ((save.error as { code?: string }).code === "CONFLICT" ? t("editor.changed") : refusal(save.error, t("editor.failed"), ["FORBIDDEN", "BAD_REQUEST"]));

  return (
    // Escape from any of its controls closes it, as every local detail does.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="group"
      aria-labelledby={`${id}-title`}
      className="mt-2 space-y-3 rounded-xl bg-hover px-4 py-3 text-[14px]"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !save.isPending) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <p id={`${id}-title`} className="font-medium">
        {mode === "topUp" ? t("editor.topUpTitle", { name }) : t("editor.recurringTitle", { name })}
      </p>
      {mode === "recurring" && (
        <Choice<Period | "none">
          label={t("editor.period")}
          value={period}
          options={[
            ...(workspace ? [] : [{ value: "day" as const, label: t("workspace.perDay") }]),
            { value: "month", label: t("workspace.perMonth") },
            { value: "none", label: t("editor.noBudgetChoice") },
          ]}
          onChange={(v) => {
            if (!save.isPending) save.reset();
            setPeriod(v);
          }}
        />
      )}
      {(mode === "topUp" || period !== "none") && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-amount`} className="text-[13px] font-medium">
            {mode === "topUp" ? t(`editor.topUpLabel_${current!.period}`) : t(`editor.amount_${period as Period}`)}
          </label>
          <MoneyInput
            id={`${id}-amount`}
            value={text}
            onChange={(v) => {
              if (!save.isPending) save.reset();
              setText(v);
            }}
            onKeyDown={enter}
            disabled={save.isPending}
            aria-invalid={cents === null}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person just opened
            autoFocus
          />
          {cents === null && <p className="text-[13px] text-danger">{t("workspace.invalidAmount", { max: format.money.limit(MAX_CENTS) })}</p>}
        </div>
      )}
      {/* Once a top-up saved, the budget read again holds it: the preview would add it twice. */}
      {preview && !(save.isSuccess && mode === "topUp") && (
        <div aria-live="polite" data-slot="budget-preview" className="space-y-0.5">
          {preview.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        <SaveButton type="button" className="w-full sm:w-auto" pending={save.isPending} disabled={!canSave} onClick={() => save.mutate()}>
          {mode === "topUp" ? t("editor.topUpSave") : t("editor.save")}
        </SaveButton>
        <Button ref={closer} type="button" variant="ghost" className="w-full sm:w-auto" disabled={save.isPending} onClick={onClose}>
          {said ? t("editor.close") : t("editor.cancel")}
        </Button>
      </div>
      <p role="status" className="text-[13px] empty:sr-only">
        {said}
      </p>
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {failed}
        </p>
      )}
    </div>
  );
}

/** What a change does, in words, before it is saved: from this period's own total, or what counts when the period changes. */
function usePreview({
  mode,
  period,
  cents,
  current,
  scope,
  reset,
  other,
}: {
  /** The server's total for the chosen period when it isn't the budget's own: its settled spend and its end. */
  other: { settledMicros: number; end: Date } | undefined;
  mode: EditMode;
  period: Period | "none";
  cents: number | null;
  current: Current;
  scope: WaitsSubject["scope"];
  reset: (p: Period, at?: Date) => string;
}): string[] | null {
  const { t } = useTranslation("spending");
  const format = useFormat();
  if (cents === null && period !== "none") return null;
  if (mode === "topUp") {
    const limit = current!.limitMicros + cents! * MICROS_PER_CENT;
    return [
      t(`editor.topUpPreview_${current!.period}`, {
        limit: format.money.spend(limit),
        left: format.money.spend(Math.max(0, limit - current!.spentMicros)),
        reset: reset(current!.period, current!.resetsAt),
      }),
      t(`editor.recurringStays_${current!.period}`, { amount: format.money.limit(current!.cents) }),
    ];
  }
  if (period === "none") return [t(`editor.none_${scope}`)];
  const lines: string[] = [];
  // A top-up of this period stays on top of $0 until it resets: then the lines below say what is left.
  const toppedUp = current !== null && current.period === period && current.limitMicros > current.cents * MICROS_PER_CENT;
  if (cents === 0 && !toppedUp) lines.push(t("editor.zero"));
  if (current && current.period === period) {
    // Its top-ups this period stay on top of the new amount.
    const limit = current.limitMicros - current.cents * MICROS_PER_CENT + cents! * MICROS_PER_CENT;
    const values = { spent: format.money.spend(current.spentMicros), limit: format.money.spend(limit), reset: reset(period, current.resetsAt) };
    lines.push(
      current.spentMicros >= limit
        ? t(`editor.pauses_${period}`, values)
        : t(`editor.left_${period}`, { ...values, left: format.money.spend(limit - current.spentMicros) }),
    );
  } else if (other) {
    // No top-up carries over: a new budget, or another period, starts from its amount alone.
    const limit = cents! * MICROS_PER_CENT;
    const values = { spent: format.money.spend(other.settledMicros), limit: format.money.spend(limit), reset: reset(period, other.end) };
    lines.push(
      other.settledMicros >= limit
        ? t(`editor.pauses_${period}`, values)
        : t(`editor.left_${period}`, { ...values, left: format.money.spend(limit - other.settledMicros) }),
    );
  } else lines.push(t(`editor.newPeriod_${period}`, { reset: reset(period) }));
  lines.push(t(`editor.each_${period}`, { amount: format.money.limit(cents!) }));
  return lines;
}

/**
 * Which editor is open on a page, and the button that opened it, which gets the focus back as it
 * closes. One at a time: opening another closes the last.
 */
export function useEditing() {
  const [editing, setEditing] = useState<{ key: string; mode: EditMode } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  return {
    isOpen: (key: string, mode?: EditMode) => editing?.key === key && (mode === undefined || editing.mode === mode),
    mode: (key: string) => (editing?.key === key ? editing.mode : null),
    open: (key: string, mode: EditMode) => (e: { currentTarget: HTMLElement }) => {
      opener.current = e.currentTarget;
      setEditing(editing?.key === key && editing.mode === mode ? null : { key, mode });
    },
    close: () => {
      setEditing(null);
      // After the editor has gone: back to its opener, or what held it once it went with its alert.
      const from = opener.current;
      const holder = from?.closest<HTMLElement>("main") ?? null;
      queueMicrotask(() => {
        if (from?.isConnected) from.focus();
        else if (holder?.isConnected) focusHolder(holder);
      });
    },
  };
}
