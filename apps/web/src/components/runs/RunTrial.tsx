import { useMutation, useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { TryTrigger } from "../agents/TryTrigger.tsx";

/** What a Job's page knows of what started it (`Firing`): a trial's mark, and a poll's item or a change's event. */
type Firing = { type: string; trial?: boolean; case?: string; itemId?: string; eventId?: string };

/** Whether a Job was started by a person's Try it (`jobs.try`). */
export const isTrial = (trigger: Firing) => "trial" in trigger && trigger.trial === true;

/** Whether a Job is a trial of a saved case (`cases.run`): it changes nothing, and its trigger is neither turned on nor tried from it. */
export const isCaseRun = (trigger: Firing) => "case" in trigger && typeof trigger.case === "string";

/** The Trial tag, in Job lists and on a Job's page. */
export function TrialTag() {
  const { t } = useTranslation("runs");
  return <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("trial.tag")}</span>;
}

/**
 * At the top of a trial's page: that it is one, that what it asks waits for an approval and what is approved happens for real;
 * with its trigger's actions for whoever manages it.
 */
export function TrialBanner({ canManage, triggerId, trigger, startedAt }: { canManage: boolean; triggerId: string | null; trigger: Firing; startedAt: Date }) {
  const { t } = useTranslation("runs");
  const title = useId();
  // A case run stops at its first change instead of asking: its tag only, without the banner's words or actions.
  if (isCaseRun(trigger))
    return (
      <p className="mb-6">
        <TrialTag />
      </p>
    );
  return (
    <section aria-labelledby={title} className="mb-6 rounded-xl border border-line bg-surface px-4 py-3 shadow-card">
      <h2 id={title} className="flex flex-wrap items-center gap-2 text-[16px] font-semibold">
        <TrialTag />
        {t("trial.banner.title")}
      </h2>
      <p className="mt-1 text-[14px]">{t("trial.banner.body")}</p>
      {canManage && triggerId && <TrialActions triggerId={triggerId} trigger={trigger} startedAt={startedAt} />}
    </section>
  );
}

/**
 * On a trial's page, for the person who started it: Turn it on, while its trigger is off and as it was tried, with where it
 * starts from; and Try
 * once more, on the same input (now, the same poll item, the same recorded change). Nothing while the trigger can't be read.
 */
export function TrialActions({ triggerId, trigger: firing, startedAt }: { triggerId: string; trigger: Firing; startedAt: Date }) {
  const { t } = useTranslation("runs");
  const note = useId();
  const trigger = useQuery({ ...orpc.triggers.get.queryOptions({ input: { id: triggerId } }), retry: false });
  // The query client refetches triggers once one is updated.
  const turnOn = useMutation(orpc.triggers.update.mutationOptions());
  if (!trigger.data || trigger.isError) return null;
  // Saved since this trial started: what it tried isn't what would run, so it is tried again first.
  const changed = new Date(trigger.data.updatedAt) > new Date(startedAt);
  const kind = trigger.data.config.kind;
  const input = { ...(firing.itemId === undefined ? {} : { itemId: firing.itemId }), ...(firing.eventId === undefined ? {} : { eventId: firing.eventId }) };
  return (
    <div className="mt-3 grid gap-3">
      {!trigger.data.enabled && <p className="text-[14px]">{t("trial.banner.off")}</p>}
      {trigger.data.enabled ? (
        <p role="status" className="text-[14px] text-muted">
          {t("trial.on")}
        </p>
      ) : changed ? (
        <p className="text-[14px] text-muted">{t("trial.changed")}</p>
      ) : (
        <div className="grid gap-1.5">
          <div>
            <Button type="button" size="sm" disabled={turnOn.isPending} aria-describedby={note} onClick={() => turnOn.mutate({ id: triggerId, enabled: true })}>
              {t("trial.turnOn")}
            </Button>
          </div>
          <p id={note} className="text-[13px] text-muted">
            {t(kind === "poll" ? "trial.from.poll" : kind === "primitive" ? "trial.from.change" : "trial.from.schedule")}
          </p>
          {turnOn.error && (
            <p role="alert" className="text-[13px] text-danger">
              {turnOn.error.message}
            </p>
          )}
        </div>
      )}
      <TryTrigger trigger={trigger.data} {...input} label={t("trial.again")} />
    </div>
  );
}
