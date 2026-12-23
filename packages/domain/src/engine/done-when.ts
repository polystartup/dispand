import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { audit, events, rows, type RunTrigger, tables } from "../db/schema.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas, valuesMeet } from "../data/rows.ts";
import { stored } from "../messages/index.ts";
import type { DoneWhen } from "../triggers/model.ts";

// A trigger's "Done when": what a Job of it must leave behind, checked by the server when the Job ends, never by a model.

/** The platform tools that add or change a row: what "it added or changed a row" counts, from the Job's own Audit rows. */
export const ROW_WRITES = ["rows_create", "rows_update"];
/** A CSV import counts once it added a row: its row says how many (`items`), none for a dry run. */
export const IMPORT = "rows_import_file";

/**
 * Why a Job that ended well missed the check it started with (a stored message), or null when it holds. A check that
 * can't be read any more (its table or a field deleted, a condition that no longer fits its field) is skipped: a
 * deletion fails no Job, and the trigger's sheet says so (`doneWhenProblem`).
 */
export async function missedCheck(tx: Tx, run: { id: string; workspaceId: string; trigger: RunTrigger }): Promise<string | null> {
  const check = "doneWhen" in run.trigger ? run.trigger.doneWhen : undefined;
  if (!check) return null;
  if (check.wroteIn !== undefined) {
    const [table] = await tx
      .select({ name: tables.name })
      .from(tables)
      .where(and(eq(tables.id, check.wroteIn), eq(tables.workspaceId, run.workspaceId)));
    if (table) {
      const [wrote] = await tx
        .select({ id: audit.id })
        .from(audit)
        .where(
          and(
            eq(audit.workspaceId, run.workspaceId),
            eq(audit.jobId, run.id),
            eq(audit.action, "platform.call"),
            eq(audit.result, "ok"),
            or(
              inArray(sql`${audit.details}->>'tool'`, ROW_WRITES),
              and(sql`${audit.details}->>'tool' = ${IMPORT}`, sql`coalesce((${audit.details}->>'items')::int, 0) > 0`),
            ),
            sql`${audit.details}->>'tableId' = ${check.wroteIn}`,
          ),
        )
        .limit(1);
      if (!wrote) return stored("engine.fail.doneWhen.noRow", { table: table.name });
    }
  }
  if (check.rowMeets !== undefined && run.trigger.type === "event") return rowMissed(tx, run.trigger.eventId, check.rowMeets);
  return null;
}

/** Why the row whose change started the Job no longer meets `filters`, or null when it does or they can't be read. */
async function rowMissed(tx: Tx, eventId: string, filters: NonNullable<DoneWhen["rowMeets"]>): Promise<string | null> {
  const [event] = await tx.select({ tableId: events.tableId, rowId: events.rowId }).from(events).where(eq(events.id, eventId));
  if (!event) return null;
  const fields = await fieldSchemas(tx, event.tableId);
  if (fields.length === 0 || queryProblem({ filters, sort: [] }, fields)) return null;
  const [row] = await tx.select({ values: rows.values }).from(rows).where(eq(rows.id, event.rowId));
  if (!row) return stored("engine.fail.doneWhen.rowGone");
  return (await valuesMeet(tx, fields, filters, row.values)) ? null : stored("engine.fail.doneWhen.rowUnmet");
}

/** Why `check` can't be read now (a stored message), or null: what the trigger's sheet shows. Its table was the workspace's when saved. */
export async function doneWhenProblem(db: Db | Tx, check: DoneWhen, rowTableId: string | null): Promise<string | null> {
  if (check.wroteIn !== undefined) {
    const [table] = await db.select({ id: tables.id }).from(tables).where(eq(tables.id, check.wroteIn));
    if (!table) return stored("triggers.doneWhen.tableGone");
  }
  if (check.rowMeets !== undefined && rowTableId !== null) {
    const problem = queryProblem({ filters: check.rowMeets, sort: [] }, await fieldSchemas(db, rowTableId));
    if (problem) return JSON.stringify(problem);
  }
  return null;
}
