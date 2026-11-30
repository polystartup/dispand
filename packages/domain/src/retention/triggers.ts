import { and, inArray, isNull, isNotNull, ne, notExists, sql } from "drizzle-orm";
import { INTERACTION, JOB } from "../triggers/model.ts";
import { recordAudit } from "../audit/record.ts";
import type { AuditDetails } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, eventFires, events, pollItems, triggers } from "../db/schema.ts";
import { pastContentPeriod } from "./period.ts";
import { meter } from "../telemetry/index.ts";

const counts = meter("retention");

// What triggers were given, and what retention does with it (`docs/architecture/retention.md`): a
// row change's values (`events.before`, `after`) and a polled item's content (`poll_items.content`).
// The rows stay: an event is the record of a data change, and a polled item stays seen, so it never
// starts a Job again.

/** Rows emptied per transaction, so one sweep never holds a long lock on a large table. */
export const CONTENT_BATCH = 1000;

/** A Job's or a Question's event (`JOB`, `INTERACTION`): ids, kinds and statuses, the record itself, kept as it is. */
const recordOnly = inArray(events.tableId, [JOB, INTERACTION]);

/**
 * An event whose values are due: processed, past its organization's period, and with no fire left
 * that will read them. A record-only one is due too, and only marked, so it leaves the index.
 */
export const eventContentDue = (now: Date) =>
  and(
    isNull(events.contentRemovedAt),
    isNotNull(events.processedAt),
    pastContentPeriod(events.createdAt, events.workspaceId, now),
    notExists(sql`(select 1 from ${eventFires} where ${eventFires.eventId} = ${events.id} and ${eventFires.status} = 'deferred')`),
  );

/** The workspace of a polled item: its trigger's agent's. */
const itemWorkspace = sql`(select ${agents.workspaceId} from ${triggers} join ${agents} on ${agents.id} = ${triggers.agentId} where ${triggers.id} = ${pollItems.triggerId})`;

/** A polled item whose content is due: past its organization's period, and no longer waiting for its Job. */
export const pollContentDue = (now: Date) =>
  and(isNull(pollItems.contentRemovedAt), ne(pollItems.status, "deferred"), pastContentPeriod(pollItems.firstSeen, itemWorkspace, now));

/** One Audit row per workspace for what one batch emptied, in that batch's transaction. */
export async function audited(tx: Tx, removed: { workspaceId: string }[], details: (n: number) => AuditDetails) {
  const perWorkspace = new Map<string, number>();
  for (const { workspaceId } of removed) perWorkspace.set(workspaceId, (perWorkspace.get(workspaceId) ?? 0) + 1);
  for (const [workspaceId, n] of perWorkspace)
    await recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      action: "workspace.contentRemoved",
      resource: { type: "workspace", id: workspaceId },
      details: details(n),
    });
}

/**
 * Empties the values of due events, `CONTENT_BATCH` at a time, each batch locked first (skipping
 * any a tick holds) and recorded in its transaction, until a batch comes back short. Returns how
 * many it emptied.
 */
export async function removeEventContent(db: Db, now: Date): Promise<number> {
  let removed = 0;
  for (;;) {
    const { n, emptied } = await db.transaction(async (tx) => {
      const due = await tx
        .select({ id: events.id, workspaceId: events.workspaceId, tableId: events.tableId })
        .from(events)
        .where(eventContentDue(now))
        .limit(CONTENT_BATCH)
        .for("update", { skipLocked: true });
      if (due.length === 0) return { n: 0, emptied: 0 };
      await tx
        .update(events)
        .set({
          before: sql`case when ${recordOnly} then ${events.before} else '{}'::jsonb end`,
          after: sql`case when ${recordOnly} then ${events.after} else '{}'::jsonb end`,
          contentRemovedAt: now,
        })
        .where(
          inArray(
            events.id,
            due.map((e) => e.id),
          ),
        );
      // The Audit row counts every event the batch marked; the metric, only those that had values to remove.
      await audited(tx, due, (events) => ({ events }));
      return { n: due.length, emptied: due.filter((e) => e.tableId !== JOB && e.tableId !== INTERACTION).length };
    });
    // Counted as each batch commits: a later failure leaves what was removed counted.
    if (emptied > 0) counts.counter("dispand.retention.removed").add(emptied, { "dispand.retention.kind": "event" });
    removed += emptied;
    if (n < CONTENT_BATCH) return removed;
  }
}

/** Empties the content of due polled items, as `removeEventContent` does events. */
export async function removePollContent(db: Db, now: Date): Promise<number> {
  let removed = 0;
  for (;;) {
    const n = await db.transaction(async (tx) => {
      const due = await tx
        .select({ id: pollItems.id, workspaceId: sql<string>`${itemWorkspace}` })
        .from(pollItems)
        .where(pollContentDue(now))
        .limit(CONTENT_BATCH)
        .for("update", { skipLocked: true });
      if (due.length === 0) return 0;
      await tx
        .update(pollItems)
        .set({ content: "", contentRemovedAt: now })
        .where(
          inArray(
            pollItems.id,
            due.map((i) => i.id),
          ),
        );
      await audited(tx, due, (items) => ({ items }));
      return due.length;
    });
    if (n > 0) counts.counter("dispand.retention.removed").add(n, { "dispand.retention.kind": "poll_item" });
    removed += n;
    if (n < CONTENT_BATCH) return removed;
  }
}
