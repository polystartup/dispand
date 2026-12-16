import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Cloud, Terminal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { orpc } from "../../lib/api.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { HarnessModelPicker } from "../settings/HarnessModelPicker.tsx";

/** The agent a chat is with, and the harness, model and effort its replies use: the chat's own choice, or the agent's. */
function useChoice(agentId: string | undefined, selection: ChatSelection | undefined, known?: string) {
  const { t } = useTranslation(["assistant", "agents", "harnesses"]);
  const agents = useQuery(orpc.agents.list.queryOptions());
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const agent = agents.data?.find((row) => row.id === agentId);
  const harnessId = selection?.harnessId ?? agent?.harnessId ?? "";
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  const name = agent ? qualifiedName(agent.plugin?.name ?? null, agent.name) : (known ?? t("chooseAgent"));
  const model = selection ? selection.model : agent?.model;
  const effort = selection ? selection.effort : agent?.effort;
  const resolvedEffort = effort ?? harness?.effort ?? null;
  const HarnessType = harness?.type === "cloud" ? Cloud : Terminal;
  const label = (
    <>
      {harness && <HarnessType aria-label={t(`harnesses:sheet.type.${harness.type}.label`)} className="size-4 shrink-0" />}
      <span className="truncate">
        {[
          name,
          model ?? harness?.model ?? (harness ? t("agents:model.cliDefault") : null),
          harness && harness.kind !== "openai-compatible" ? (resolvedEffort ? t(`harnesses:cloud.${resolvedEffort}`) : t("agents:model.default")) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </>
  );
  return { agents, agent, harness, harnessId, name, model, effort, resolvedEffort, label };
}

/** The same, to whoever only reads the chat. `name`: its agent's, which its reader may not see elsewhere. */
export function AssistantChoice({ agentId, name, selection }: { agentId: string | undefined; name: string; selection: ChatSelection | undefined }) {
  return <p className="flex min-h-11 min-w-0 items-center gap-1.5 px-2 text-sm text-muted sm:min-h-8">{useChoice(agentId, selection, name).label}</p>;
}

export function AssistantSettings({
  agentId,
  selection,
  onChange,
  onPickAgent,
  disabled,
  saving,
  error,
}: {
  agentId: string;
  selection?: ChatSelection;
  onChange: (selection: ChatSelection) => void;
  onPickAgent: (id: string | undefined) => void;
  disabled: boolean;
  saving: boolean;
  error?: string;
}) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const [open, setOpen] = useState(false);
  const { agents, agent, harness, harnessId, name, model, effort, resolvedEffort, label } = useChoice(agentId, selection);
  const isDefault =
    !selection ||
    (harnessId === agent?.harnessId &&
      (model ?? harness?.model) === (agent.model ?? harness?.model) &&
      resolvedEffort === (agent.effort ?? harness?.effort ?? null));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className="flex flex-wrap items-center gap-x-1">
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" className="max-w-full gap-1.5 px-2 text-muted">
            {label}
            <span className="sr-only">{t("settings", { assistant: name })}</span>
            <ChevronDown aria-hidden className="size-3 shrink-0" />
          </Button>
        </PopoverTrigger>
        {agent && <span className="text-xs text-muted">{t(isDefault ? "agentDefault" : "thisConversation")}</span>}
      </div>
      <PopoverContent
        side="top"
        collisionPadding={8}
        aria-label={t("conversationPicker")}
        className="max-h-[var(--radix-popover-content-available-height)] w-[48rem] overflow-auto rounded-xl border border-line p-0"
      >
        {agents.isError && (
          <p role="alert" className="p-3 text-sm text-danger">
            {t("agentsFailed")}
          </p>
        )}
        <HarnessModelPicker
          agentPicker={{
            agents: agents.data ?? [],
            selectedId: agentId,
            onSelect: (id) => {
              if (id === agentId) return;
              const next = agents.data?.find((item) => item.id === id);
              if (next) onPickAgent(next.builtIn === "assistant" ? undefined : next.id);
            },
          }}
          harnessId={harnessId}
          model={model ?? ""}
          effort={effort ?? null}
          disabledModelSelection={!agent || disabled || saving}
          onChange={(id, next, nextEffort) => onChange({ harnessId: id, model: next.trim() || null, effort: nextEffort })}
          onEffortChange={(level) => onChange({ harnessId, model: model ?? null, effort: level })}
        />
        {error && (
          <p role="alert" className="px-3 py-2 text-sm text-danger">
            {error}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
