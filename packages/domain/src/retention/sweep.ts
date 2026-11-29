import { and, asc, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { runs, workspaces } from "../db/schema.ts";
import { eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { removeRunContent, runContentDue } from "./runs.ts";

const traces = tracer("retention");
const counts = meter("retention");

/** Runs read per statement, each emptied in a transaction of its own, so no sweep holds a long lock. */
export const RUN_BATCH = 100;

/** The workspaces with a run whose content is due, read under SYSTEM from ids, statuses and times only. */
export async function contentSweepScopes(db: Db, now: Date): Promise<Scope[]> {
  return inScope(SYSTEM, () =>
    db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(runContentDue(now)),
  );
}

/**
 * Removes the content past each organization's content period (`organizations.content_retention_days`),
 * keeping the records (`docs/architecture/retention.md`): per workspace (`eachScope`; once, as is, on a
 * single-tenant database), each due run in its own transaction (`removeRunContent`), through the runs
 * in id order, `RUN_BATCH` at a time, so a run it skips (locked) waits for the next sweep instead of
 * holding this one. Each run emptied gets its Audit row in the same transaction.
 */
export async function sweepContent(db: Db, now: Date): Promise<{ runs: number }> {
  return inSpan(traces, "retention.sweep", {}, errorKind, async (span) => {
    let removed = 0;
    await eachScope(
      db,
      (db) => contentSweepScopes(db, now),
      async () => {
        let after = "";
        for (;;) {
          const due = await db
            .select({ id: runs.id })
            .from(runs)
            .where(and(runContentDue(now), gt(runs.id, after)))
            .orderBy(asc(runs.id))
            .limit(RUN_BATCH);
          // Counted as each commits: a later failure leaves what was removed counted.
          for (const { id } of due)
            if (await removeRunContent(db, id, now)) {
              removed++;
              counts.counter("dispand.retention.removed").add(1, { "dispand.retention.kind": "run" });
            }
          if (due.length < RUN_BATCH) break;
          after = due.at(-1)!.id;
        }
      },
    );
    span.setAttribute("dispand.retention.runs", removed);
    return { runs: removed };
  });
}
