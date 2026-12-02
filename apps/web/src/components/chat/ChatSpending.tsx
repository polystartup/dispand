import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { POLL_MS } from "../../lib/run-watch.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { useGoesOn, useHoldLines } from "../runs/JobSpend.tsx";

/**
 * Under a paused chat's last message: why its reply waits and when it comes, announced as a polite
 * status, in a manager's or a member's words. Then the conversation's own estimate, with no prompt
 * or warning: "This conversation: about $3.20". Both read `spending.job`, which answers only for a
 * chat the reader may open; a chat it can't read shows neither.
 */
export function ChatSpending({ runId, chatStepId, paused, messages }: { runId: string; chatStepId: string | undefined; paused: boolean; messages: number }) {
  const { t } = useTranslation(["chat", "spending"]);
  const format = useFormat();
  const holdLines = useHoldLines();
  const goesOn = useGoesOn();
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";
  const read = useQuery({
    ...orpc.spending.job.queryOptions({ input: { runId } }),
    retry: false,
    // Followed while it is paused; else read again when a message lands or the pause changes.
    refetchInterval: (q) => (paused && !q.state.error ? POLL_MS : false),
  });
  const { refetch } = read;
  useEffect(() => {
    void refetch();
  }, [refetch, messages, paused]);
  if (!read.data) return null;
  const { spend, held, timeZone } = read.data;
  // The chat step's own limits: another step's, or a pause for another reason, aren't its reply's.
  const holds = held.find((h) => h.stepRunId === chatStepId)?.holds ?? [];
  const hold = paused && holds.length > 0 ? holdLines(holds, timeZone) : null;
  const total = spend.estimatedMicros + spend.subscriptionMicros;
  const amount = format.money.spend(total);
  return (
    <>
      {hold && (
        <div role="status" className="mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg">
          {hold.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p className="mt-1">
            {t("budgetPaused.kept")}
            {hold.goesOn?.reset && ` ${goesOn("chat:budgetPaused", hold.goesOn, manages)}`}
          </p>
        </div>
      )}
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
        {spend.subscriptionMicros > 0 && <p className="mt-1 px-1 text-[12px] text-faint">{t("spending:subscriptionUse")}</p>}
      </div>
    </>
  );
}
