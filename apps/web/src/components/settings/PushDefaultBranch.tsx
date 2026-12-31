import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";

/**
 * "Can push to the default branch": whether the agent's pushes may land on a repository's default branch, each still through
 * publish_branch's permission and card. Off by default; saved at each change apart from the form (`agents.setPushDefaultBranch`).
 * Shown below the agent's tools once it has a GitHub tool.
 */
export function PushDefaultBranch({ agentId, on: saved }: { agentId: string; on: boolean }) {
  const { t } = useTranslation("agents");
  const queryClient = useQueryClient();
  const set = useMutation(
    orpc.agents.setPushDefaultBranch.mutationOptions({
      // Pending until the agent is read again: the switch then shows the server's value.
      onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.agents.key() }),
    }),
  );
  // The server's value, but for the change on its way.
  const on = set.isPending ? set.variables.on : saved;
  return (
    <div className="space-y-1">
      <label className="flex items-start justify-between gap-3 text-[14px]">
        <span>
          <span id="agent-push-default">{t("pushDefault.label")}</span>
          <span className="block text-[12px] text-faint">{t("pushDefault.text")}</span>
        </span>
        <Switch
          aria-labelledby="agent-push-default"
          checked={on}
          disabled={set.isPending}
          onChange={(e) => set.mutate({ agentId, on: e.target.checked })}
          className="mt-1 size-4 accent-[var(--color-accent)]"
        />
      </label>
      {set.error && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(set.error, t("pushDefault.failed"))}
        </p>
      )}
    </div>
  );
}
