import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useAgentName } from "../../lib/agent-name.ts";
import { useFormat } from "../../lib/format.ts";
import { useStored } from "../../lib/message.ts";

export type FailureEntry = Awaited<ReturnType<typeof api.runs.failures>>[number];

/**
 * A run of the person's that failed by itself: what failed, when and why, a link to it, and
 * Acknowledge, which takes it out of the Inbox and the bell and leaves the run failed.
 */
export function FailureItem({ failure }: { failure: FailureEntry }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const stored = useStored();
  const agentName = useAgentName();
  const queryClient = useQueryClient();
  const acknowledge = useMutation(
    orpc.runs.acknowledge.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.runs.failures.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.questions.count.key() });
      },
    }),
  );
  // A workflow run is named by its workflow, a Job by its agent.
  const from = failure.workflow?.name ?? (failure.agent ? agentName(failure.agent) : t("run"));
  return (
    <article aria-label={t("failure.label", { from })} className="rounded-2xl bg-surface p-5 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-danger">{t("failure.tag")}</span>
        <span>{from}</span>
        <span aria-hidden>·</span>
        <span>{t("failure.at", { when: format.dateTime(failure.finishedAt ?? failure.createdAt) })}</span>
        <span aria-hidden>·</span>
        <Link to="/settings/workflows/runs/$runId" params={{ runId: failure.id }} className="text-accent hover:underline">
          {t("openRun")}
        </Link>
      </p>
      {failure.error && <p className="whitespace-pre-wrap break-words text-[14px]">{stored(failure.error)}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button variant="outline" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ runId: failure.id })}>
          {t("failure.acknowledge")}
        </Button>
        <span className="text-[13px] text-muted">{t("failure.hint")}</span>
      </div>
      {acknowledge.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("failure.acknowledgeFailed")}
        </p>
      )}
    </article>
  );
}
