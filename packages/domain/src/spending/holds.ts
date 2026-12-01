import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingReservations, stepRuns, workspaces } from "../db/schema.ts";
import { inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { priceOf } from "./prices.ts";
import { jobSpent, RESERVATION_TTL_MS, worstCase } from "./reservations.ts";
import { type Applying, limitsFor, noRoom, type PeriodState, periodState, stepOf } from "./scopes.ts";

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
  // The worst case of the smallest call it holds (`need`): of the steps the workspace's budget held.
  const [held] =
    limitMicros === null
      ? []
      : await db
          .select({ need: sql<string | null>`min((${stepRuns.pendingAction}->>'need')::bigint)` })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .where(
            and(
              eq(runs.workspaceId, workspaceId),
              inArray(runs.status, ["running", "waiting"]),
              sql`${stepRuns.pendingAction}->>'paused' = 'budget'`,
              sql`coalesce(${stepRuns.pendingAction}->'by'->>'scope', 'workspace') = 'workspace'`,
            ),
          );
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

/** What holds a step now: its limit per Job, or the budgets with no room for its next call (`by`, in lock order), until the latest of their ends. */
export type Held = { hold: "jobLimit" } | { hold: "budget"; by: (Applying & { state: PeriodState })[]; until: Date; need: number };

/**
 * What holds the step's model calls now, read at use: once a limit held it, its limit per Job while
 * its next call (`need`) doesn't fit under it; else each budget in force on it (the workspace's,
 * its agent's, its trigger's, its person's Stem's) whose period is spent or, once a budget held it, has no room
 * for that call. Another step's call never holds it: a new one meets the gate with its own worst
 * case (`Engine.reserveCall`). A step with no harness makes none, and one on its person's own
 * subscription costs nothing, so neither is held.
 */
export async function heldBy(db: Db | Tx, stepId: string, now = new Date()): Promise<Held | null> {
  const s = await stepOf(db, stepId);
  if (!s?.harnessId || s.placement?.kind === "personal") return null;
  const paused = s.pendingAction?.paused;
  const call = s.pendingAction?.call;
  // Its next call at the price in force now: a model priced or marked free meanwhile lets it go.
  const cloud = s.kind && (CLOUD_KINDS as readonly string[]).includes(s.kind) ? (s.kind as CloudKind) : null;
  const need =
    paused !== "budget" && paused !== "jobLimit"
      ? 0
      : call && cloud
        ? worstCase(await priceOf(db, { id: s.harnessId, kind: cloud }, call.model), call.tokens, call.cap)
        : (s.pendingAction?.need ?? 0);
  const limits = await limitsFor(db, s, now);
  // Held by a limit, whichever: its limit per Job is read too, so a step a budget held is not let go
  // while its Job is past a limit lowered meanwhile (its next call would only be held again).
  const held = paused === "budget" || paused === "jobLimit";
  if (held && limits.jobLimitCents !== null && (await jobSpent(db, s, stepId)) + need > limits.jobLimitCents * MICROS_PER_CENT) return { hold: "jobLimit" };
  const by: (Applying & { state: PeriodState })[] = [];
  for (const b of limits.budgets) {
    const state = await periodState(db, s.workspaceId, b, { zone: limits.timeZone, now });
    if (noRoom(state, need)) by.push({ ...b, state });
  }
  return by.length === 0 ? null : { hold: "budget", by, until: new Date(Math.max(...by.map((b) => b.state.end.getTime()))), need };
}

/** Whether a limit holds the step's model calls now, and which kind (`heldBy`). */
export async function budgetHolds(db: Db | Tx, stepId: string, now = new Date()): Promise<Hold | null> {
  return (await heldBy(db, stepId, now))?.hold ?? null;
}

/**
 * Whether a limit has no room for a call of `worst` after what was settled, read without locking
 * anything: its limit per Job, else the first budget in force on it (`by`). The engine asks it,
 * under the step's lock, before it locks any spending row (`Engine.reserveCall`), so giving back the
 * step's slot never takes a harness lock after one. It reads as the gate does (`decide`).
 */
export async function callHeld(db: Db | Tx, stepId: string, worst: number, now = new Date()): Promise<{ hold: Hold; need: number; by?: Applying } | null> {
  const s = await stepOf(db, stepId);
  if (!s?.harnessId || s.placement?.kind === "personal") return null;
  const limits = await limitsFor(db, s, now);
  if (limits.jobLimitCents !== null && (await jobSpent(db, s, stepId)) + worst > limits.jobLimitCents * MICROS_PER_CENT)
    return { hold: "jobLimit", need: worst };
  for (const b of limits.budgets)
    if (noRoom(await periodState(db, s.workspaceId, b, { zone: limits.timeZone, now }), worst)) return { hold: "budget", need: worst, by: b };
  return null;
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
      // As the sweep reads them: open steps of runs still going, whatever mark an ended one kept.
      .where(and(activeRun, inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit')`)),
  );
}

/**
 * Whether a budget holds a trigger's new work now (its Jobs would wait at their start: a spent
 * workspace's, agent's, trigger's or Stem's period), and until when at most: the latest of their
 * ends. It makes no Job meanwhile (`Scheduler.room`).
 */
export async function triggerHold(db: Db | Tx, trigger: { id: string; name: string; agentId: string }, now = new Date()): Promise<{ until: Date } | null> {
  const { agentId } = trigger;
  const [agent] = await db
    .select({ workspaceId: agents.workspaceId, builtIn: agents.builtIn, ownerId: agents.ownerId })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent) return null;
  // Its new Jobs' budgets: the workspace's, the agent's, or its person's Stem's.
  const stem = agent.builtIn === "assistant";
  const limits = await limitsFor(
    db,
    { workspaceId: agent.workspaceId, agentId, stem, ownerId: agent.ownerId, chat: false, placement: null, trigger: { id: trigger.id, name: trigger.name } },
    now,
  );
  let until: Date | null = null;
  for (const b of limits.budgets) {
    const state = await periodState(db, agent.workspaceId, b, { zone: limits.timeZone, now });
    if (noRoom(state, 0) && (!until || state.end > until)) until = state.end;
  }
  return until ? { until } : null;
}
