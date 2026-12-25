import { and, inArray, notExists, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { audit, eventFires, events, pollItems, questions, roots, runs } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import { shareHolds } from "../workspace/hold.ts";
import { afterRun, pastRecordPeriod, type RunCursor, runCursor, runOrder, runPast } from "./period.ts";
import { audited } from "./triggers.ts";

// A run's record is kept 730 days (`MIN_RECORD_DAYS`), or as long as the Audit's rows when its
// organization keeps them longer (`audit_retention_days`), so the Audit never lists a run that is
// gone; then it is deleted with every row of it (`docs/architecture/retention.md`): its steps, messages,
// questions, artifacts, queue and kept case go with it (their foreign keys cascade), and what points at it
// from outside it (a poll item, an event's fire, a consult, a file) only loses the link.

const counts = meter("retention");

/** Runs deleted per transaction, so one sweep never holds a long lock. */
export const RECORD_BATCH = 100;

/**
 * A run whose record is past its organization's record period (`pastRecordPeriod`): over and last
 * active before it (`runPast`), no Audit row about it left (a row written since it ended, as its
 * content's removal or a failure seen to, goes with the Audit's own sweep first), and nothing else
 * of it live. No question still to answer (a checkpoint's Approval,
 * which its root waits on; nothing waits on one asked apart, `tools/ask-later.ts`, which goes with its run); no row change it wrote still to match or with a fire deferred (the
 * scheduler reads its writer: never a Job of the agent whose own write it was); no chat root it
 * started with a Job still going, a change still to match or a fire deferred (a checkpoint of that
 * root asks in this chat, `roots.ts`; other roots ask in the Job that reaches it); and no polled
 * item it was a Job of still deferred, or started with a Job still going (its Jobs are what
 * `retryPollItem` counts). A conversation keeps its record while another run points to it: deleting
 * it would take them with it (the key cascades).
 */
export const runRecordDue = (now: Date) =>
  and(
    runPast(pastRecordPeriod, now),
    notExists(sql`(select 1 from ${audit} where ${audit.workspaceId} = ${runs.workspaceId} and ${audit.jobId} = ${runs.id})`),
    notExists(sql`(select 1 from ${questions} where ${questions.runId} = ${runs.id} and ${questions.status} = 'pending' and not ${questions.apart})`),
    // The run itself left out: a chat points to itself.
    notExists(sql`(select 1 from runs inside where inside.conversation_id = ${runs.id} and inside.id <> ${runs.id})`),
    notExists(sql`(select 1 from ${events} where ${events.processedAt} is null and ${events.actorRunId} = ${runs.id})`),
    notExists(
      sql`(select 1 from ${eventFires} join ${events} on ${events.id} = ${eventFires.eventId} where ${eventFires.status} = 'deferred' and ${events.actorRunId} = ${runs.id})`,
    ),
    notExists(sql`(select 1 from ${roots} where ${roots.runId} = ${runs.id} and ${roots.kind} = 'chat' and (
      exists (select 1 from runs other where other.root_id = ${roots.id} and other.status in ('running', 'waiting'))
      or exists (select 1 from ${events} where ${events.rootId} = ${roots.id} and ${events.processedAt} is null)
      or exists (select 1 from ${eventFires} join ${events} on ${events.id} = ${eventFires.eventId} where ${events.rootId} = ${roots.id} and ${eventFires.status} = 'deferred')))`),
    notExists(sql`(select 1 from ${pollItems} where ${pollItems.triggerId} = ${runs.triggerId} and ${pollItems.itemId} = ${runs.causeItemId} and (
      ${pollItems.status} = 'deferred'
      or (${pollItems.status} = 'started' and exists (select 1 from runs held where held.id = ${pollItems.runId} and held.status in ('running', 'waiting')))))`),
  );

/**
 * Deletes the due runs, `RECORD_BATCH` at a time, each batch locked first (skipping any another
 * transaction holds), then deleted while still due, checked again in that statement (an Approval
 * asked since the batch was read keeps its run), with one Audit row per workspace for what went
 * (`workspace.contentRemoved`, the count as `jobs`), in one transaction, until a batch comes back
 * short. Returns how many it deleted.
 */
export async function removeRunRecords(db: Db, now: Date): Promise<number> {
  let removed = 0;
  // Through the due runs in the order of their end (`afterRun`): a run it reads and keeps (held since) isn't read again.
  let after: RunCursor | null = null;
  for (;;) {
    const { read, gone, last } = await db.transaction(async (tx) => {
      const due = await tx
        .select({ ...runCursor, workspaceId: runs.workspaceId })
        .from(runs)
        .where(and(runRecordDue(now), afterRun(after)))
        .orderBy(...runOrder)
        .limit(RECORD_BATCH)
        .for("update", { skipLocked: true });
      if (due.length === 0) return { read: 0, gone: 0, last: after };
      await shareHolds(
        tx,
        due.map((r) => r.workspaceId),
      );
      const gone = await tx
        .delete(runs)
        .where(
          and(
            inArray(
              runs.id,
              due.map((r) => r.id),
            ),
            runRecordDue(now),
          ),
        )
        .returning({ workspaceId: runs.workspaceId });
      await audited(tx, gone, (jobs) => ({ jobs }));
      return { read: due.length, gone: gone.length, last: due.at(-1)! };
    });
    // Counted as each batch commits: a later failure leaves what was removed counted.
    if (gone > 0) counts.counter("dispand.retention.removed").add(gone, { "dispand.retention.kind": "run_record" });
    removed += gone;
    if (read < RECORD_BATCH) return removed;
    after = last;
  }
}
