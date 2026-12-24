import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";

/** Stops a run or a Job still going, after a confirmation: what its sessions were doing is cut. */
export function StopRun({ runId, status }: { runId: string; status: string }) {
  const { t } = useTranslation("runs");
  // Null until it is first asked, so its button takes the focus back but never as the page opens.
  const [asking, setAsking] = useState<boolean | null>(null);
  const stop = useMutation(
    orpc.runs.stop.mutationOptions({
      onSettled: () => setAsking(false),
    }),
  );
  if (status !== "running" && status !== "waiting") return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {asking ? (
        <>
          <Button variant="outline" size="sm" className="text-danger" disabled={stop.isPending} onClick={() => stop.mutate({ runId })}>
            {t("stopThis")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={stop.isPending}
            onClick={() => setAsking(false)}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the question replaces the button that had the focus
            autoFocus
          >
            {t("keepGoing")}
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAsking(true)}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the question closed: the focus comes back to its button
          autoFocus={asking === false}
        >
          {t("stop")}
        </Button>
      )}
      {stop.error && (
        <p role="alert" className="text-[13px] text-danger">
          {stop.error.message}
        </p>
      )}
    </div>
  );
}
