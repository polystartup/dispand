import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runs, spending, spendingReservations, stepRuns, workspaces } from "../db/schema.ts";
import { inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { priceOf } from "./prices.ts";
import { jobLimitOf, RESERVATION_TTL_MS, worstCase } from "./reservations.ts";

// Whether a budget holds work, read at use from the limits in force and the period's totals: nothing
// stores "held" to keep in sync. A step marked `paused` is only told so; the sweep that releases it
// (`Engine.releaseBudgets`) asks here again.

/** Why a limit holds a step's work: a budget, or its limit per Job (`spending/reservations.ts`). */
export type Hold = "budget" | "jobLimit";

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
  // The worst case of the smallest call it holds (`need`).
  const [held] =
    limitMicros === null
      ? []
      : await db
          .select({ need: sql<string | null>`min((${stepRuns.pendingAction}->>'need')::bigint)` })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ["running", "waiting"]), sql`${stepRuns.pendingAction}->>'paused' = 'budget'`));
  const need = held?.need == null ? null : Number(held.need);
  // Spent: nothing left, which holds every new step at its start (`budgetHolds`) and a trigger's new Jobs (`triggerHold`).
  const spent = limitMicros !== null && settledMicros >= limitMicros;
  // Reached, as it is told: its settled spend leaves no room for the smallest call it holds.
  const reached = limitMicros !== null && (spent || (need !== null && settledMicros + need > limitMicros));
  return {
    spendingId: row?.id ?? null,
    limitMicros,
    settledMicros,
    spent,
    reached,
    need,
    // A budget of $0 is reached before any call made the month's row: its end is the month's, in the budget time zone.
    periodEnd: row?.periodEnd ?? (reached ? (await periodOf(db, "month", timeZone, now)).end : null),
  };
}

/**
 * Whether a limit holds the step's model calls now: its workspace's month is spent, or, once a
 * limit held it, its own next call (`need`) still doesn't fit under its limit per Job or the
 * budget. Another step's call never holds it: a new one meets the gate with its own worst case
 * (`Engine.reserveCall`). A step with no harness makes none, and one on its person's own
 * subscription costs nothing, so neither is held.
 */
export async function budgetHolds(db: Db | Tx, stepId: string, now = new Date()): Promise<Hold | null> {
  const [step] = await db
    .select({
      workspaceId: runs.workspaceId,
      harnessId: stepRuns.harnessId,
      kind: harnesses.kind,
      placement: stepRuns.placement,
      pendingAction: stepRuns.pendingAction,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .where(eq(stepRuns.id, stepId));
  if (!step?.harnessId || step.placement?.kind === "personal") return null;
  const paused = step.pendingAction?.paused;
  const call = step.pendingAction?.call;
  // Its next call at the price in force now: a model priced or marked free meanwhile lets it go.
  const cloud = step.kind && (CLOUD_KINDS as readonly string[]).includes(step.kind) ? (step.kind as CloudKind) : null;
  const need =
    paused !== "budget" && paused !== "jobLimit"
      ? 0
      : call && cloud
        ? worstCase(await priceOf(db, { id: step.harnessId, kind: cloud }, call.model), call.tokens, call.cap)
        : (step.pendingAction?.need ?? 0);
  if (paused === "jobLimit") {
    const job = await jobLimitOf(db, stepId);
    if (job && job.spentMicros + need > job.limitMicros) return "jobLimit";
  }
  const { limitMicros, settledMicros } = await workspaceMonth(db, step.workspaceId, now);
  return limitMicros !== null && (settledMicros >= limitMicros || settledMicros + need > limitMicros) ? "budget" : null;
}

/**
 * Whether a limit has no room for a call of `worst` after what was settled, read without locking
 * anything: its limit per Job, else its workspace's budget. The engine asks it, under the step's
 * lock, before it locks any spending row (`Engine.reserveCall`), so giving back the step's slot
 * never takes a harness lock after one.
 */
export async function callHeld(db: Db | Tx, stepId: string, worst: number, now = new Date()): Promise<{ hold: Hold; need: number } | null> {
  const [step] = await db
    .select({ workspaceId: runs.workspaceId, harnessId: stepRuns.harnessId, placement: stepRuns.placement })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepId));
  if (!step?.harnessId || step.placement?.kind === "personal") return null;
  const job = await jobLimitOf(db, stepId);
  if (job && job.spentMicros + worst > job.limitMicros) return { hold: "jobLimit", need: worst };
  const { limitMicros, settledMicros } = await workspaceMonth(db, step.workspaceId, now);
  return limitMicros !== null && (settledMicros >= limitMicros || settledMicros + worst > limitMicros) ? { hold: "budget", need: worst } : null;
}

/** The workspaces with a reservation older than any call, read under SYSTEM from ids and times only: where the tick releases them. */
export function staleReservationScopes(db: Db, now: Date): Promise<Scope[]> {
  return inScope(SYSTEM, () =>
    db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(spendingReservations)
      .innerJoin(workspaces, eq(workspaces.id, spendingReservations.workspaceId))
      .where(sql`${spendingReservations.createdAt} < ${new Date(now.getTime() - RESERVATION_TTL_MS).toISOString()}::timestamptz`),
  );
}

/**
 * The workspaces with a step a limit held, read under SYSTEM from ids only: where the release sweep
 * looks (`Engine.releaseBudgets`). One held at its limit per Job is looked at too: no reset lets it
 * go, but a budget may hold it as well once its limit is raised.
 */
export function heldScopes(db: Db): Promise<Scope[]> {
  return inScope(SYSTEM, () =>
    db
      .selectDistinct({ organizationId: workspaces.organizationId, workspaceId: workspaces.id })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit')`),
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
  return month.spent && month.periodEnd ? { until: month.periodEnd } : null;
}
