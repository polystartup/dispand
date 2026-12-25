import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useStored } from "../../lib/message.ts";
import type { OnDone } from "../../lib/refusal.ts";
import { RunAgain } from "../runs/RunAgain.tsx";

export type FailureEntry = Awaited<ReturnType<typeof api.runs.failures>>[number];

/**
 * The person's runs that failed by themselves, one item per source (a schedule or a trigger that
 * keeps failing): what failed, how many times, when and why the latest did, a link to it, and
 * Acknowledge, which takes every failure the item shows out of the Inbox and the bell and leaves
 * the runs failed; and Run again, for an item of one Job's failure that can run again (`RunAgain`).
 */
export function FailureItem({ failure: askedFailure, onDone }: { failure: FailureEntry; onDone?: OnDone }) {
  // Shown with its hidden characters written out (`visibleText`).
  const failure = visibleDeep(askedFailure);
  const { t } = useTranslation("questions");
  const format = useFormat();
  const stored = useStored();
  const acknowledge = useMutation(orpc.runs.acknowledge.mutationOptions({ onSuccess: () => onDone?.(t("notice.acknowledged")) }));
  // A workflow run is named by its workflow, a Job by its agent.
  const from = failure.workflow?.name ?? failure.agent?.name ?? t("run");
  return (
    <article aria-label={t("failure.label", { from })} className="rounded-3xl bg-paper p-4 sm:p-6 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-danger">{t("failure.tag")}</span>
        <span>{from}</span>
        <span aria-hidden>·</span>
        <span>{t("failure.at", { count: failure.count, when: format.dateTime(failure.finishedAt ?? failure.createdAt) })}</span>
        <span aria-hidden>·</span>
        <Link to="/settings/workflows/runs/$runId" params={{ runId: failure.id }} className="inline-flex min-h-11 items-center text-accent hover:underline">
          {t("openRun")}
        </Link>
      </p>
      {failure.error && <p className="whitespace-pre-wrap break-words text-[14px]">{stored(failure.error)}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button variant="outline" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ runId: failure.id, earlier: true })}>
          {t("failure.acknowledge")}
        </Button>
        <span className="text-[13px] text-muted">{t("failure.hint", { count: failure.count })}</span>
      </div>
      {/* One Job's failure can run again from here, as from its page; one of several opens the latest instead. */}
      {failure.canRerun && <RunAgain runId={failure.id} rerun={{ of: null, by: null, can: true }} />}
      {acknowledge.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("failure.acknowledgeFailed")}
        </p>
      )}
    </article>
  );
}
