import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { untilRefused } from "../../lib/run-watch.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { managesWorkspace } from "../../lib/roles.ts";
import { type Hold, isBudget, Unpriced, useGoesOn, useHoldLines } from "../runs/JobSpend.tsx";
import { amountText, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import { Button } from "../ui/button.tsx";
import { useConversationPerson } from "./reader.ts";

/**
 * Under a paused chat's last message: why its reply waits and when it comes, announced as a polite
 * status, in a manager's or a member's words. Then the conversation's own estimate, with no prompt
 * or warning: "This conversation: about $3.20", and "Price not set" when part of it counts at the
 * dearest rates. Both read `spending.job`, which answers only for a
 * chat the reader may open; a chat it can't read shows neither.
 */
export function ChatSpending({
  runId,
  chatStepId,
  paused,
  messages,
  turn,
}: {
  runId: string;
  chatStepId: string | undefined;
  paused: boolean;
  messages: number;
  turn: string | null | undefined;
}) {
  const { t } = useTranslation(["chat", "spending"]);
  const format = useFormat();
  const holdLines = useHoldLines();
  const goesOn = useGoesOn();
  const mine = useConversationPerson() === undefined;
  const { current } = useWorkspaces();
  const manages = managesWorkspace(current?.role);
  const read = useQuery({
    ...orpc.spending.job.queryOptions({ input: { runId } }),
    retry: false,
    // Followed while it is paused; else read again when a message lands, when its reply's turn starts or ends (its call is
    // recorded before the turn ends), or when the pause changes.
    refetchInterval: (q) => (paused ? untilRefused(q) : false),
  });
  const { refetch } = read;
  useEffect(() => {
    void refetch();
  }, [refetch, messages, turn, paused]);
  if (!read.data) return null;
  const { spend, held, timeZone } = read.data;
  // The chat step's own limits: another step's, or a pause for another reason, aren't its reply's.
  const own = held.find((h) => h.stepRunId === chatStepId);
  const holds = own?.holds ?? [];
  const topUp = topUpOf(holds);
  const hold = paused && holds.length > 0 ? holdLines(holds, timeZone) : null;
  const total = spend.estimatedMicros + spend.subscriptionMicros;
  const amount = format.money.spend(total);
  // The pause's notice already says its model has no price.
  const notSet = read.data.priceNotSet && !(hold && own?.unpriced);
  return (
    <>
      {hold && (
        <div role="status" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
          {hold.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p className="mt-1 empty:hidden">
            {mine && t("budgetPaused.kept")}
            {mine && hold.goesOn?.reset && " "}
            {hold.goesOn?.reset && goesOn(NOTICE, hold.goesOn, manages)}
          </p>
          {own?.unpriced && <Unpriced unpriced={own.unpriced} manages={manages} />}
        </div>
      )}
      {hold && manages && topUp && <TopUp key={`${topUp.scope}:${topUp.id}`} hold={topUp} stale={read.isError} onDone={refetch} />}
      {/* Inside the thread's polite region, the estimate isn't read out at each turn. */}
      <div aria-live="off">
        {total > 0 && (
          <p className="mt-3 px-1 text-[12px] text-faint">
            {spend.subscriptionMicros === 0
              ? t("estimate.estimated", { amount })
              : spend.estimatedMicros === 0
                ? t("estimate.subscription", { amount })
                : t("estimate.both", {
                    amount,
                    split: t("spending:month.split", {
                      estimated: format.money.spend(spend.estimatedMicros),
                      subscription: format.money.spend(spend.subscriptionMicros),
                    }),
                  })}
          </p>
        )}
        {total > 0 && notSet && <p className="mt-1 px-1 text-[12px] text-faint">{t("spending:byModel.notSetDearest")}</p>}
        {spend.subscriptionMicros > 0 && <p className="mt-1 px-1 text-[12px] text-faint">{t("spending:subscriptionUse")}</p>}
      </div>
    </>
  );
}

type Budget = Extract<Hold, { period: string }>;

/** The notice's goes-on words (`useGoesOn`). */
const NOTICE = "chat:budgetPaused";

/** The budget a manager tops up from the chat: of those holding it, the one that resets last. */
function topUpOf(holds: Hold[]): Budget | null {
  const budgets = holds.filter(isBudget).filter((h) => !h.never);
  return budgets.reduce<Budget | null>((a, b) => (!a || b.resetsAt > a.resetsAt ? b : a), null);
}

/**
 * A manager lets the budget holding the chat spend more, this period only (`spending.topUp`),
 * prefilled with a quarter of its amount rounded up to a dollar. It promises no more than that: what
 * else this budget holds may still wait at another limit. `stale`: the last read failed, so the budget
 * shown may be from before a top-up, and the button waits for a read that answers.
 */
function TopUp({ hold, stale, onDone }: { hold: Budget; stale: boolean; onDone: () => Promise<unknown> }) {
  const { t, i18n } = useTranslation(["chat", "questions"]);
  const format = useFormat();
  const id = useId();
  const [text, setText] = useState(() => amountText(Math.ceil(hold.cents / 4 / 100) * 100 || 100, i18n.language));
  const cents = parseCents(text);
  const top = useMutation({
    mutationFn: () =>
      api.spending.topUp({
        subject:
          hold.scope === "workspace"
            ? { scope: "workspace" }
            : hold.scope === "agent"
              ? { scope: "agent", agentId: hold.id! }
              : { scope: "trigger", triggerId: hold.id! },
        cents: cents!,
        // Bound to the budget as this form shows it: refused once its kind, amount or period changed.
        seen: { period: hold.period, cents: hold.cents, end: hold.resetsAt },
      }),
    // Refused or not, the hold is read again: a changed budget shows as it is now. Awaited, so the
    // button stays off until then: a second click would add the amount again.
    onSettled: onDone,
  });
  const amount = cents === null ? "" : format.money.limit(cents);
  return (
    <form
      className="mt-2 flex flex-col gap-2 rounded-xl bg-hover px-4 py-3 sm:flex-row sm:flex-wrap sm:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        if (cents && !stale) top.mutate();
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-[13px] font-medium">
          {t(`questions:budget.topUpLabel.${hold.period}`)}
        </label>
        <MoneyInput id={id} value={text} onChange={setText} aria-invalid={cents === null || cents === 0} />
      </div>
      <Button type="submit" className="w-full sm:w-auto" disabled={!cents || stale || top.isPending}>
        {t(`questions:budget.topUp.${hold.period}`, { amount })}
      </Button>
      {top.error && (
        <p role="alert" className="w-full text-[13px] text-danger">
          {(top.error as { code?: string }).code === "CONFLICT" ? t("questions:budget.topUpChanged") : t("questions:budget.topUpFailed")}
        </p>
      )}
    </form>
  );
}
