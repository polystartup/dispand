import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { JobRef } from "@dispand/domain/messages/record-result.ts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { useFormat } from "../../lib/format.ts";
import { useRunWatch } from "../../lib/run-watch.ts";
import { Status } from "../workflow/Runs.tsx";

// A Job shown in the chat (`jobs_show`). The message holds the Job's id only: the card reads the
// Job through the shared run watch, as a reference (it never takes the conversation's stream), so
// every card of one Job shows the same state, and only what its reader may read. Updates change
// the card in place: nothing takes the focus or scrolls.

export const JobPart: ToolCallMessagePartComponent<Record<string, never>, JobRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const stored = useStored();
  const { state, interrupted, syncedAt, unavailable } = useRunWatch(result?.runId ?? null, { background: true });
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: !!state });
  if (!result) return null;
  const run = state?.run;
  const agent = run && agents.data?.find((a) => a.id === run.agentId);
  const name = agent ? qualifiedName(agent.plugin?.name ?? null, agent.name) : (run?.deletedAgentName ?? null);
  // Its last recorded change, never the time it was last heard from: a quiet Job isn't a stalled one.
  const last =
    state &&
    (run?.finishedAt ??
      Math.max(
        ...[run!.createdAt, ...state.messages.map((m) => m.createdAt), ...state.questions.map((q) => q.createdAt), ...state.steps.map((s) => s.startedAt)]
          .filter((d) => d !== null)
          .map((d) => new Date(d).getTime()),
      ));
  const queued = run?.status === "running" && state?.steps.some((s) => s.queuedAt);
  // What it is for: a conversation's first message.
  const purpose = state?.messages.find((m) => m.role === "user")?.text;
  return (
    <section
      aria-label={name ? t("jobBy", { agent: name }) : t("job")}
      className="flex min-w-0 flex-col gap-1 rounded-xl border border-line bg-surface p-3 text-[13px]"
    >
      <p className="text-[12px] text-muted">{t("job")}</p>
      {unavailable ? (
        <p className="text-muted">{t("jobUnavailable")}</p>
      ) : !state || !run ? (
        // Nothing read yet: say so while it retries, never a status. Made with its first words, so only a failed read is announced.
        <p role="status" className="text-muted">
          {t(interrupted ? "reconnecting" : "jobLoading")}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="min-w-0 flex-1">
              <p className="break-words text-[15px] font-medium">{name ?? t("job")}</p>
              {purpose && <p className="truncate text-muted">{purpose}</p>}
            </div>
            <Button asChild size="sm" variant="outline">
              <Link to="/settings/workflows/runs/$runId" params={{ runId: run.id }}>
                {t("jobOpen")}
              </Link>
            </Button>
          </div>
          {/* Made with its first state, so only a change is announced: the status, an error, the connection lost. */}
          <div role="status" className="flex flex-col gap-1">
            <Status status={queued ? "queued" : run.status} />
            {run.status === "failed" && run.error && <p className="break-words text-danger">{stored(run.error)}</p>}
            {interrupted && syncedAt !== null && <p className="text-muted">{t("jobStale", { time: format.time(syncedAt) })}</p>}
          </div>
          <p className="text-muted">{t(run.finishedAt ? "jobEnded" : "jobLastActivity", { time: format.dateTime(last!) })}</p>
        </>
      )}
    </section>
  );
};
