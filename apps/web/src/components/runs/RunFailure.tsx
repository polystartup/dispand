import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

type Access = Awaited<ReturnType<typeof api.runs.access>>;

/**
 * A failed run's acknowledgement on its page: who saw to it and when, or Acknowledge for whoever may
 * (its person, or a manager of its workspace), which takes it out of its person's Inbox and bell.
 * Read from `runs.access`, which the page polls, so one made elsewhere shows here.
 */
export function RunFailure({ runId, access }: { runId: string; access: Pick<Access, "acknowledged" | "canAcknowledge"> }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const queryClient = useQueryClient();
  const acknowledge = useMutation(
    orpc.runs.acknowledge.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.runs.access.key({ input: { runId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.runs.failures.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.questions.count.key() });
        // Its Audit row, which the run's own list (stopped polling once the run ended) reads.
        void queryClient.invalidateQueries({ queryKey: orpc.audit.list.key() });
      },
    }),
  );
  if (access.acknowledged) {
    const when = format.dateTime(access.acknowledged.at);
    return (
      <p className="mt-2 text-[13px] text-muted">
        {access.acknowledged.by ? t("failure.acknowledgedBy", { name: access.acknowledged.by, when }) : t("failure.acknowledged", { when })}
      </p>
    );
  }
  if (!access.canAcknowledge) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button variant="outline" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate({ runId })}>
        {t("failure.acknowledge")}
      </Button>
      <span className="text-[13px] text-muted">{t("failure.hint")}</span>
      {acknowledge.isError && (
        <p role="alert" className="w-full text-[13px] text-danger">
          {t("failure.acknowledgeFailed")}
        </p>
      )}
    </div>
  );
}
