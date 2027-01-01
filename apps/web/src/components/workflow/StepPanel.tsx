import type { OutputField } from "@dispand/runner-protocol";
import type { WorkflowIssue } from "@dispand/domain/workflows/derive";
import { nodesOf, removeStep, renameNode, type WorkflowDef } from "@dispand/domain/workflows/model";
import { Link } from "@tanstack/react-router";
import { CircleAlert, Trash2, X } from "lucide-react";
import { ToggleGroup } from "radix-ui";
import { useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useText } from "@/lib/message";
import { useScheduleTimezone } from "../../lib/timezone.ts";
import { FormField } from "../settings/parts.tsx";
import { AgentPanel } from "./panels/AgentPanel.tsx";
import type { TableSchema } from "@dispand/domain/workflows/data-steps";
import { ConditionPanel } from "./panels/ConditionPanel.tsx";
import { ScheduleTriggerPanel, type ScheduleFire } from "./panels/ScheduleTriggerPanel.tsx";
import { DataPanel } from "./panels/DataPanel.tsx";
import { LoopPanel } from "./panels/LoopPanel.tsx";
import { WaitPanel } from "./panels/WaitPanel.tsx";
import { ReadOnlyCanvas } from "./AddStepMenu.tsx";
import { type Ownership, ScheduleOwnership } from "../agents/RunsOn.tsx";

type Agent = { id: string; name: string; plugin?: { name: string } | null };
const TRIGGER_KINDS = ["button", "chat", "schedule"] as const;

/** The configuration of one node: its name, then its type's body (agent and prompt, a condition, a loop or a data step). */
export function StepPanel({
  def,
  nodeId,
  agents,
  expected,
  issues,
  schedule = null,
  fires = [],
  onPause = () => {},
  ownership,
  tables,
  tableList,
  onChange,
  onClose,
}: {
  def: WorkflowDef;
  nodeId: string;
  agents: Agent[];
  expected: Record<string, OutputField[]>;
  issues: WorkflowIssue[];
  /** The saved schedule and its latest fires, for a schedule trigger. */
  schedule?: ({ enabled: boolean; nextFireAt: Date; waitsFor?: string | undefined } & Ownership) | null;
  fires?: ScheduleFire[];
  onPause?: (enabled: boolean) => void;
  /** Takes the saved schedule over, or changes what it runs on (`ScheduleOwnership`). */
  ownership?: { apply: (ask: { takeOver?: true; workspaceKey?: boolean }) => void; busy: boolean; failed: boolean };
  tables: TableSchema[];
  tableList: { id: string; name: string }[];
  onChange: (def: WorkflowDef) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("workflows");
  const text = useText();
  const timezone = useScheduleTimezone();
  const locked = useContext(ReadOnlyCanvas);
  // Each type's settings as last left, given back when it is picked again.
  const [left, setLeft] = useState<Partial<Record<(typeof TRIGGER_KINDS)[number], WorkflowDef["trigger"]>>>({});
  const node = nodesOf(def).find((n) => n.id === nodeId);
  if (!node) return null;
  const trigger = def.trigger.field;
  const isTrigger = node.kind === "trigger";
  const step = def.steps.find((s) => s.id === nodeId);
  const hasAgent = isTrigger ? trigger.type === "chat" : step?.type === "agent";
  const mine = issues.filter((i) => i.nodeId === nodeId);

  function setTriggerType(type: "button" | "chat" | "schedule") {
    if (type === trigger.type) return;
    const { id, key, label } = trigger;
    setLeft({ ...left, [trigger.type]: def.trigger });
    const back = left[type];
    if (back) return onChange({ ...def, trigger: { ...back, field: { ...back.field, id, key, label } } as WorkflowDef["trigger"] });
    if (type === "schedule") {
      if (!timezone) return;
      onChange({ ...def, trigger: { type: "schedule", field: { id, key, label, type, cron: "0 9 * * 1-5", timezone } } });
      return;
    }
    const field = type === "chat" ? { id, key, label, type, agentId: "", prompt: "" } : { id, key, label, type };
    onChange({ ...def, trigger: { type: "manual", field } });
  }

  return (
    <section aria-label={t("step.settings", { name: node.name || t("untitled") })} className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[12px] font-medium uppercase tracking-wide text-faint">
            {t(
              `step.${isTrigger ? "trigger" : step?.type === "condition" || step?.type === "loop" || step?.type === "data" || step?.type === "wait" ? step.type : "agent"}`,
            )}
          </p>
          <p className="text-[17px] font-semibold tracking-tight">{node.name || t("untitled")}</p>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label={t("step.close")} onClick={onClose}>
          <X />
        </Button>
      </div>
      {/* Only to read: every setting disabled; Close still closes it. */}
      <fieldset disabled={locked} className="min-w-0 space-y-5">
        {mine.length > 0 && (
          <ul className="space-y-1.5 rounded-xl bg-danger/8 px-3 py-2.5" aria-label={t("step.issues")}>
            {mine.map((i) => (
              <li key={text(i.message)} className="flex gap-2 text-[13px] text-danger">
                <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
                {text(i.message)}
              </li>
            ))}
          </ul>
        )}

        {isTrigger && <TriggerKinds value={trigger.type} timezone={!!timezone} onPick={setTriggerType} />}

        <FormField label={t("step.name")} htmlFor="node-name" hint={t("step.nameHint", { ref: `{{${node.key}.…}}` })}>
          <Input id="node-name" value={node.name} maxLength={100} onChange={(e) => onChange(renameNode(def, nodeId, e.target.value))} />
        </FormField>

        {isTrigger && trigger.type === "schedule" ? (
          <>
            <ScheduleTriggerPanel
              field={trigger}
              schedule={schedule}
              fires={fires}
              onChange={(field) => onChange({ ...def, trigger: { type: "schedule", field } })}
              onPause={onPause}
              runLink={(runId, children) => (
                <Link to="/settings/workflows/runs/$runId" params={{ runId }} className="text-accent hover:underline">
                  {children}
                </Link>
              )}
            />
            {schedule && ownership && <ScheduleOwnership current={schedule} onApply={ownership.apply} busy={ownership.busy} failed={ownership.failed} />}
          </>
        ) : step?.type === "condition" ? (
          <ConditionPanel def={def} step={step} expected={expected} onChange={onChange} />
        ) : step?.type === "loop" ? (
          <LoopPanel def={def} step={step} expected={expected} onChange={onChange} />
        ) : step?.type === "data" ? (
          <DataPanel def={def} step={step} tables={tables} tableList={tableList} expected={expected} onChange={onChange} />
        ) : step?.type === "wait" ? (
          <WaitPanel def={def} step={step} tables={tables} tableList={tableList} expected={expected} onChange={onChange} />
        ) : (
          hasAgent && <AgentPanel def={def} node={node} agents={agents} expected={expected} onChange={onChange} />
        )}

        {!isTrigger && (
          <Button
            variant="ghost"
            className="text-danger hover:text-danger"
            onClick={() => {
              onChange(removeStep(def, nodeId));
              onClose();
            }}
          >
            <Trash2 /> {t("step.delete")}
          </Button>
        )}
      </fieldset>
    </section>
  );
}

/** The trigger's type, as radios: Schedule only once the timezone is known. */
function TriggerKinds({ value, timezone, onPick }: { value: string; timezone: boolean; onPick: (kind: (typeof TRIGGER_KINDS)[number]) => void }) {
  const { t } = useTranslation("workflows");
  return (
    <div>
      <p className="mb-1.5 text-[13px] font-medium text-muted">{t("step.type")}</p>
      {/* Radios the arrow keys only move through: leaving Schedule deletes the saved schedule, its pause and its owner. */}
      <ToggleGroup.Root
        type="single"
        value={value}
        // Empty when the picked type is pressed again: it stays picked.
        onValueChange={(kind) => kind && onPick(kind as (typeof TRIGGER_KINDS)[number])}
        aria-label={t("step.triggerType")}
        className="grid grid-cols-3 gap-1 rounded-xl bg-active p-1"
      >
        {TRIGGER_KINDS.map((kind) => (
          <ToggleGroup.Item
            key={kind}
            value={kind}
            disabled={kind === "schedule" && !timezone}
            className="min-h-11 rounded-lg py-1.5 text-[13px] font-medium transition text-muted hover:text-fg data-[state=on]:bg-surface data-[state=on]:text-fg data-[state=on]:shadow-card"
          >
            {t(`step.triggerKind.${kind}`)}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
    </div>
  );
}
