import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { List } from "../settings/parts.tsx";
import { useAmount } from "../spending/ThisMonth.tsx";
import { StopRun } from "../runs/StopRun.tsx";
import { orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { useFormat } from "../../lib/format.ts";
import { RunPaused, Status } from "./Runs.tsx";

/**
 * To who oversees private items, the Jobs still going that they can't open (`runs.closed`): that each is there, when it started, its status, what it cost
 * and a Stop, nothing else, so that one nobody else may answer or stop still has a way out.
 */
export function ClosedRuns() {
  const { t } = useTranslation("runs");
  const amount = useAmount();
  const format = useFormat();
  const oversees = useCan("oversee");
  // Follows them while any is there, as the list follows the runs still going.
  const closed = useQuery({ ...orpc.runs.closed.queryOptions(), enabled: oversees, refetchInterval: (q) => (q.state.data?.length ? 5000 : 30_000) });
  if (!closed.data?.length) return null;
  return (
    <List>
      {closed.data.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-4">
          <span className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-x-3 gap-y-1 [&>:first-child]:min-w-28">
            <RunPaused paused={r.paused}>
              <Status status={r.status} />
            </RunPaused>
            <span className="min-w-0 flex-1 truncate text-sm text-muted">{t("list.closed")}</span>
          </span>
          {/* When it started tells one from another, as the list above says it. */}
          <span className="text-[0.8125rem] text-muted tabular-nums wrap-anywhere">
            {r.spend.estimatedMicros + r.spend.subscriptionMicros > 0 && `${amount({ ...r.spend, limitCents: null }).line} · `}
            {format.dateTimeSeconds(r.createdAt)}
          </span>
          <StopRun runId={r.id} status={r.status} />
        </li>
      ))}
    </List>
  );
}
