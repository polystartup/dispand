import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { limitJobsOf } from "../access/limit-writes.ts";
import type { Tx } from "../db/client.ts";
import { accessGrants, eventFires, pollItems, runs, spendingLimits, type TriggerAccess, triggers } from "../db/schema.ts";
import { lockFires, lockRuns, lockTriggers } from "../engine/step-rows.ts";
import { emitLog } from "../telemetry/index.ts";
import { recordedNameSql } from "../triggers/access.ts";
import { lockedZone, periodOf } from "./periods.ts";

// A deleted trigger's limits: its Jobs, running or paused, stay under its budget until the period
// it was deleted in ends, and keep its limit per Job (`spending/scopes.ts` reads them).

/**
 * Deletes triggers `ids` of `workspaceId` in `tx`, then keeps their limits (`keepTriggerLimits`).
 * Their rows, every run made from them and their fires first, in the order every path that locks
 * several takes them (`lockTriggers` in `engine/step-rows.ts`), so the delete's foreign keys, which
 * clear their runs' trigger and drop their fires in table order, only meet rows already held: a
 * stop, an answer or a checkpoint's decline locking some of them waits instead of deadlocking. Gives each as records name it.
 */
export async function deleteTriggers(tx: Tx, workspaceId: string, ids: string[]): Promise<{ id: string; name: string; access: TriggerAccess }[]> {
  if (ids.length === 0) return [];
  await lockTriggers(tx, inArray(triggers.id, ids));
  await lockRuns(tx, [], inArray(runs.triggerId, ids));
  await lockFires(tx, { items: inArray(pollItems.triggerId, ids), fires: inArray(eventFires.triggerId, ids) }, "update");
  await limitJobsOf(tx, { trigger: ids });
  const gone = await tx.delete(triggers).where(inArray(triggers.id, ids)).returning({ id: triggers.id, name: recordedNameSql, access: triggers.access });
  await keepTriggerLimits(tx, workspaceId, gone);
  // Their lists go with them: nothing else holds a grant to their ids.
  await tx.delete(accessGrants).where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.itemType, "trigger"), inArray(accessGrants.itemId, ids)));
  return gone;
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
