import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Cloud, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { orpc } from "../../lib/api.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { type Column, HarnessModelPicker } from "../settings/HarnessModelPicker.tsx";
import { PhoneSettings, PhoneSheetContent, usePhone } from "./PhoneSettings.tsx";

/** The agent picked on a phone: its chat is another component, whose button takes the focus back. */
let pickedOnPhone: string | undefined;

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
  onPickAgent: (id: string) => void;
  disabled: boolean;
  saving: boolean;
  error?: string;
}) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const [open, setOpen] = useState(false);
  const phone = usePhone();
  const [column, setColumn] = useState<Column | null>(null);
  const openedRef = useRef<Column>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { agents, agent, harness, harnessId, name, model, effort, resolvedEffort, label } = useChoice(agentId, selection);
  const isDefault =
    !selection ||
    (harnessId === agent?.harnessId &&
      (model ?? harness?.model) === (agent.model ?? harness?.model) &&
      resolvedEffort === (agent.effort ?? harness?.effort ?? null));
  const scope = agent ? t(isDefault ? "agentDefault" : "thisConversation") : null;
  function toggle(next: boolean) {
    setOpen(next);
    if (next) return;
    setColumn(null);
    openedRef.current = null;
  }
  useEffect(() => {
    if (pickedOnPhone !== agentId) return;
    pickedOnPhone = undefined;
    button.current?.focus();
  }, [agentId]);
  const agentsAlert = agents.isError && (
    <p role="alert" className="p-3 text-sm text-danger">
      {t("agentsFailed")}
    </p>
  );
  const errorAlert = error && (
    <p role="alert" className="px-3 py-2 text-sm text-danger">
      {error}
    </p>
  );
  const picker = (
    <HarnessModelPicker
      agentPicker={{
        agents: agents.data ?? [],
        selectedId: agentId,
        onSelect: (id) => {
          if (phone) toggle(false);
          if (id === agentId) return;
          if (phone) pickedOnPhone = id;
          onPickAgent(id);
        },
      }}
      harnessId={harnessId}
      model={model ?? ""}
      effort={effort ?? null}
      disabledModelSelection={!agent || disabled || saving}
      onChange={(id, next, nextEffort) => onChange({ harnessId: id, model: next.trim() || null, effort: nextEffort })}
      onEffortChange={(level) => onChange({ harnessId, model: model ?? null, effort: level })}
      oneColumn={
        phone
          ? {
              onPick: () => setColumn(null),
              render: (parts) => (
                <PhoneSettings
                  {...parts}
                  column={column}
                  onColumn={setColumn}
                  openedRef={openedRef}
                  scope={scope}
                  alerts={
                    <>
                      {agentsAlert}
                      {errorAlert}
                    </>
                  }
                />
              ),
            }
          : undefined
      }
    />
  );
  const Root = phone ? Sheet : Popover;
  const Trigger = phone ? SheetTrigger : PopoverTrigger;
  return (
    <Root open={open} onOpenChange={toggle}>
      <div className="flex flex-wrap items-center gap-x-1">
        <Trigger asChild>
          <Button ref={button} type="button" variant="ghost" className="max-w-full gap-1.5 px-2 text-muted">
            {label}
            <span className="sr-only">{t("settings", { assistant: name })}</span>
            <ChevronDown aria-hidden className="size-3 shrink-0" />
          </Button>
        </Trigger>
        {scope && <span className="text-xs text-muted">{scope}</span>}
      </div>
      {phone ? (
        <PhoneSheetContent column={column} onBack={() => setColumn(null)}>
          {picker}
        </PhoneSheetContent>
      ) : (
        <PopoverContent
          side="top"
          collisionPadding={8}
          aria-label={t("conversationPicker")}
          className="max-h-[var(--radix-popover-content-available-height)] w-[48rem] overflow-auto rounded-xl border border-line p-0"
        >
          {agentsAlert}
          {picker}
          {errorAlert}
        </PopoverContent>
      )}
    </Root>
  );
}
