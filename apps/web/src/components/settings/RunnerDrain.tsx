import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import type { Runner } from "./HarnessSheet.tsx";
import { usePlanText } from "./PlanLimits.tsx";

/**
 * A runner that is stopping (an update or a restart): it takes no new work and lets its turns end, then pauses those still
 * running at a safe point. A manager can stop waiting: they pause now. What it still waits for is listed with its work.
 */
export function RunnerDrain({ runner }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  const { relative } = usePlanText();
  const queryClient = useQueryClient();
  // The runner says it is pausing in its next report (at once): the card follows the reports, not the click.
  const stop = useMutation(orpc.runners.stopWaiting.mutationOptions({ onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.runners.list.key() }) }));
  const role = useWorkspaces().current?.role;
  if (!runner.draining) return null;
  const manages = role === "owner" || role === "manager";
  const pausing = runner.draining.leftMs === 0;
  return (
    <section aria-labelledby="runner-drain" className="space-y-2 text-[14px]">
      <h3 id="runner-drain" className="text-[13px] font-medium text-muted">
        {t("drain.title")}
      </h3>
      <p role="status">{pausing ? t("drain.pausing") : t("drain.finishing", { when: relative(Math.max(60_000, runner.draining.leftMs)) })}</p>
      {manages && !pausing && (
        <>
          <p className="text-muted">{t("drain.stopText")}</p>
          <Button type="button" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate({ runnerId: runner.id })}>
            {t("drain.stop")}
          </Button>
        </>
      )}
      {stop.isError && (
        <p role="alert" className="text-danger">
          {t("drain.stopFailed")}
        </p>
      )}
    </section>
  );
}
