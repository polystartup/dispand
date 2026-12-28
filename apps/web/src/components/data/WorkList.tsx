import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, CircleStop, Clock, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

/** How often the list reads the pick again: the scheduler decides every few seconds. */
const REFRESH_MS = 15_000;
/** From how long the oldest waiting row has waited the reason line says so: a list behind a steady stream of other work. */
const LONG_WAIT_MS = 15 * 60_000;

/**
 * A Take next trigger's work list on its table's Triggers tab: why its rows wait, in one line from the last pick, then the
 * waiting rows in the order they will be taken, the ones being worked on, and the last that ended. It shows what the
 * server's pick decided (`triggers.workList`); it decides nothing.
 */
export function WorkList({ triggerId }: { triggerId: string }) {
  const { t } = useTranslation(["agents", "data", "messages"]);
  const format = useFormat();
  const listOptions = orpc.triggers.workList.queryOptions({ input: { id: triggerId } });
  const list = useQuery({ ...listOptions, refetchInterval: REFRESH_MS });
  const queryClient = useQueryClient();
  const again = useMutation(orpc.triggers.takeAgain.mutationOptions({ onSettled: () => queryClient.invalidateQueries({ queryKey: listOptions.queryKey }) }));
  // A refusal after an earlier read (the trigger made private, access taken away) hides what was read before.
  if (list.error || !list.data) return list.isPending ? <p className="text-[13px] text-muted">{t("workList.loading")}</p> : null;
  if (!list.data.on) return null;
  const { decision, waiting, taken, ended, rule, oldest, labels } = list.data;
  // Each row as the table calls it, by its first field, read by the server for the rows listed.
  const nameOf = (rowId: string) => labels[rowId] || t("data:cell.untitledRow");
  const free = decision ? Math.max(0, decision.places - decision.working) : 0;
  const reason =
    decision &&
    (decision.outcome === "budget"
      ? decision.until
        ? t("messages:triggers.take.reason.budget", { until: format.dateTime(decision.until, { dateStyle: "medium", timeStyle: "short" }) })
        : t("messages:triggers.take.reason.budgetNoEnd")
      : decision.outcome === "refused" && decision.notGiven
        ? t("messages:triggers.take.reason.notGiven")
        : // On tags, the counts are the one harness the pick tried, not all those the tags match: none is said.
          decision.outcome === "full" && rule
          ? t("messages:triggers.take.reason.fullRule")
          : t(`messages:triggers.take.reason.${decision.outcome}`, { working: decision.working, places: decision.places }));
  // The longest a row of the whole list has waited, whatever its place: one passed over again and again behind other work shows here.
  // As of the last pick, as the rest of the line.
  const long = oldest && decision && decision.decidedAt.getTime() - oldest.getTime() >= LONG_WAIT_MS ? format.duration(oldest, decision.decidedAt) : null;
  return (
    // Above the line's own button, which covers the line: the list is read, not opened.
    <section aria-label={t("workList.title")} className="relative z-10 mt-2 grid gap-2 rounded-xl bg-stripe p-3">
      <h3 className="text-[13px] font-medium text-muted">{t("workList.title")}</h3>
      {decision && (
        <p className="text-[13px]">
          {waiting.length > 0 && decision.outcome !== "took" && <span>{reason}. </span>}
          {long && <span>{t("workList.longWait", { duration: long })} </span>}
          <span className="text-muted">
            {!rule && <>{free > 0 ? t("workList.idle", { count: free }) : t("workList.noIdle")} · </>}
            {t("workList.checked", { when: format.dateTime(decision.decidedAt, { timeStyle: "short" }) })}
          </span>
        </p>
      )}
      {waiting.length === 0 && taken.length === 0 && <p className="text-[13px] text-muted">{t("workList.empty")}</p>}
      <ol className="grid gap-1">
        {taken.map((r) => (
          <Line key={r.rowId} icon={<Play aria-hidden className="size-4 text-accent" />} name={nameOf(r.rowId)} state={t("workList.taken")} />
        ))}
        {waiting.map((r) => (
          <Line
            key={r.rowId}
            icon={<Clock aria-hidden className="size-4 text-muted" />}
            position={r.position}
            name={nameOf(r.rowId)}
            state={r.position === 1 ? t("workList.next") : t("workList.ahead", { count: r.position - 1 })}
          />
        ))}
        {ended.map((r) => (
          <Line
            key={r.rowId}
            icon={
              r.state === "done" ? (
                <CircleCheck aria-hidden className="size-4 text-success" />
              ) : r.state === "failed" ? (
                <CircleAlert aria-hidden className="size-4 text-danger" />
              ) : (
                <CircleStop aria-hidden className="size-4 text-muted" />
              )
            }
            name={nameOf(r.rowId)}
            // Stopped with no Job taken: a checkpoint declined the work that last changed it (`decline`).
            state={t(`workList.${r.state === "stopped" && !r.takenAt ? "declined" : (r.state as "done" | "failed" | "stopped")}`)}
            muted
            action={
              r.state !== "done" && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={again.isPending}
                  aria-label={t("workList.takeAgainRow", { row: nameOf(r.rowId) })}
                  onClick={() => again.mutate({ id: triggerId, rowId: r.rowId })}
                >
                  {t("workList.takeAgain")}
                </Button>
              )
            }
          />
        ))}
      </ol>
      {again.error && (
        <p role="alert" className="text-[13px] text-danger">
          {again.error.message}
        </p>
      )}
    </section>
  );
}

function Line({
  icon,
  position,
  name,
  state,
  muted,
  action,
}: {
  icon: React.ReactNode;
  position?: number;
  name: string;
  state: string;
  muted?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <li className={`flex min-h-9 flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg bg-surface px-3 py-1.5 text-[14px] ${muted ? "text-muted" : ""}`}>
      {icon}
      {position !== undefined && <span className="w-6 text-right tabular-nums text-muted">{position}</span>}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <span className="text-[13px] text-muted">{state}</span>
      {action}
    </li>
  );
}
