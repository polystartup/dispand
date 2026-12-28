import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { cases, runs } from "../db/schema.ts";
import { meter } from "../telemetry/index.ts";
import { notHeld } from "../workspace/gate.ts";
import { runContentUntil } from "./period.ts";
import { audited, CONTENT_BATCH } from "./triggers.ts";

const counts = meter("retention");

// A case (`jobs/cases.ts`) copies its Job's input, and goes when that Job's content would (`cases.content_until`).

/** A case past its time. */
export const caseDue = (now: Date) => lt(cases.contentUntil, now);

/**
 * Held to the end of `tx`: while a case takes its time from the organization's content period (`keep`), that period
 * doesn't change (`change`), so the change finds every case it must move (`organization.setRetention`). An advisory
 * lock, as the workspace's scope only reads its organization's row. Taken before any row.
 */
export const lockContentPeriod = (tx: Tx, organizationId: string, use: "keep" | "change") =>
  tx.execute(
    use === "keep"
      ? sql`select pg_advisory_xact_lock_shared(hashtext(${`dispand:content-period:${organizationId}`}))`
      : sql`select pg_advisory_xact_lock(hashtext(${`dispand:content-period:${organizationId}`}))`,
  );

/** Has each case of a workspace go when its Job's content would here, as those `keep` makes: one loaded from an install whose period may be another. */
export const followJobs = (tx: Tx, workspaceId: string) =>
  tx
    .update(cases)
    .set({ contentUntil: sql`${runContentUntil}` })
    .from(runs)
    .where(and(eq(cases.workspaceId, workspaceId), eq(runs.id, cases.sourceRunId)));

/** Deletes the cases past their time, in batches with their Audit rows, as `removeEventContent` empties events. */
export async function deleteCases(db: Db, now: Date): Promise<number> {
  let removed = 0;
  for (;;) {
    const n = await db.transaction(async (tx) => {
      const due = await tx
        .select({ id: cases.id, workspaceId: cases.workspaceId })
        .from(cases)
        // A held workspace's wait for its release.
        .where(and(caseDue(now), notHeld(cases.workspaceId)))
        .limit(CONTENT_BATCH)
        .for("update", { skipLocked: true });
      if (due.length === 0) return 0;
      await tx.delete(cases).where(
        inArray(
          cases.id,
          due.map((c) => c.id),
        ),
      );
      await audited(tx, due, (cases) => ({ cases }));
      return due.length;
    });
    if (n > 0) counts.counter("dispand.retention.removed").add(n, { "dispand.retention.kind": "case" });
    removed += n;
    if (n < CONTENT_BATCH) return removed;
  }
}
