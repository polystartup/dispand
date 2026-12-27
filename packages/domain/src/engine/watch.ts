import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type events, rows as rowsTable, type triggers } from "../db/schema.ts";
import type { Cell, FieldSchema } from "../data/fields.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas, valuesMeet } from "../data/rows.ts";

// Which change a Table change trigger starts a Job for: the scheduler's fire, and a person's trial of a recorded change.

type EventRow = typeof events.$inferSelect;
type TriggerRow = typeof triggers.$inferSelect;

/** Whether a primitive trigger watches this event: its table, its operation and, for an update, one of its fields. */
export function watches(trigger: TriggerRow, event: Pick<EventRow, "tableId" | "operation" | "changedFieldIds">): boolean {
  const config = trigger.config;
  // A Take next trigger starts no Job per change: its changes go on its list (`listens`, `engine/take-next.ts`).
  if (config.kind !== "primitive" || config.take || config.tableId !== event.tableId || !(config.operations as string[]).includes(event.operation))
    return false;
  return event.operation !== "updated" || !config.fields || config.fields.some((f) => event.changedFieldIds.includes(f));
}

/** Whether a Take next trigger watches this event's table: the change starts nothing; its list reads the row at its pick (`takeOn`). */
export function lists(trigger: TriggerRow, event: Pick<EventRow, "tableId">): boolean {
  const config = trigger.config;
  return config.kind === "primitive" && !!config.take && config.tableId === event.tableId;
}

/**
 * Whether the changed row's values say what a primitive trigger's conditions ask (none: any change does), as the change
 * left them, whenever it is matched: a created row's first values, a deleted row's last ones, and for a change, the row as
 * it is now with the change's own values over it (two changes in one tick are each read as they were). A row gone since,
 * or conditions its table no longer fits (a field deleted or retyped), start nothing. `row` keeps what one event's
 * triggers read once.
 */
export async function meetsConditions(
  tx: Db | Tx,
  trigger: TriggerRow,
  event: EventRow,
  row: { fields?: FieldSchema[]; values?: Record<string, Cell> | null },
): Promise<boolean> {
  const config = trigger.config;
  if (config.kind !== "primitive" || !config.conditions) return true;
  row.fields ??= await fieldSchemas(tx, event.tableId);
  if (queryProblem({ filters: config.conditions, sort: [] }, row.fields)) return false;
  if (row.values === undefined) {
    const [live] = event.operation === "updated" ? await tx.select({ values: rowsTable.values }).from(rowsTable).where(eq(rowsTable.id, event.rowId)) : [];
    row.values = event.operation === "deleted" ? event.before : event.operation === "created" ? event.after : live ? { ...live.values, ...event.after } : null;
  }
  return row.values !== null && valuesMeet(tx, row.fields, config.conditions, row.values);
}
