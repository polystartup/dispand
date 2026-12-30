import { inheritLimits } from "../access/limit-writes.ts";
import { and, eq, not, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { eventRowWriters } from "./row-writers.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";

// Managers' records: a run that used a table only managers open (`data/table-access.ts`), read or written, got a consult's
// answer from a run that did, or was started by one, is read by managers only from then on (`readableRun`). The mark is written once, before what
// makes it one is told to the run, and never cleared; every reader asks it at use.

const counts = meter("engine");

/** Marks the run, in `db`: once, with its Audit row (ids only), its metric and a span event. `from`: the table, the consult it comes by, or the consult or event that started it. */
export async function markManagersOnly(
  db: Db | Tx,
  runId: string,
  from: { tableId: string } | { questionId: string; consultedJobId?: string } | { eventId: string },
): Promise<void> {
  const marked = await db.transaction(async (tx) => {
    const [run] = await tx
      .update(runs)
      .set({ managersOnly: true })
      .where(and(eq(runs.id, runId), not(runs.managersOnly)))
      .returning({ ownerId: runs.ownerId, agentId: runs.agentId });
    if (!run) return false;
    await recordAudit(tx, {
      ownerId: run.ownerId,
      actor: { type: "job", runId },
      agentId: run.agentId,
      jobId: runId,
      action: "job.managersOnly",
      resource: { type: "job", id: runId },
      details: from,
    });
    return true;
  });
  if (!marked) return;
  counts.counter("dispand.runs.for_managers").add(1);
  spanEvent("engine.run.for_managers", { "dispand.job.id": runId });
  emitLog("engine", "info", "run marked for managers only", { "dispand.job.id": runId });
}

/** Whether only managers read the run: read at each use, never kept anywhere else. */
export async function isManagersOnly(db: Db | Tx, runId: string): Promise<boolean> {
  const [run] = await db.select({ marked: runs.managersOnly }).from(runs).where(eq(runs.id, runId));
  return !!run?.marked;
}

/**
 * Marks a Job that a managers' record started, in the transaction that makes it: what it is given may hold what that run read.
 * A starter that is gone, its mark with it, counts as one. It keeps what its starter used too (`inheritLimits`).
 */
export async function inheritMark(tx: Tx, runId: string, starterId: string, by: { questionId: string } | { eventId: string }): Promise<void> {
  const [starter] = await tx.select({ marked: runs.managersOnly }).from(runs).where(eq(runs.id, starterId));
  if (starter?.marked ?? true) await markManagersOnly(tx, runId, by);
  await inheritLimits(tx, runId, starterId);
}

/**
 * A Job a change starts, given the row as it was then (`eventRowWriters`): a managers' record if any Job whose values it held was
 * one, or is gone (its mark with it), as Take next reads it (`carriesMark`), and keeping what each of them used.
 */
export async function inheritFromRow(tx: Tx, runId: string, eventId: string): Promise<void> {
  const read = await tx.execute(
    sql`select exists (select 1 from ${eventRowWriters(eventId)} as w(id) left join ${runs} on ${runs.id} = w.id where coalesce(${runs.managersOnly}, true)) as "marked"`,
  );
  if ((read as unknown as { rows: { marked: boolean }[] }).rows[0]?.marked) await markManagersOnly(tx, runId, { eventId });
  await inheritLimits(tx, runId, eventRowWriters(eventId));
}
