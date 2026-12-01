import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, stepRuns, workspaces } from "../db/schema.ts";
import { inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";

// Whether a budget holds work, read at use from the limits in force and the period's totals: nothing
// stores "held" to keep in sync. A step marked `paused: "budget"` is only told so; the sweep that
// releases it (`Engine.releaseBudgets`) asks here again.

/** Why a budget holds a step's work. */
export type Hold = "budget";

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/**
 * The workspace's month as its budget sees it now: what it may spend (null with no budget, a
 * top-up of this month added), what it settled, and its spending row, once a call was recorded.
 */
export async function workspaceMonth(db: Db | Tx, workspaceId: string, now = new Date()) {
  const { budget, timeZone } = await limitsOf(db, workspaceId);
  const [row] = await db
    .select({ id: spending.id, settled: spending.settledMicros, topUpCents: spending.topUpCents, periodEnd: spending.periodEnd })
    .from(spending)
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, "workspace"),
        isNull(spending.agentId),
        lte(spending.periodStart, now),
        gt(spending.periodEnd, now),
      ),
    );
  const limitMicros = budget ? (budget.cents + (row?.topUpCents ?? 0)) * MICROS_PER_CENT : null;
  const settledMicros = row?.settled ?? 0;
  const reached = limitMicros !== null && settledMicros >= limitMicros;
  return {
    spendingId: row?.id ?? null,
    limitMicros,
    settledMicros,
    reached,
    // A budget of $0 is reached before any call made the month's row: its end is the month's, in the budget time zone.
    periodEnd: row?.periodEnd ?? (reached ? (await periodOf(db, "month", timeZone, now)).end : null),
  };
}

/**
 * Whether a budget holds the step's model calls now: its workspace's month is spent. A step with no
 * harness makes none, and one on its person's own subscription costs nothing, so neither is held.
 */
export async function budgetHolds(db: Db | Tx, stepId: string, now = new Date()): Promise<Hold | null> {
  const [step] = await db
    .select({ workspaceId: runs.workspaceId, harnessId: stepRuns.harnessId, placement: stepRuns.placement })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepId));
  if (!step?.harnessId || step.placement?.kind === "personal") return null;
  return (await workspaceMonth(db, step.workspaceId, now)).reached ? "budget" : null;
}

/** The workspaces with a step a budget held, read under SYSTEM from ids only: where the release sweep looks (`Engine.releaseBudgets`). */
export function heldScopes(db: Db): Promise<Scope[]> {
  return inScope(SYSTEM, () =>
    db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(sql`${stepRuns.pendingAction}->>'paused' = 'budget'`),
  );
}

/**
 * Whether a budget holds an agent's new trigger work now (its Jobs would wait at their start), and
 * until when at most: its period's end. Its triggers make no Job meanwhile (`Scheduler.room`).
 */
export async function triggerHold(db: Db | Tx, agentId: string, now = new Date()): Promise<{ until: Date } | null> {
  const [agent] = await db.select({ workspaceId: agents.workspaceId }).from(agents).where(eq(agents.id, agentId));
  if (!agent) return null;
  const month = await workspaceMonth(db, agent.workspaceId, now);
  return month.reached && month.periodEnd ? { until: month.periodEnd } : null;
}
