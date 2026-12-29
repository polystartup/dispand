import { useQuery } from "@tanstack/react-query";
import { ProofWord } from "../runs/RunProof.tsx";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { refused } from "../../lib/run-watch.ts";
import { Empty, List } from "../settings/parts.tsx";
import { useAmount } from "../spending/ThisMonth.tsx";
import { LoadMore, RunPaused, Status, useRunPages, useTriggerText } from "../workflow/Runs.tsx";
import { TrialTag } from "../runs/RunTrial.tsx";

/** What narrows the Jobs: how they ended, no conversation nor consult (`jobsOnly`), which trigger, and the instants they started from and before (ISO, as the address holds them). */
export type JobFilter = { status?: "finished" | "failed" | "stopped"; jobsOnly?: boolean; triggerId?: string; from?: string; to?: string };

/** The agent's Jobs, newest first, a page at a time, with who started each that isn't the reader's, each with the trigger that made it (a chat Job, with its first message, a consulted Job with the agent that asked), and the agent a Job waits on while it consults. */
export function JobList({ agentId, filter = {}, onClear }: { agentId: string; filter?: JobFilter; onClear?: () => void }) {
  const { t } = useTranslation(["agents", "runs"]);
  const format = useFormat();
  const triggerText = useTriggerText();
  const amount = useAmount();
  const jobs = useRunPages({
    agentId,
    ...(filter.status && { status: filter.status }),
    ...(filter.jobsOnly && { jobsOnly: true }),
    ...(filter.triggerId && { triggerId: filter.triggerId }),
    ...(filter.from && { from: new Date(filter.from) }),
    ...(filter.to && { to: new Date(filter.to) }),
  });
  const triggers = useQuery(orpc.triggers.list.queryOptions({ input: { agentId } }));
  const names = new Map(triggers.data?.map((t) => [t.id, t.name]));

  if (refused(jobs.pages.error) || (jobs.error && !jobs.data))
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("agents:jobs.failed")}
      </p>
    );
  if (!jobs.data) return null;
  const filtered = Object.values(filter).some(Boolean);
  // "Filtered: Failed · Dec 14 – 20 · Clear": each part only when the address names it.
  const parts = [
    filter.status && t(`agents:record.status.${filter.status}`),
    filter.triggerId && (names.get(filter.triggerId) ?? t("agents:jobs.deletedTrigger")),
    filter.from && filter.to && format.dayRange(filter.from, new Date(new Date(filter.to).getTime() - 1)),
  ].filter(Boolean);
  const line = filtered && (
    <p className="mb-3 flex min-h-11 flex-wrap items-center gap-x-2 text-[14px]">
      <span>{t("agents:jobs.filtered", { by: parts.join(" · ") })}</span>
      {onClear && (
        <button type="button" onClick={onClear} className="min-h-11 text-accent hover:underline">
          {t("agents:jobs.clear")}
        </button>
      )}
    </p>
  );
  if (jobs.data.length === 0) {
    return (
      <>
        {line}
        <Empty title={filtered ? t("agents:jobs.noneFiltered") : t("agents:jobs.emptyTitle")} text={filtered ? "" : t("agents:jobs.emptyText")}>
          {null}
        </Empty>
      </>
    );
  }
  return (
    <>
      {line}
      <List>
        {jobs.data.map((r) => (
          <li key={r.id}>
            <Link
              to="/settings/workflows/runs/$runId"
              params={{ runId: r.id }}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-4 transition hover:bg-hover"
            >
              <span className="flex min-w-0 items-center gap-3">
                <RunPaused paused={r.finishedAt ? null : r.paused}>
                  <Status status={r.queued && r.status === "running" ? "queued" : r.status} />
                </RunPaused>
                {/* A consulted Job has no trigger: the agent that asked is its origin. */}
                <span className="truncate text-[15px] font-medium">
                  {r.consultedBy ? t("runs:consultedBy", { agent: r.consultedBy }) : (r.triggerId && names.get(r.triggerId)) || t("agents:jobs.deletedTrigger")}
                </span>
                {r.trial && <TrialTag />}
                {/* A conversation is named by its first message, as Stem's list names it. */}
                <span className="min-w-0 truncate text-[13px] text-muted">
                  {r.waitingOn ? t("agents:jobs.waitingOn", { agent: r.waitingOn }) : (r.title ?? (r.consultedBy ? null : triggerText(r.trigger)))}
                </span>
                {r.unchanged && <span className="shrink-0 text-[13px] text-muted">· {t("runs:list.unchanged")}</span>}
                <ProofWord word={r.proofWord} correcting={r.correcting} className="shrink-0 text-[13px] text-muted" />
              </span>
              <span className="shrink-0 text-[13px] text-muted">
                {r.startedBy && `${r.startedBy} · `}
                {r.spend.estimatedMicros + r.spend.subscriptionMicros > 0 && `${amount({ ...r.spend, limitCents: null }).line} · `}
                {format.dateTimeSeconds(r.createdAt)} · {r.finishedAt ? format.duration(r.createdAt, r.finishedAt) : t("runs:stillGoing")}
              </span>
            </Link>
          </li>
        ))}
        <LoadMore pages={jobs.pages} />
      </List>
    </>
  );
}
