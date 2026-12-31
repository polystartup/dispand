import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";

const CHOICES = ["ask", "own"] as const;

/**
 * What an agent that changes the workspace does after an agent that can't answers it: keep asking before each tool action
 * (the default), or keep its tools' own settings. Saved at each change apart from the form (`agents.setConsultSteering`), by a
 * person only; shown for an agent whose saved rights include changing tables and fields.
 */
export function ConsultSteering({ agentId, keepsOwnSettings }: { agentId: string; keepsOwnSettings: boolean }) {
  const { t } = useTranslation("agents");
  const id = useId();
  const queryClient = useQueryClient();
  const set = useMutation(
    orpc.agents.setConsultSteering.mutationOptions({
      // Pending until the agent is read again: the choice then shows the server's value.
      onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.agents.key() }),
    }),
  );
  const keeps = set.isPending ? set.variables.keepsOwnSettings : keepsOwnSettings;
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("consultSteering.label")}</legend>
      <p className="text-[12px] text-faint">{t("consultSteering.text")}</p>
      {CHOICES.map((choice) => (
        <label key={choice} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-steering`}
            value={choice}
            checked={keeps === (choice === "own")}
            disabled={set.isPending}
            onChange={() => set.mutate({ agentId, keepsOwnSettings: choice === "own" })}
            aria-labelledby={`${id}-${choice}-word`}
            aria-describedby={`${id}-${choice}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <span id={`${id}-${choice}-word`}>{t(`consultSteering.${choice}.label`)}</span>
            <span id={`${id}-${choice}`} className="block text-[12px] text-faint">
              {t(`consultSteering.${choice}.text`)}
            </span>
          </span>
        </label>
      ))}
      {set.error && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(set.error, t("consultSteering.failed"))}
        </p>
      )}
    </fieldset>
  );
}
