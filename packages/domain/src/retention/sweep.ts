import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, cases, events, heldRecords, pollItems, runs, triggers, workspaces } from "../db/schema.ts";
import { eachScope, inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { heldDue, removeHeld } from "../imports/held.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { caseDue, deleteCases } from "./cases.ts";
import { afterRun, type RunCursor, runCursor, runOrder } from "./period.ts";
import { removeRunContent, runContentDue } from "./runs.ts";
import { removeRunRecords, runRecordDue } from "./records.ts";
import { eventContentDue, pollContentDue, removeEventContent, removePollContent } from "./triggers.ts";

const traces = tracer("retention");
const counts = meter("retention");

/** Runs read per statement, each emptied in a transaction of its own, so no sweep holds a long lock. */
export const RUN_BATCH = 100;

/** The workspaces with a run, an event, a polled item or a case whose content is due, a run whose record is, or something held past its time, read under SYSTEM from ids, statuses and times only. */
export async function contentSweepScopes(db: Db, now: Date): Promise<Scope[]> {
  const scope = { organizationId: workspaces.organizationId, workspaceId: workspaces.id };
  const lists = await inScope(SYSTEM, () =>
    Promise.all([
      db.selectDistinct(scope).from(runs).innerJoin(workspaces, eq(workspaces.id, runs.workspaceId)).where(runContentDue(now)),
      db.selectDistinct(scope).from(runs).innerJoin(workspaces, eq(workspaces.id, runs.workspaceId)).where(runRecordDue(now)),
      db.selectDistinct(scope).from(events).innerJoin(workspaces, eq(workspaces.id, events.workspaceId)).where(eventContentDue(now)),
      db
        .selectDistinct(scope)
        .from(pollItems)
        .innerJoin(triggers, eq(triggers.id, pollItems.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
        .where(pollContentDue(now)),
      db.selectDistinct(scope).from(cases).innerJoin(workspaces, eq(workspaces.id, cases.workspaceId)).where(caseDue(now)),
      db.selectDistinct(scope).from(heldRecords).innerJoin(workspaces, eq(workspaces.id, heldRecords.workspaceId)).where(heldDue(now)),
    ]),
  );
  return [...new Map(lists.flat().map((s) => [s.workspaceId, s])).values()];
}

/**
 * Removes the content past each organization's content period (`organizations.content_retention_days`),
 * keeping the records (`docs/architecture/retention.md`): per workspace (`eachScope`; once, as is, on a
 * single-tenant database), each due run in its own transaction (`removeRunContent`), through the runs
 * in the order of their end (`afterRun`), `RUN_BATCH` at a time, so a run it skips (locked) waits for the next sweep instead of
 * holding this one. Each run emptied gets its Audit row in the same transaction. Then the values of
 * due events and the content of due polled items, in batches (`triggers.ts`), the cases past their time (`cases.ts`), and last the runs past
 * the Audit's period, deleted with every row of them (`records.ts`).
 */
export async function sweepContent(db: Db, now: Date): Promise<{ runs: number; events: number; items: number; records: number }> {
  return inSpan(traces, "retention.sweep", {}, errorKind, async (span) => {
    let removed = 0;
    let cased = 0;
    let emptied = { events: 0, items: 0, records: 0 };
    await eachScope(
      db,
      (db) => contentSweepScopes(db, now),
      async () => {
        let after: RunCursor | null = null;
        for (;;) {
          const due = await db
            .select(runCursor)
            .from(runs)
            .where(and(runContentDue(now), afterRun(after)))
            .orderBy(...runOrder)
            .limit(RUN_BATCH);
          // Counted as each commits: a later failure leaves what was removed counted.
          for (const { id } of due)
            if (await removeRunContent(db, id, now)) {
              removed++;
              counts.counter("dispand.retention.removed").add(1, { "dispand.retention.kind": "run" });
            }
          if (due.length < RUN_BATCH) break;
          after = due.at(-1)!;
        }
        // Each phase in a span of its own, so a failure says which kind it stopped at.
        const events = await inSpan(traces, "retention.events", {}, errorKind, () => removeEventContent(db, now));
        const items = await inSpan(traces, "retention.poll_items", {}, errorKind, () => removePollContent(db, now));
        cased += await inSpan(traces, "retention.cases", {}, errorKind, () => deleteCases(db, now));
        // Last, the runs past the Audit's period, records and all (`records.ts`).
        const records = await inSpan(traces, "retention.records", {}, errorKind, () => removeRunRecords(db, now));
        // What an import keeps for people who never joined.
        await inSpan(traces, "retention.held", {}, errorKind, () => removeHeld(db, now));
        emptied = { events: emptied.events + events, items: emptied.items + items, records: emptied.records + records };
      },
    );
    span.setAttributes({
      "dispand.retention.runs": removed,
      "dispand.retention.events": emptied.events,
      "dispand.retention.items": emptied.items,
      "dispand.retention.cases": cased,
      "dispand.retention.records": emptied.records,
    });
    return { runs: removed, ...emptied };
  });
}
