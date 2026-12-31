import { byList, ownersAlone } from "@dispand/domain/access/settings";
import type { WorkflowDef } from "@dispand/domain/workflows/model";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useChatSelection } from "../../lib/chat-sessions.tsx";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useRun } from "../../lib/run-watch.ts";
import { WidgetReaders } from "../assistant/Sharing.tsx";
import { ChatPanel } from "./ChatPanel.tsx";
import { WidgetHeader } from "./WidgetHeader.tsx";
import { useStored } from "@/lib/message";

export type Widget = Awaited<ReturnType<typeof api.pages.get>>["widgets"][number];
export type FormWidget = Extract<Widget, { type: "workflow-form" }>;

type Props = { widget: FormWidget; editing: boolean };

/** A manual workflow's form: its Button starts a run, its Chat holds the conversation. */
export function WorkflowFormWidget({ widget, editing }: Props) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const navigate = useNavigate();
  const workflow = useQuery(orpc.workflows.get.queryOptions({ input: { id: widget.workflowId } }));
  const runs = useQuery(orpc.runs.list.queryOptions({ input: { workflowId: widget.workflowId, mine: true } }));
  // undefined: follow the latest run; null: a new conversation that hasn't started yet.
  const surfaceKey = `widget:${widget.id}:workflow:${widget.workflowId}`;
  const [chosen, setChosen] = useChatSelection(surfaceKey);
  const [buttonRun, setButtonRun] = useState<string>();
  const runId = buttonRun ?? (chosen === undefined ? (runs.data?.[0]?.id ?? null) : chosen);
  // A run keeps the version it started on: a chat run stays a chat after the trigger changed.
  const runVersion = runs.data?.find((r) => r.id === runId)?.version;
  const versioned = useQuery({
    ...orpc.workflows.get.queryOptions({ input: { id: widget.workflowId, version: runVersion ?? 0 } }),
    enabled: runVersion !== undefined && runVersion !== workflow.data?.version,
    staleTime: Infinity,
  });
  const def =
    runVersion === undefined || runVersion === workflow.data?.version
      ? workflow.data?.def
      : (versioned.data?.def ?? (versioned.error ? workflow.data?.def : undefined));
  useEffect(() => {
    if (def?.trigger.field.type === "chat" && runs.data && (chosen === undefined || buttonRun !== undefined)) {
      setChosen(runId);
      // The run moves from the button to the chat's selection, which the session store keeps.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setButtonRun(undefined);
    }
  }, [def, chosen, buttonRun, runs.data, runId, setChosen]);

  return (
    <section aria-label={widget.title} className="flex h-full flex-col overflow-hidden rounded-2xl bg-surface shadow-card">
      <WidgetHeader widget={widget} editing={editing} />
      {def?.trigger.field.type === "chat" && runId && <WidgetReaders runId={runId} agentId={def.trigger.field.agentId} />}
      {workflow.error && !def ? (
        <p role="alert" className="px-5 pb-5 text-[14px] text-muted">
          {(workflow.error as { code?: string }).code === "NOT_FOUND" ? t("widget.workflowGone") : t("widget.workflowFailed")}
        </p>
      ) : runs.error && !runs.data ? (
        <p role="alert" className="px-5 pb-5 text-[14px] text-muted">
          {t("widget.workflowRunsFailed")}
        </p>
      ) : !def || !runs.data ? (
        <p className="px-5 pb-5 text-[14px] text-faint">{t("common:loading")}</p>
      ) : def.trigger.field.type === "chat" ? (
        <ChatPanel
          pickerAgentId={def.trigger.field.agentId}
          onPickAgent={(agent) => void navigate({ to: "/assistant", search: { agent } })}
          surfaceKey={surfaceKey}
          workflowId={widget.workflowId}
          runId={runId}
          onRunStarted={setChosen}
          onNewConversation={() => setChosen(null)}
        />
      ) : (
        <ButtonField workflowId={widget.workflowId} def={def} access={workflow.data?.access} runId={runId} onRunStarted={setButtonRun} />
      )}
    </section>
  );
}

function ButtonField({
  workflowId,
  def,
  access,
  runId,
  onRunStarted,
}: {
  workflowId: string;
  def: WorkflowDef;
  access: "private" | "workspace" | "custom" | undefined;
  runId: string | null;
  onRunStarted: (id: string) => void;
}) {
  const start = useMutation(orpc.runs.start.mutationOptions());
  return (
    <StartButton
      label={def.trigger.field.label}
      access={access}
      of="workflow"
      runId={runId}
      start={() => start.mutateAsync({ workflowId })}
      onRunStarted={onRunStarted}
    />
  );
}

/** A button that starts a run (a workflow's, or an agent's Job) and says how the latest one went. */
export function StartButton({
  label,
  runId,
  start,
  onRunStarted,
  disabled,
  access,
  of = "trigger",
}: {
  label: string;
  /** Who opens what the button starts: a Private one's runs are read by its owner alone, a Custom one's by who opens it (a trigger's, and its agent). */
  access?: "private" | "workspace" | "custom";
  /** What it starts: a workflow's run, or a trigger's Job. */
  of?: "trigger" | "workflow";
  runId: string | null;
  start: () => Promise<{ runId: string }>;
  onRunStarted: (id: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation(["dashboard", "common", "data"]);
  const stored = useStored();
  const run = useRun(runId);
  const starting = useMutation({
    mutationFn: start,
    onSuccess: ({ runId }) => onRunStarted(runId),
  });
  const status = run?.run.status;
  const hint = useId();
  const setting = { access: access ?? "workspace" };
  return (
    <div className="flex flex-1 flex-col justify-center gap-3 px-5 pb-5">
      {disabled ? (
        <p className="text-[14px] text-muted">{t("widget.triggerDisabled")}</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Button className="self-start" disabled={starting.isPending} onClick={() => starting.mutate()} aria-describedby={hint}>
            <Play aria-hidden />
            {label}
          </Button>
          {/* The page is its person's alone, the run isn't: a run a button starts is in no conversation, so whoever opens what it started reads it (`readableRun`). */}
          <p id={hint} className="text-[12px] text-faint">
            {t(
              ownersAlone(setting)
                ? "widget.runReadersPrivate"
                : byList(setting)
                  ? of === "workflow"
                    ? "widget.runReadersCustomWorkflow"
                    : "widget.runReadersCustom"
                  : "widget.runReaders",
            )}
          </p>
        </div>
      )}
      {starting.error && (
        <p role="alert" className="text-[13px] text-danger">
          {starting.error.message}
        </p>
      )}
      {status && (
        <p role="status" className="text-[13px] text-muted">
          <Trans
            t={t}
            i18nKey={status === "failed" && run.run.error ? "lastRun.failedWith" : `lastRun.${status}`}
            values={{ error: stored(run.run.error) }}
            components={{ inbox: <Link to="/inbox" className="text-accent hover:underline" /> }}
          />
        </p>
      )}
    </div>
  );
}
