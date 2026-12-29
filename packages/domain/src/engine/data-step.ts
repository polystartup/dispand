import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { type EventActor, rows as rowsTable, tables as tablesTable } from "../db/schema.ts";
import { mayOpenTable, tableMark } from "../data/table-access.ts";
import { type Cell, cellText, parseCellText } from "../data/fields.ts";
import { stored } from "../messages/index.ts";
import { FILTER_OPS, type Filter, type FilterOp, filterValue, takesValue } from "../data/query.ts";
import { orderOf, whereOf, writeRow } from "../data/rows.ts";
import { loadTableSchemas } from "../data/tables.ts";
import type { DataFilter, DataStep, Source } from "../workflows/model.ts";
import type { TableSchema } from "../workflows/data-steps.ts";
import { markManagersOnly } from "./managers-mark.ts";

/** The most characters find-rows' `rows` passes on (a prompt holds at most the protocol's `TEXT`). */
export const MAX_ROWS_TEXT = 200_000;

export type DataStepResult = { outputs: Record<string, string>; changed?: { tableId: string; rowIds: string[] } } | { error: string };

/**
 * Runs a data step inside `tx`, against the table as it is now: each source is resolved (a
 * literal as is; an upstream output from `values`, by node id, `""` when missing), parsed with
 * its field's rules, then the row is written through `writeRow` (without the fields whose step was
 * skipped) or the rows are found. Nothing is written unless every value fits. Errors are for the
 * owner and name the field and value. A table only managers open is as gone unless the run's person manages the workspace now; its use marks the run.
 */
/** A step's filters with their values filled in (`resolve`), each checked against its field as it is now; else why not, for the owner. */
export function resolvedFilters(table: TableSchema, filters: DataFilter[], resolve: (source: Source) => string): Filter[] | { error: string } {
  const fields = new Map(table.fields.map((f) => [f.id, f]));
  const out: Filter[] = [];
  for (const f of filters) {
    const field = fields.get(f.fieldId);
    if (!field) return { error: stored("engine.fail.filterFieldGone", { table: table.name }) };
    if (!(FILTER_OPS[field.type] as readonly FilterOp[]).includes(f.op)) return { error: stored("engine.fail.filterOp", { field: field.name, op: f.op }) };
    const filter: Filter = { fieldId: field.id, op: f.op, ...(f.value ? { value: resolve(f.value) } : {}) };
    if (takesValue(f.op)) {
      const parsed = filterValue(field, filter);
      if (!parsed.ok) return { error: stored(parsed.reason.key, parsed.reason.values) };
      if (parsed.value === null) return { error: stored("engine.fail.filterNoValue", { field: field.name }) };
    }
    out.push(filter);
  }
  return out;
}

export async function runDataStep(
  tx: Tx,
  input: { ownerId: string | null; workspaceId: string; step: DataStep; values: Record<string, Record<string, string>>; actor: EventActor },
): Promise<DataStepResult> {
  const { ownerId, workspaceId, step, values } = input;
  const resolve = (source: Source) =>
    source.type === "value"
      ? source.value
      : Object.hasOwn(values, source.nodeId) && Object.hasOwn(values[source.nodeId]!, source.name)
        ? values[source.nodeId]![source.name]!
        : "";
  // Shared with other writes, exclusive with a schema change: the fields can't change under the step.
  const [locked] = await tx
    .select(tableMark)
    .from(tablesTable)
    .where(and(eq(tablesTable.id, step.tableId), eq(tablesTable.workspaceId, workspaceId)))
    .for("share");
  const opens = await mayOpenTable(tx, { type: "user", userId: ownerId ?? "", workspaceId }, locked);
  const [table] = locked && opens ? await loadTableSchemas(tx, workspaceId, [locked.id]) : [];
  if (!table) return { error: stored("engine.fail.tableGone") };
  if (locked!.managersOnly && input.actor.type !== "user") await markManagersOnly(tx, input.actor.runId, { tableId: table.id });
  const fields = new Map(table.fields.map((f) => [f.id, f]));

  if (step.action === "find-rows") {
    const filters = resolvedFilters(table, step.filters, resolve);
    if ("error" in filters) return filters;
    const found = await tx
      .select({ id: rowsTable.id, values: rowsTable.values })
      .from(rowsTable)
      .where(and(eq(rowsTable.tableId, table.id), whereOf(table.fields, filters)))
      .orderBy(...orderOf(table.fields, []))
      .limit(step.limit);
    const text = JSON.stringify(
      found.map((r) => Object.fromEntries([["id", r.id] as const, ...table.fields.map((f) => [f.name, cellText(f, r.values[f.id] ?? null)] as const)])),
    );
    if (text.length > MAX_ROWS_TEXT) {
      return { error: stored("engine.fail.rowsTooLong", { length: text.length, max: MAX_ROWS_TEXT }) };
    }
    return { outputs: { count: String(found.length), row_id: found[0]?.id ?? "", rows: text } };
  }

  const cells: Record<string, Cell> = {};
  for (const i of step.inputs) {
    const field = fields.get(i.fieldId);
    if (!field) return { error: stored("engine.fail.setFieldGone", { table: table.name }) };
    // Retyped to files since the run started: an empty value would clear the files.
    if (field.type === "attachment") return { error: stored("engine.fail.attachment", { field: field.name }) };
    // Its step was skipped (`values` holds only what succeeded): the field is left as it is.
    if (i.source.type === "output" && !Object.hasOwn(values, i.source.nodeId)) continue;
    const parsed = parseCellText(field, resolve(i.source));
    if (!parsed.ok) return { error: stored(parsed.reason.key, parsed.reason.values) };
    cells[field.id] = parsed.value;
  }
  let rowId: string | undefined;
  if (step.action === "update-row") {
    rowId = resolve(step.rowId).trim();
    if (rowId === "") return { error: stored("engine.fail.noRowId", { table: table.name }) };
  }
  const result = await writeRow(tx, { ownerId, workspaceId, tableId: table.id, ...(rowId ? { rowId } : {}), values: cells, actor: input.actor });
  if ("problem" in result) {
    if (rowId && result.notFound)
      return { error: stored("engine.fail.rowNotIn", { row: rowId.length > 100 ? `${Array.from(rowId).slice(0, 100).join("")}…` : rowId, table: table.name }) };
    return { error: stored(result.problem.key, result.problem.values) };
  }
  return { outputs: { row_id: result.row.id }, changed: { tableId: table.id, rowIds: [result.row.id] } };
}
