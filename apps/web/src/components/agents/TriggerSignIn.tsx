import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import type { Tool } from "../settings/ToolSheet.tsx";

/**
 * What an automatic trigger does with the tools of its agent where each person signs in: to its owner, whether their own
 * account serves it (with the tick to allow it, and Connect, right here); to anyone else, only whose account it is, never
 * whether that person connected. `owner` is null once its owner left; undefined for a trigger not saved yet (yours).
 */
export function TriggerSignIn({ agentId, pollToolId, owner }: { agentId: string; pollToolId?: string; owner?: { name: string; you: boolean } | null }) {
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const tools = useQuery(orpc.tools.list.queryOptions());
  const held = new Set([...(agent.data?.tools ?? []).map((t) => t.toolId), ...(pollToolId ? [pollToolId] : [])]);
  const each = (tools.data ?? []).filter((tool) => tool.signInMode === "each" && held.has(tool.id));
  if (each.length === 0) return null;
  return (
    <div className="space-y-3">
      {each.map((tool) => (
        <ToolLine key={tool.id} tool={tool} owner={owner} />
      ))}
    </div>
  );
}

function ToolLine({ tool, owner }: { tool: Tool; owner?: { name: string; you: boolean } | null }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: orpc.tools.list.key() });
  const tick = useMutation(orpc.tools.setForTriggers.mutationOptions({ onSuccess: refresh }));
  const authorize = useMutation(orpc.tools.authorize.mutationOptions({ onSuccess: ({ url }) => window.location.assign(url) }));
  if (owner === null) return <p className="text-[13px] text-muted">{t("own.trigger.noOwner", { tool: tool.name })}</p>;
  if (owner && !owner.you) return <p className="text-[13px] text-muted">{t("own.trigger.others", { tool: tool.name, person: owner.name })}</p>;
  const mine = tool.mine;
  if (mine?.status !== "connected")
    return (
      <div className="space-y-2 text-[13px]">
        <p role="status" className="text-danger">
          {t("own.trigger.notConnected", { tool: tool.name })}
        </p>
        <Button type="button" variant="outline" size="sm" disabled={authorize.isPending} onClick={() => authorize.mutate({ id: tool.id })}>
          {t("own.connect")}
        </Button>
      </div>
    );
  if (mine.forTriggers)
    return (
      <p role="status" className="text-[13px] text-muted">
        {t("own.trigger.ready", { tool: tool.name })}
      </p>
    );
  return (
    <div className="space-y-1">
      <label className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
        <input
          type="checkbox"
          checked={false}
          disabled={tick.isPending}
          aria-describedby={`${id}-line ${id}-text`}
          onChange={() => tick.mutate({ id: tool.id, on: true })}
          className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
        />
        <span>
          {t("own.tick")}
          <span id={`${id}-line`} className="block text-[13px] text-danger">
            {t("own.trigger.tickMissing", { tool: tool.name })}
          </span>
          <span id={`${id}-text`} className="block text-[12px] text-faint">
            {t("own.tickText")}
          </span>
        </span>
      </label>
      {tick.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("own.tickFailed")}
        </p>
      )}
    </div>
  );
}
