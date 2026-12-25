import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useText } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import type { Trigger } from "./TriggerList.tsx";

export type Access = "private" | "workspace";

/** The tool of private accounts a trigger uses: one its agent may use, or the one it polls; undefined when it uses none. */
export function usePrivateTool(agentId: string, pollToolId?: string) {
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const tools = useQuery(orpc.tools.list.queryOptions());
  const held = new Set([...(agent.data?.tools ?? []).map((t) => t.toolId), ...(pollToolId ? [pollToolId] : [])]);
  return (tools.data ?? []).find((tool) => tool.signInMode === "private" && held.has(tool.id));
}

/**
 * "Who has access", for a trigger that uses a private account: Private (the default) or Workspace. Only the person whose account it
 * is, as its owner, can choose; anyone else reads whose it is. `value` is the choice shown; `trigger` absent: a new one (yours).
 */
export function TriggerAccess({
  tool,
  trigger,
  value,
  onChange,
}: {
  tool: { name: string };
  trigger?: Trigger;
  value: Access;
  onChange: (access: Access) => void;
}) {
  const { t } = useTranslation("tools");
  const text = useText();
  const id = useId();
  const owner = trigger && "owner" in trigger ? trigger.owner : null;
  const yours = !trigger || owner?.you === true;
  const options = [
    { key: "private" as const, hint: t("own.access.privateText") },
    {
      key: "workspace" as const,
      hint: yours ? t("own.access.workspaceText", { tool: tool.name }) : t("own.access.theirs", { person: owner?.name ?? t("own.access.someone") }),
    },
  ];
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("own.access.label")}</legend>
      {options.map((o) => (
        <div key={o.key} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            id={`${id}-${o.key}-radio`}
            type="radio"
            name={`${id}-access`}
            value={o.key}
            checked={value === o.key}
            disabled={!yours}
            onChange={() => onChange(o.key)}
            // A disabled option says why, and the one chosen says what it means.
            aria-describedby={!yours ? `${id}-workspace` : value === o.key ? `${id}-${o.key}` : undefined}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <label htmlFor={`${id}-${o.key}-radio`}>{t(`own.access.${o.key}`)}</label>
            {(!yours ? o.key === "workspace" : value === o.key) && (
              <span id={`${id}-${o.key}`} className="block text-[12px] text-faint">
                {o.hint}
              </span>
            )}
          </span>
        </div>
      ))}
      {/* To its owner, when it is open to the workspace: what people there can do with their account. */}
      {trigger && "information" in trigger && trigger.information && (
        <p role="status" className="text-[13px] text-muted">
          {text(trigger.information)}
        </p>
      )}
    </fieldset>
  );
}
