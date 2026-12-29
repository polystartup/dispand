import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { events, rows, runs, type waits } from "../db/schema.ts";
import { type Cell, cellText } from "../data/fields.ts";
import { loadTableSchemas } from "../data/tables.ts";
import { stored } from "../messages/index.ts";
import { MAX_WAIT_DAYS, type Source, type WaitStep, waitTime } from "../workflows/model.ts";
import type { Condition } from "./conditions.ts";
import { resolvedFilters } from "./data-step.ts";
import { type Found, isWaitStep, opensSource, recordsChanges } from "./source-waits.ts";

// A workflow's wait step (`WaitStep`): one more way to make a wait. The engine's waits read it as they read a Job's (`verdict`), the
// tick and the claims settle it on the same path (`Engine.settleHere`), and its step then completes, taking Then or Else.

const HOUR_MS = 60 * 60 * 1000;

/**
 * What the step waits for, filled in from what it sees (`values`, by node id) as it starts: a time, or a table's change or row
 * with its filters checked against the fields as they are, its deadline counted from `now`. The table is read as the run's data
 * steps read theirs (`opensSource`), which marks the run first for one only managers open. Else why it can't, for the owner.
 */
export async function stepCondition(
  tx: Tx,
  run: { id: string; workspaceId: string; stepRunId: string },
  step: WaitStep,
  values: Record<string, Record<string, string>>,
  now: Date,
): Promise<{ condition: Condition } | { error: string }> {
  const resolve = (source: Source) =>
    source.type === "value"
      ? source.value
      : Object.hasOwn(values, source.nodeId) && Object.hasOwn(values[source.nodeId]!, source.name)
        ? values[source.nodeId]![source.name]!
        : "";
  const none = { runIds: null, match: null };
  if (step.waitFor === "time") {
    const at = waitTime(resolve(step.at));
    if (!at) return { error: stored("engine.fail.waitNoTime") };
    if (at.getTime() > now.getTime() + MAX_WAIT_DAYS * 24 * HOUR_MS) return { error: stored("engine.fail.waitTooFar", { max: MAX_WAIT_DAYS }) };
    return { condition: { kind: "time", dueAt: at, ...none } };
  }
  const [table] = (await opensSource(tx, run.id, step.tableId, run.stepRunId)) ? await loadTableSchemas(tx, run.workspaceId, [step.tableId]) : [];
  if (!table) return { error: stored("engine.fail.tableGone") };
  if (!(await recordsChanges(tx, table.id))) return { error: stored("engine.fail.waitNotEvents", { table: table.name }) };
  const filters = resolvedFilters(table, step.filters, resolve);
  if ("error" in filters) return filters;
  const dueAt = new Date(now.getTime() + step.deadlineHours * HOUR_MS);
  if (step.waitFor === "event")
    return { condition: { kind: "event", tableId: table.id, operation: step.operation, filters: filters.length ? filters : null, dueAt, ...none } };
  const rowId = resolve(step.rowId).trim();
  if (rowId === "") return { error: stored("engine.fail.waitNoRow", { table: table.name }) };
  const [row] = await tx
    .select({ id: rows.id })
    .from(rows)
    .where(and(eq(rows.id, rowId), eq(rows.tableId, table.id)));
  if (!row)
    return { error: stored("engine.fail.rowNotIn", { row: rowId.length > 100 ? `${Array.from(rowId).slice(0, 100).join("")}…` : rowId, table: table.name }) };
  return { condition: { kind: "row", tableId: table.id, rowId, filters, dueAt, ...none } };
}

/** How a wait step's wait ended, as its `outcome` gives it: `deleted` is a watched row deleted, which `verdict` counts as met. */
export type StepOutcome = "met" | "deleted" | "timedOut" | "unmet" | "ended";

/**
 * What the step gives once its wait ends: `matched` ("true" for Then: what it waited for happened, or a person went on early
 * from a time, where nothing failed to happen), its `outcome`, and what met
 * it as the reading that found it met read it (`found`): the row's id, and its values by field name (`""` for a time, or when
 * none: retention removed a change's values).
 */
export async function stepOutputs(
  tx: Tx,
  wait: Pick<typeof waits.$inferSelect, "kind" | "workspaceId"> & Partial<Pick<typeof waits.$inferSelect, "tableId" | "rowId">>,
  outcome: StepOutcome,
  found: Found | undefined,
): Promise<Record<string, string>> {
  const base = { matched: String(outcome === "met" || (wait.kind === "time" && outcome === "ended")), outcome };
  if (outcome !== "met" || !found || !wait.tableId) return { ...base, row_id: "", values: "" };
  const [change] = wait.kind === "event" ? await tx.select({ rowId: events.rowId }).from(events).where(eq(events.id, found.by)) : [];
  const [table] = found.values ? await loadTableSchemas(tx, wait.workspaceId, [wait.tableId]) : [];
  const shown =
    table && found.values ? JSON.stringify(Object.fromEntries(table.fields.map((f) => [f.name, cellText(f, (found.values![f.id] ?? null) as Cell)]))) : "";
  return { ...base, row_id: (wait.kind === "row" ? wait.rowId : change?.rowId) ?? "", values: shown };
}

/** Whether the step `stepRunId` of the run `runId` is a workflow's wait step (`isWaitStep`). */
export async function waitStepOf(tx: Tx, runId: string, stepRunId: string): Promise<boolean> {
  const [run] = await tx
    .select({ source: runs.source, workflowId: runs.workflowId, version: runs.version, def: runs.def })
    .from(runs)
    .where(eq(runs.id, runId));
  return !!run && (await isWaitStep(tx, run, stepRunId));
}
