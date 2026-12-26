import { and, desc, eq, isNull } from "drizzle-orm";
import type { TableCaller } from "../data/table-access.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, events, type triggers } from "../db/schema.ts";
import { fieldSchemas, rowLabels } from "../data/rows.ts";
import { meetsConditions, watches } from "../engine/watch.ts";
import { tableScope } from "../platform/rights.ts";
import { JOB } from "./model.ts";

// The recorded changes a person may try a Table change trigger on (`jobs.try`): a trigger that was off fired on none, so
// they come from its table's change log, not from its fires.

type TriggerRow = typeof triggers.$inferSelect;
type EventRow = typeof events.$inferSelect;

/** How many changes the sheet offers, of the latest its table recorded. */
export const TRY_CHANGES = 10;
const SCANNED = 50;
const ROW_LABEL = 200;

/**
 * Whether a trial of `trigger` may start from `event`: a change of one of its workspace's tables whose values are still kept,
 * that the trigger watches and whose row meets its conditions now, as a fire reads them (`engine/watch.ts`). A change its
 * conditions refuse is never tried.
 */
export async function triable(db: Db | Tx, trigger: TriggerRow, event: EventRow, row: Parameters<typeof meetsConditions>[3] = {}): Promise<boolean> {
  return event.tableId !== JOB && event.contentRemovedAt === null && watches(trigger, event) && (await meetsConditions(db, trigger, event, row));
}

/** Whether the trigger's agent may read the table now, as a fire checks it. */
export async function readsTable(db: Db | Tx, agentId: string, tableId: string): Promise<boolean> {
  const [agent] = await db.select({ bundles: agents.bundles, dataTables: tableScope }).from(agents).where(eq(agents.id, agentId));
  return !!agent?.bundles.includes("data") && (agent.dataTables === "all" || agent.dataTables.includes(tableId));
}

/** The latest changes of a Table change trigger's table it may be tried on, newest first: when, what, the row's label and the fields changed. */
export async function recordedChanges(db: Db | Tx, caller: TableCaller, workspaceId: string, trigger: TriggerRow) {
  const config = trigger.config;
  if (config.kind !== "primitive" || config.tableId === JOB) return [];
  // Its values only for matching them as a fire and a trial do (`meetsConditions`): none is returned.
  const recent: EventRow[] = await db
    .select()
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), eq(events.tableId, config.tableId), isNull(events.contentRemovedAt)))
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(SCANNED);
  const fields = await fieldSchemas(db, config.tableId);
  const fit: EventRow[] = [];
  for (const event of recent) {
    if (fit.length === TRY_CHANGES) break;
    if (await triable(db, trigger, event, { fields })) fit.push(event);
  }
  const labels = await rowLabels(db, caller, [...new Set(fit.map((e) => e.rowId))], ROW_LABEL);
  const names = new Map(fields.map((f) => [f.id, f.name]));
  return fit.map((e) => ({
    eventId: e.id,
    at: e.createdAt,
    operation: e.operation,
    // A deleted row has no label left: the sheet says so.
    row: labels[e.rowId]?.label ?? null,
    fields: e.operation === "updated" ? e.changedFieldIds.flatMap((id) => names.get(id) ?? []) : [],
  }));
}
