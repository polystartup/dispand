import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import type { Trigger } from "./TriggerList.tsx";

/**
 * Try it: one Job now from a saved Schedule or Poll trigger, on or off, then its run page. A poll's starts on `itemId`, an
 * item a check just showed. Where the agent can't run a trial, the button is off and says why.
 */
export function TryTrigger({ trigger, itemId, label }: { trigger: Trigger; itemId?: string; label: string }) {
  const { t } = useTranslation("agents");
  const stored = useStored();
  const navigate = useNavigate();
  const hint = useId();
  const tried = useMutation(
    orpc.jobs.try.mutationOptions({ onSuccess: ({ runId }) => void navigate({ to: "/settings/workflows/runs/$runId", params: { runId } }) }),
  );
  const refused = "tryRefused" in trigger ? trigger.tryRefused : null;
  return (
    <div className="grid gap-1.5">
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!!refused || tried.isPending}
          aria-describedby={hint}
          onClick={() => tried.mutate({ triggerId: trigger.id, ...(itemId === undefined ? {} : { itemId }) })}
        >
          {tried.isPending ? t("try.running") : label}
        </Button>
      </div>
      <p id={hint} className="text-[13px] text-muted">
        {refused ? stored(refused) : t("try.hint")}
      </p>
      {tried.error && (
        <p role="alert" className="text-[13px] text-danger">
          {tried.error.message}
        </p>
      )}
    </div>
  );
}
