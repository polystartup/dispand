import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { runs, spendingLimits } from "../db/schema.ts";
import { emitLog } from "../telemetry/index.ts";
import { lockedZone, periodOf } from "./periods.ts";

// A deleted trigger's limits: its Jobs, running or paused, stay under its budget until the period
// it was deleted in ends, and keep its limit per Job (`spending/scopes.ts` reads them).

/**
 * Triggers `gone`, deleted in `tx`: their budgets go on holding their Jobs until the end of the
 * period they were deleted in, kept on their rows with the trigger's name (`ends_at`), and each
 * limit per Job is written onto its running Jobs, which keep it. What else they set goes. Called
 * right after the deletion: run locks, then the budget time zone's, never a spending row.
 */
export async function keepTriggerLimits(tx: Tx, workspaceId: string, gone: { id: string; name: string }[], now = new Date()): Promise<void> {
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
