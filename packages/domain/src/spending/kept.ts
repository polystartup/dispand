import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { runs, spendingLimits, triggers } from "../db/schema.ts";
import { emitLog } from "../telemetry/index.ts";
import { lockedZone, periodOf } from "./periods.ts";

// A deleted trigger's limits: its Jobs, running or paused, stay under its budget until the period
// it was deleted in ends, and keep its limit per Job (`spending/scopes.ts` reads them).

/**
 * Deletes triggers `ids` of `workspaceId` in `tx`, then keeps their limits (`keepTriggerLimits`).
 * Their rows first, as an agent's deletion and the scheduler take them, then every run made from
 * them in the order the engine locks runs (`Engine.lockRuns`: by depth in their chain of consults,
 * then by id), so the delete's foreign key, which clears their runs' trigger in table order, only
 * meets runs already held: a stop or an answer locking some of them waits instead of deadlocking.
 */
export async function deleteTriggers(tx: Tx, workspaceId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.select({ id: triggers.id }).from(triggers).where(inArray(triggers.id, ids)).orderBy(triggers.id).for("update");
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(inArray(runs.triggerId, ids))
    // Ids compared byte by byte (`collate "C"`), as the engine compares them, whatever the database's collation.
    .orderBy(sql`coalesce((${runs.cause}->>'depth')::int, 0)`, sql`${runs.id} collate "C"`)
    .for("no key update");
  const gone = await tx.delete(triggers).where(inArray(triggers.id, ids)).returning({ id: triggers.id, name: triggers.name });
  await keepTriggerLimits(tx, workspaceId, gone);
}

/**
 * Triggers `gone`, deleted in `tx`: their budgets go on holding their Jobs until the end of the
 * period they were deleted in, kept on their rows with the trigger's name (`ends_at`), and each
 * limit per Job is written onto its running Jobs, which keep it. What else they set goes. Called
 * right after the deletion: run locks, then the budget time zone's, never a spending row.
 */
async function keepTriggerLimits(tx: Tx, workspaceId: string, gone: { id: string; name: string }[], now = new Date()): Promise<void> {
  if (gone.length === 0) return;
  const set = await tx
    .select()
    .from(spendingLimits)
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.scope, "trigger"),
        inArray(
          spendingLimits.triggerId,
          gone.map((t) => t.id),
        ),
      ),
    );
  for (const limit of set.filter((l) => l.kind === "jobLimit" && l.amountCents !== null))
    await tx
      .update(runs)
      .set({ jobLimitCents: limit.amountCents })
      .where(and(eq(runs.jobTriggerId, limit.triggerId!), inArray(runs.status, ["running", "waiting"]), isNull(runs.jobLimitCents)));
  const kept = set.filter((l) => l.kind === "budget" && l.amountCents !== null && l.period && !l.endsAt);
  if (kept.length > 0) {
    const zone = await lockedZone(tx, workspaceId);
    for (const budget of kept) {
      const { end } = await periodOf(tx, budget.period!, zone, now);
      await tx
        .update(spendingLimits)
        .set({ name: gone.find((t) => t.id === budget.triggerId)!.name, endsAt: end })
        .where(eq(spendingLimits.id, budget.id));
    }
  }
  const keptIds = kept.map((b) => b.id);
  await tx.delete(spendingLimits).where(
    and(
      eq(spendingLimits.workspaceId, workspaceId),
      eq(spendingLimits.scope, "trigger"),
      inArray(
        spendingLimits.triggerId,
        gone.map((t) => t.id),
      ),
      isNull(spendingLimits.endsAt),
      keptIds.length > 0 ? notInArray(spendingLimits.id, keptIds) : undefined,
    ),
  );
  emitLog("spending", "info", "deleted triggers' budgets kept", { "dispand.spending.kept": kept.length });
}
