import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

/**
 * "Can wait before going on": whether the agent's Jobs and chats are offered `jobs_wait`. A manager's switch, saved at each
 * change apart from the form (`agents.setCanWait`); a member sees it, turned as it is. Turning it off ends no open wait.
 */
export function CanWait({ agentId, canWait }: { agentId: string; canWait: boolean }) {
  const { t } = useTranslation("agents");
  const queryClient = useQueryClient();
  const role = useWorkspaces().current?.role;
  const manages = role === "owner" || role === "manager";
  const set = useMutation(
    orpc.agents.setCanWait.mutationOptions({
      // Pending until the agent is read again: the switch then shows the server's value.
      onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.agents.key() }),
    }),
  );
  // The server's value, but for the change on its way.
  const on = set.isPending ? set.variables.on : canWait;
  return (
    <section aria-labelledby="agent-can-wait" className="space-y-1">
      <label className="flex items-start justify-between gap-3 text-[14px]">
        <span>
          <span id="agent-can-wait">{t("canWait.label")}</span>
          <span className="block text-[12px] text-faint">{t(manages ? "canWait.text" : "canWait.managers")}</span>
        </span>
        <Switch
          aria-labelledby="agent-can-wait"
          checked={on}
          disabled={!manages || set.isPending}
          onChange={(e) => set.mutate({ agentId, on: e.target.checked })}
          className="mt-1 size-4 accent-[var(--color-accent)]"
        />
      </label>
      {set.error && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(set.error, t("canWait.failed"))}
        </p>
      )}
    </section>
  );
}
