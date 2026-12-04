import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "../spending/MoneyInput.tsx";
import type { NoticeEntry } from "./NoticeItem.tsx";

type JobLimit = Extract<NoticeEntry["notice"], { notice: "jobLimit" }>;
type Job = NonNullable<NoticeEntry["jobLimit"]>["jobs"][number];

/** Each control full width on a phone, stacked, and at least 44 px tall there. */
const control = "min-h-11 w-full sm:min-h-0 sm:w-auto";

/**
 * A limit-per-Job item's Jobs and its answers: each Job with what it spent, those that joined since
 * the person opened it marked as new; "Let them go on, up to [$10] each" for these Jobs only, and
 * "Stop these 3 Jobs" once confirmed. Each answer names the Jobs shown, and acts on no other. A
 * workflow run's limit holds all its agent steps, so its item is only stopped here.
 */
export function JobLimitItem({ questionId, notice, jobs, onDone }: { questionId: string; notice: JobLimit; jobs: Job[]; onDone?: (said: string) => void }) {
  const { t, i18n } = useTranslation("questions");
  const format = useFormat();
  const queryClient = useQueryClient();
  const id = useId();
  // The Jobs it showed when the person opened it: any that joined since are marked as new.
  const [first] = useState(() => new Set(jobs.map((j) => j.runId)));
  // Above the highest limit shown: a Job's own raised limit is never lowered.
  const limitCents = Math.max(0, ...jobs.map((j) => j.limitCents));
  const limit = format.money.limit(limitCents);
  const [value, setValue] = useState(() => amountText(Math.max(100, Math.ceil(limitCents / 50) * 100), i18n.language));
  // The Jobs the confirmation names, frozen as it opens: a Job that joins meanwhile is never stopped unseen.
  const [stopping, setStopping] = useState<string[] | null>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const cents = parseCents(value);
  const valid = cents !== null && cents > limitCents && cents <= MAX_CENTS;
  const count = jobs.length;
  const runIds = jobs.map((j) => j.runId);
  const frozen = stopping?.length ?? count;
  const settled = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.questions.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.runs.key() });
  };
  const letGoOn = useMutation(
    orpc.questions.letGoOn.mutationOptions({
      onSuccess: (done, input) => onDone?.(t("jobLimit.said.letGoOn", { count: done.jobs, amount: format.money.limit(input.cents) })),
      onSettled: settled,
    }),
  );
  const stop = useMutation(
    orpc.questions.stopJobLimit.mutationOptions({
      onSuccess: (done) => {
        setStopping(null);
        onDone?.(t("jobLimit.said.stopped", { count: done.jobs }));
      },
      onSettled: settled,
    }),
  );
  if (count === 0) return null;
  const source = notice.source;
  const agentId = jobs.find((j) => j.agentId)?.agentId;
  return (
    <>
      <ul aria-label={t("jobLimit.jobs")} className="flex flex-col">
        {jobs.map((j) => (
          <li key={j.runId} className="flex flex-wrap items-center gap-x-2 text-[13px]">
            <Link
              to="/settings/workflows/runs/$runId"
              params={{ runId: j.runId }}
              className="inline-flex min-h-11 items-center text-accent hover:underline sm:min-h-0"
            >
              {t("jobLimit.job", { time: format.dateTimeSeconds(j.startedAt) })}
            </Link>
            <span className="text-muted">{t("jobLimit.spent", { amount: format.money.spend(j.spentMicros) })}</span>
            {!first.has(j.runId) && <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium">{t("jobLimit.new")}</span>}
          </li>
        ))}
      </ul>
      {source.kind === "workflowRun" ? (
        <p className="text-[13px]">{t("jobLimit.workflowRun")}</p>
      ) : (
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) letGoOn.mutate({ questionId, runIds, cents });
          }}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor={id} className="text-[13px] text-muted">
              {t("jobLimit.limitLabel", { count })}
            </label>
            <MoneyInput
              id={id}
              value={value}
              onChange={setValue}
              aria-invalid={!valid || undefined}
              aria-describedby={valid ? `${id}-only` : `${id}-invalid ${id}-only`}
              className="w-full sm:w-32"
            />
          </div>
          <Button type="submit" className={control} disabled={!valid || letGoOn.isPending} aria-describedby={`${id}-only`}>
            {t("jobLimit.letGoOn", { count, amount: format.money.limit(valid ? cents : 0) })}
          </Button>
        </form>
      )}
      {source.kind !== "workflowRun" && (
        <p id={`${id}-only`} className="text-[13px] text-muted">
          {t("jobLimit.only", { count })}
          {source.kind === "trigger" && ` ${t("jobLimit.newKeep", { trigger: source.name ?? "", limit })}`}
        </p>
      )}
      {source.kind !== "workflowRun" && !valid && (
        <p id={`${id}-invalid`} className="text-[13px] text-danger">
          {t("jobLimit.invalid", { limit, max: format.money.limit(MAX_CENTS) })}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <Dialog open={stopping !== null} onOpenChange={(open) => setStopping(open ? runIds : null)}>
          <DialogTrigger asChild>
            <Button variant="outline" className={control}>
              {t("jobLimit.stop", { count })}
            </Button>
          </DialogTrigger>
          <DialogContent
            // The safe answer first: keeping them paused.
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              keep.current?.focus();
            }}
          >
            <DialogTitle>{t("jobLimit.confirm.title", { count: frozen })}</DialogTitle>
            <DialogDescription>{t("jobLimit.confirm.text", { count: frozen })}</DialogDescription>
            {stop.isError && (
              <p role="alert" className="text-[13px] text-danger">
                {t("jobLimit.failed")}
              </p>
            )}
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <DialogClose asChild>
                <Button ref={keep} variant="outline" className={control}>
                  {t("jobLimit.confirm.keep", { count: frozen })}
                </Button>
              </DialogClose>
              <Button
                variant="destructive"
                className={control}
                disabled={stop.isPending}
                onClick={() => stopping && stop.mutate({ questionId, runIds: stopping })}
              >
                {t("jobLimit.confirm.stop", { count: frozen })}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
        {source.kind === "trigger" && agentId && (
          <Button variant="outline" asChild className={control}>
            <Link to="/settings/agents/$id" params={{ id: agentId }} search={{ tab: "jobs" }}>
              {t("jobLimit.open")}
            </Link>
          </Button>
        )}
      </div>
      {letGoOn.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("jobLimit.failed")}
        </p>
      )}
    </>
  );
}
