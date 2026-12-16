import { useNavigate } from "@tanstack/react-router";
import type { ChatSelection } from "@dispand/domain/harnesses/model";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useChatSelection } from "../../lib/chat-sessions.tsx";
import { useTranslation } from "react-i18next";
import { api, orpc } from "../../lib/api.ts";
import { localTimezone } from "../agents/TriggerSheet.tsx";
import { WidgetReaders } from "../assistant/Sharing.tsx";
import { ChatPanel } from "./ChatPanel.tsx";
import { WidgetHeader } from "./WidgetHeader.tsx";
import { StartButton, type Widget } from "./WorkflowFormWidget.tsx";

export type TriggerFormWidget = Extract<Widget, { type: "trigger-form" }>;

type Props = { widget: TriggerFormWidget; editing: boolean };

/** An agent's manual trigger on a page: its button starts a Job, its chat holds the conversation. Disabled, it still shows the Job it ran last. */
export function TriggerWidget({ widget, editing }: Props) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const trigger = useQuery({ ...orpc.triggers.get.queryOptions({ input: { id: widget.triggerId } }), retry: false });
  const jobs = useQuery(orpc.runs.list.queryOptions({ input: { triggerId: widget.triggerId, mine: true } }));
  // undefined: follow the trigger's latest Job; null: a new conversation that hasn't started yet.
  const surfaceKey = `widget:${widget.id}:trigger:${widget.triggerId}`;
  const [chosen, setChosen] = useChatSelection(surfaceKey);
  const [buttonRun, setButtonRun] = useState<string>();
  const runId = buttonRun ?? (chosen === undefined ? (jobs.data?.[0]?.id ?? null) : chosen);
  // A Job keeps the placement it started with: a chat stays a chat after the trigger became a button.
  const jobDef = useQuery({ ...orpc.jobs.def.queryOptions({ input: { runId: runId ?? "" } }), enabled: !!runId, staleTime: Infinity });
  const navigate = useNavigate();
  const start = (skillId: string | undefined, chatSelection: ChatSelection | undefined, changeSeen: string | null) =>
    api.jobs.start({
      triggerId: widget.triggerId,
      timezone: localTimezone(),
      changeSeen,
      ...(skillId ? { skillId } : {}),
      ...(chatSelection ? { chatSelection } : {}),
    });
  // The chat sends its first message once its Job exists, so only the button waits for the lists to be read again.
  const startJob = useMutation(orpc.jobs.start.mutationOptions());
  const startFromButton = () => startJob.mutateAsync({ triggerId: widget.triggerId, timezone: localTimezone() });
  const config = trigger.data?.config;
  const placement = runId ? (jobDef.data ? (jobDef.data.trigger.field.type === "chat" ? "chat" : "button") : jobDef.error ? undefined : null) : undefined;
  // A chat keeps the agent it started with too.
  const agentId = jobDef.data?.trigger.field.type === "chat" ? jobDef.data.trigger.field.agentId : trigger.data?.agentId;
  const shown = placement === undefined ? (config?.kind === "manual" ? config.placement : null) : placement;
  useEffect(() => {
    if (shown === "chat" && jobs.data && (chosen === undefined || buttonRun !== undefined)) {
      setChosen(runId);
      // The run moves from the button to the chat's selection, which the session store keeps.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setButtonRun(undefined);
    }
  }, [shown, chosen, buttonRun, jobs.data, runId, setChosen]);

  return (
    <section aria-label={widget.title} className="flex h-full flex-col overflow-hidden rounded-2xl bg-surface shadow-card">
      <WidgetHeader widget={widget} editing={editing} />
      {shown === "chat" && runId && <WidgetReaders runId={runId} agentId={agentId} />}
      {trigger.error ? (
        <p role="alert" className="px-5 pb-5 text-[14px] text-muted">
          {(trigger.error as { code?: string }).code === "NOT_FOUND" ? t("widget.triggerGone") : t("widget.triggerFailed")}
        </p>
      ) : jobs.error && !jobs.data ? (
        <p role="alert" className="px-5 pb-5 text-[14px] text-muted">
          {t("widget.triggerJobsFailed")}
        </p>
      ) : !trigger.data || !jobs.data || !shown ? (
        <p className="px-5 pb-5 text-[14px] text-faint">{t("common:loading")}</p>
      ) : !trigger.data.enabled && !runId ? (
        <p className="px-5 pb-5 text-[14px] text-muted">{t("widget.triggerDisabled")}</p>
      ) : shown === "chat" ? (
        <ChatPanel
          surfaceKey={surfaceKey}
          start={start}
          pickerAgentId={agentId}
          onPickAgent={(agent) => void navigate({ to: "/assistant", search: { agent } })}
          runId={runId}
          onRunStarted={setChosen}
          onNewConversation={trigger.data.enabled ? () => setChosen(null) : undefined}
        />
      ) : (
        <StartButton label={trigger.data.name} runId={runId} start={startFromButton} onRunStarted={setButtonRun} disabled={!trigger.data.enabled} />
      )}
    </section>
  );
}
