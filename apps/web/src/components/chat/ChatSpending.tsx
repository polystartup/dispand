import { useQuery } from "@tanstack/react-query";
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
export function ChatSpending({ runId, paused, live }: { runId: string; paused: boolean; live: boolean }) {
  const { t } = useTranslation(["chat", "spending"]);
  const format = useFormat();
  const holdLines = useHoldLines();
  const goesOn = useGoesOn();
  const { current } = useWorkspaces();
  const manages = current !== undefined && current.role !== "member";
  const read = useQuery({
    ...orpc.spending.job.queryOptions({ input: { runId } }),
    retry: false,
    refetchInterval: (q) => (live && !q.state.error ? POLL_MS : false),
  });
  if (!read.data) return null;
  const { spend, holds, timeZone } = read.data;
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
    </>
  );
}
