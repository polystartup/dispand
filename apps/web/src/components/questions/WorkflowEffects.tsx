import { nodesOf, type WorkflowDef, type WorkflowEffect, workflowEffects } from "@dispand/domain/workflows/model";
import { Trans, useTranslation } from "react-i18next";
import { useDescribeSchedule } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { Id, type ProposalView } from "./ProposalItems.tsx";

/**
 * What a saved workflow does with nobody asked, for one kind of consequence: its schedule and the agents it starts
 * (running), each Tool step's action with the tool's sign-in (access) and what it sends (information), the rows an
 * update-row overwrites (loss). From the one table the server classifies it with (`workflowEffects`).
 */
export function WorkflowEffects({ kind, def, items, names }: { kind: string; def: WorkflowDef; items: ProposalView["items"]; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const describeSchedule = useDescribeSchedule();
  const nodes = nodesOf(def);
  const nodeName = (id: string) => nodes.find((n) => n.id === id)?.name ?? id;
  const line = (effect: WorkflowEffect) => {
    const id = (value: unknown) => <Id value={value} items={items} names={names} />;
    if (effect.kind === "running" && "schedule" in effect) return describeSchedule(effect.schedule.cron, effect.schedule.timezone);
    if (effect.kind === "running")
      return <Trans t={t} i18nKey="proposal.workflow.starts" values={{ step: nodeName(effect.nodeId) }} components={[id(effect.agentId)]} />;
    if (effect.kind === "access")
      return (
        <Trans t={t} i18nKey="proposal.workflow.calls" values={{ step: nodeName(effect.nodeId), action: effect.action }} components={[id(effect.toolId)]} />
      );
    if (effect.kind === "loss")
      return <Trans t={t} i18nKey="proposal.workflow.overwrites" values={{ step: nodeName(effect.nodeId) }} components={[id(effect.tableId)]} />;
    if (effect.kind === "information")
      return (
        <>
          <Trans t={t} i18nKey="proposal.workflow.sends" values={{ step: nodeName(effect.nodeId), action: effect.action }} components={[id(effect.toolId)]} />
          <dl className="mt-1 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-hover p-2">
            {effect.params.length === 0 && <dd className="col-span-2 text-faint">{t("proposal.none")}</dd>}
            {effect.params.map(({ param, source }, i) => (
              <div key={i} className="contents">
                <dt className="text-muted">
                  <bdi>{param}</bdi>
                </dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  {source.type === "value" ? <bdi>{source.value}</bdi> : t("proposal.workflow.from", { step: nodeName(source.nodeId), field: source.name })}
                </dd>
              </div>
            ))}
          </dl>
        </>
      );
    return null;
  };
  return workflowEffects(def)
    .filter((e) => e.kind === kind)
    .map((effect, i) => (
      <div key={i} className="mt-1 font-medium">
        {line(effect)}
      </div>
    ));
}
