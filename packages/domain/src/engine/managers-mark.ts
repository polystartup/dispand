import { and, eq, not } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";

// Managers' records: a run that used a table only managers open (`data/table-access.ts`), read or written, or got a consult's
// answer from a run that did, is read by managers only from then on (`readableRun`). The mark is written once, before what
// makes it one is told to the run, and never cleared; every reader asks it at use.

const counts = meter("engine");

/** Marks the run, in `db`: once, with its Audit row (ids only), its metric and a span event. `from`: the table, or the consult it comes by. */
export async function markManagersOnly(db: Db | Tx, runId: string, from: { tableId: string } | { questionId: string; consultedJobId: string }): Promise<void> {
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
