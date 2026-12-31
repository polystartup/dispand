import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingReservations, stepRuns, workspaces } from "../db/schema.ts";
import { inScope, type Scope, SYSTEM } from "../db/scope.ts";
import { stepGrant } from "../runners/grants.ts";
import { limitsOf } from "./limits.ts";
import { type Payer } from "./own-key.ts";
import { periodOf } from "./periods.ts";
import { CLOUD_KINDS, type CloudKind } from "../harnesses/model.ts";
import { planHold, type PlanHold, runnerHold } from "./plan-holds.ts";
import { chargesNothing, priceOf } from "./prices.ts";
import { jobSpent, RESERVATION_TTL_MS, worstCase } from "./reservations.ts";
import { type Applying, limitsFor, noRoom, type PeriodState, periodState, stepOf, type StepSubject } from "./scopes.ts";

// Whether a budget holds work, read at use from the limits in force and the period's totals: nothing
// stores "held" to keep in sync. A step marked `paused` is only told so; the sweep that releases it
// (`Engine.releaseBudgets`) asks here again.

/** Why a limit holds a step's work: a budget, or its limit per Job (`spending/reservations.ts`). */
export type Hold = "budget" | "jobLimit";

/** Why a step waits before its next turn: a limit on its spend, or one on the subscription it runs on (`plan-holds.ts`), its person's own or the runner's login, which cuts no turn. */
export type StepHold = Hold | "planLimit";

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

/** What holds a step now: a plan limit, its limit per Job, or the budgets with no room for its next call (`by`, in lock order), until the latest of their ends. */
export type Held =
  { hold: "planLimit"; plan: PlanHold } | { hold: "jobLimit" } | { hold: "budget"; by: (Applying & { state: PeriodState })[]; until: Date; need: number };

/**
 * Whether the step's next call goes to an endpoint that doesn't charge, before its first call too: on the harness and
 * model `sessionHarness` gives it. A "Match tags" step whose rule hasn't chosen yet has none.
 */
async function callsFree(db: Db | Tx, s: StepSubject): Promise<boolean> {
  const [row] = await db
    .select({ selection: stepRuns.chatSelection, started: stepRuns.harness, matched: stepRuns.matched, snapshot: runs.snapshot })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, s.stepId));
  if (!row) return false;
  const chosen = row.selection ?? (row.started ? { harnessId: row.started.id, model: row.started.model } : row.matched);
  if (chosen) return chargesNothing(db, chosen.harnessId, chosen.model);
  const [agent] = row.snapshot
    ? [row.snapshot]
    : s.agentId
      ? await db.select({ harnessId: agents.harnessId, model: agents.model, modelRule: agents.modelRule }).from(agents).where(eq(agents.id, s.agentId))
      : [];
  return !!agent && !agent.modelRule && chargesNothing(db, agent.harnessId, agent.model);
}

/**
 * What holds the step's model calls now, read at use: once a limit held it, its limit per Job while
 * its next call (`need`) doesn't fit under it; else each budget in force on it (the workspace's,
 * its agent's, its trigger's) whose period is spent or, once a budget held it, has no room
 * for that call. Another step's call never holds it: a new one meets the gate with its own worst
 * case (`Engine.reserveCall`). A step with no harness makes none, so nothing holds it. One on its person's own
 * subscription costs nothing: only their plan limit holds it, and only before a turn. While it has its grant, which
 * ends with its turn, that turn is under way and nothing does; `starting`: the caller is about to start a new
 * one, whatever a lost worker's grant left. Nor does a budget hold one whose model doesn't charge (`callsFree`). One on the workspace's credential that no
 * budget holds waits before a turn for the manager's limit on its runner's own login too (`runnerHold`).
 */
export async function heldBy(db: Db | Tx, stepId: string, now = new Date(), starting = false, payer?: Payer): Promise<Held | null> {
  const found = await stepOf(db, stepId);
  // `payer`: of the harness the call would be on, when that isn't the step's own now: a rule's candidate (`models/resolve.ts`).
  const s = found && payer ? { ...found, ownKey: payer.kind === "owner" } : found;
  if (s?.placement?.kind === "personal") {
    if (!starting && (await stepGrant(db, stepId))) return null;
    const plan = await planHold(db, s.runId, s.placement.enrollmentId, now);
    return plan && { hold: "planLimit", plan };
  }
  if (!s?.harnessId) return null;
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
  if (by.length > 0 && !(await callsFree(db, s))) return { hold: "budget", by, until: new Date(Math.max(...by.map((b) => b.state.end.getTime()))), need };
  const plan = cloud ? null : await runnerHold(db, stepId, now, starting);
  return plan && { hold: "planLimit", plan };
}

/** Whether a limit holds the step's model calls, or its next turn, now, and which kind (`heldBy`). */
export async function budgetHolds(db: Db | Tx, stepId: string, now = new Date(), starting = false, payer?: Payer): Promise<StepHold | null> {
  return (await heldBy(db, stepId, now, starting, payer))?.hold ?? null;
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
    if (noRoom(await periodState(db, s.workspaceId, b, { zone: limits.timeZone, now }), worst))
      return (await callsFree(db, s)) ? null : { hold: "budget", need: worst, by: b };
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
