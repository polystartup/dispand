import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { qualifiedName } from "@dispand/domain/plugins/names";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Empty, List } from "../settings/parts.tsx";
import { StartsWhen, useChangeWords } from "../agents/PrimitiveTriggerPanel.tsx";
import type { Trigger } from "../agents/TriggerList.tsx";
import { TriggerSheet } from "../agents/TriggerSheet.tsx";
import { Status } from "../workflow/Runs.tsx";
import { selectClass } from "./NewFieldPopover.tsx";
import { WorkList } from "./WorkList.tsx";

/** A table's Triggers tab reads the same list: its count in the tab's name, its lines here. */
export const tableTriggers = (tableId: string) => orpc.triggers.list.queryOptions({ input: { tableId } });

/**
 * What a change to this table starts: every agent's Table change triggers watching it, each with what it watches, whether
 * it is on, why it starts nothing now, and its last Job. A line opens the trigger's sheet; New trigger picks the agent first.
 */
export function TableTriggers({
  tableId,
  tableName,
  fields,
  primitive,
  onEvents,
}: {
  tableId: string;
  /** Named in each line's sentence. */
  tableName: string;
  fields: FieldSchema[];
  /** Whether its row changes are events: none starts a trigger otherwise. */
  primitive: boolean;
  /** Opens the table's Events and parent. */
  onEvents: () => void;
}) {
  const { t } = useTranslation(["data", "agents"]);
  const format = useFormat();
  const stored = useStored();
  const changeWords = useChangeWords();
  const triggers = useQuery(tableTriggers(tableId));
  const agents = useQuery(orpc.agents.list.queryOptions());
  const [open, setOpen] = useState<Trigger | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState<string | undefined>(undefined);
  const when = (date: Date) => format.dateTime(date, { dateStyle: "short", timeStyle: "short" });
  const agentName = (id: string) => {
    const a = agents.data?.find((a) => a.id === id);
    return a ? qualifiedName(a.plugin?.name ?? null, a.name) : "";
  };

  if (triggers.error)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("agents:triggers.failed")}
      </p>
    );
  if (!triggers.data) return null;
  const add = primitive && (
    <Button onClick={() => setPicking(true)}>
      <Plus aria-hidden />
      {t("agents:triggers.new")}
    </Button>
  );
  return (
    <>
      {!primitive && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-5 py-4 shadow-card">
          <p className="text-[14px]">{t("triggers.notEvents")}</p>
          <Button variant="outline" onClick={onEvents}>
            {t("table.events")}
          </Button>
        </div>
      )}
      {triggers.data.length === 0 ? (
        <Empty title={t("triggers.emptyTitle")} text={t("triggers.emptyText")}>
          {add || null}
        </Empty>
      ) : (
        <>
          {add && <div className="mb-4 flex justify-end">{add}</div>}
          <List>
            {triggers.data.map((tr) => {
              // How its last Job ended, if the reader may open it; and what its last change did, without one or when that started nothing now.
              const job = tr.lastEvents.find((e) => e.runStatus);
              const last = tr.lastEvents[0];
              const lastChange = last && (!job || last.status === "out-of-scope" || last.status === "refused") ? last : null;
              const why = tr.waitsFor
                ? t("agents:triggers.waitsFor", { person: tr.waitsFor })
                : tr.conditionProblem
                  ? t("agents:change.conditionBroken", { reason: stored(tr.conditionProblem) ?? "" })
                  : tr.enabled && tr.waitingForBudget
                    ? t("agents:triggers.summary.waitingForBudget")
                    : null;
              return (
                // The name is the button; its hit area covers the whole line, so the sentence stays text a screen reader reads after it.
                <li key={tr.id} className="relative grid gap-1 px-5 py-4 transition hover:bg-hover">
                  <button
                    type="button"
                    onClick={() => setOpen(tr)}
                    className="min-h-6 min-w-0 truncate text-left text-[15px] font-medium after:absolute after:inset-0 after:rounded-2xl"
                  >
                    {tr.name}
                  </button>
                  <span className="text-[13px] text-muted">
                    {agentName(tr.agentId)}
                    {agentName(tr.agentId) && " · "}
                    <span className={tr.enabled ? "text-fg" : "font-medium"}>{t(tr.enabled ? "triggers.on" : "triggers.off")}</span>
                  </span>
                  {tr.config.kind === "primitive" && <StartsWhen config={tr.config} table={tableName} fields={fields} />}
                  {tr.config.kind === "primitive" && tr.config.take && <WorkList triggerId={tr.id} tableId={tableId} fields={fields} />}
                  {why && <span className="text-[13px] text-danger">{why}</span>}
                  {job && (
                    <span className="inline-flex flex-wrap items-center gap-x-2 text-[13px] text-muted">
                      {t("triggers.lastJob", { when: when(job.startedAt!) })}
                      <Status status={job.runStatus!} />
                    </span>
                  )}
                  {lastChange && (
                    <span className="text-[13px] text-muted">{t("triggers.lastChange", { when: when(lastChange.at), status: changeWords(lastChange) })}</span>
                  )}
                </li>
              );
            })}
          </List>
        </>
      )}
      <Dialog open={picking} onOpenChange={setPicking}>
        <DialogContent>
          <AgentPicker
            tableId={tableId}
            agents={agents.data ?? []}
            onPick={(agentId) => {
              setPicking(false);
              setAdding(agentId);
            }}
            onCancel={() => setPicking(false)}
          />
        </DialogContent>
      </Dialog>
      {adding && <TriggerSheet key={`new:${adding}`} agentId={adding} tableId={tableId} onClose={() => setAdding(undefined)} />}
      {/* As last read: a save reads the list again. */}
      {open && (
        <TriggerSheet key={open.id} agentId={open.agentId} trigger={triggers.data.find((t) => t.id === open.id) ?? open} onClose={() => setOpen(undefined)} />
      )}
    </>
  );
}

type Agent = { id: string; name: string; plugin?: { name: string } | null; bundles: string[]; dataTables: "all" | string[] };

/** Which agent a new trigger is for: only those that may read the table can watch it (the server refuses the others). */
function AgentPicker({ tableId, agents, onPick, onCancel }: { tableId: string; agents: Agent[]; onPick: (id: string) => void; onCancel: () => void }) {
  const { t } = useTranslation("data");
  const able = agents.filter((a) => a.bundles.includes("data") && (a.dataTables === "all" || a.dataTables.includes(tableId)));
  // The first one able until another is picked: the agents may arrive after the dialog opens.
  const [chosen, setPicked] = useState<string | undefined>(undefined);
  const picked = chosen ?? able[0]?.id ?? "";
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (picked) onPick(picked);
      }}
    >
      <DialogTitle>{t("triggers.pickTitle")}</DialogTitle>
      <DialogDescription>{t("triggers.pickText")}</DialogDescription>
      {able.length === 0 ? (
        <p className="text-[14px] text-muted">{t("triggers.noAgent")}</p>
      ) : (
        <label className="grid gap-1 text-[13px] font-medium text-muted">
          {t("triggers.agent")}
          <select value={picked} onChange={(e) => setPicked(e.target.value)} className={selectClass}>
            {able.map((a) => (
              <option key={a.id} value={a.id}>
                {qualifiedName(a.plugin?.name ?? null, a.name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("table.cancel")}
        </Button>
        <Button type="submit" disabled={!picked}>
          {t("triggers.continue")}
        </Button>
      </div>
    </form>
  );
}
