import { and, countDistinct, eq, gte, inArray, isNull, lt, max, type SQLWrapper, sql } from "drizzle-orm";
import type { AuditDetails } from "../audit/model.ts";
import { recordAudit, recordAuditAfter } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { audit, runs, spending, spendingCalls, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { emitLog, meter, untraced } from "../telemetry/index.ts";
import type { PendingAction } from "../db/jsonb.ts";
import type { BudgetPeriod } from "../db/schema.ts";
import type { Hold } from "./holds.ts";
import { budgetOf, openReached, reopenFor } from "./items.ts";
import { lockedZone } from "./periods.ts";
import type { PlanHold } from "./plan-holds.ts";
import { type Applying, noRoom, periodState, type Subject } from "./scopes.ts";

// What a budget's holds tell: a Job paused at it, once per pause (the step's mark, never the
// Audit trail, says it was told); the budget reached, once per period (again once a top-up or a
// raise let its item go), claimed on its spending row; and its work going on again.

const counts = meter("spending");

/** Millionths of a dollar as whole cents, rounded up: a spend is never told below what it was. */
const toCents = (micros: number) => Math.ceil(micros / 10_000);

/** Why held work went on: its period reset, its budget was raised, removed or topped up, or its person continued past their plan limit. */
export type ResumedWhy = "reset" | "raise" | "removal" | "top-up" | "continue";

/** A Job's limit per Job and what it spent, in millionths of a dollar (`spending/reservations.ts`). */
export type JobSpend = { limitMicros: number; spentMicros: number };

/** Whose budget a row is about, as the step's mark keeps it (`PendingAction.by`); `job` for a limit per Job. */
export type HeldBy = { scope: "workspace" | "agent" | "trigger"; id?: string; period: BudgetPeriod } | { scope: "job"; agentId?: string };

/**
 * A step newly held by a budget (`scope`: whose, the workspace's by default), or by its limit per
 * Job (`job`): its Job's `job.paused`. A workflow run's step writes none, as no workflow step does.
 */
export async function recordPaused(tx: Tx, stepId: string, reason: Hold, job?: JobSpend, scope: Subject["scope"] = "workspace"): Promise<void> {
  counts.counter("dispand.spending.pauses", { description: "Steps a budget held" }).add(1, { "dispand.pause.reason": reason });
  emitLog("spending", "info", "step held at a budget", { "dispand.step.id": stepId, "dispand.pause.reason": reason });
  await recordStepPaused(tx, stepId, job ? { reason, scope: "job", limit: toCents(job.limitMicros), spent: toCents(job.spentMicros) } : { reason, scope });
}

/** A step whose turn its runner paused as it stopped (protocol 63): its Job's `job.paused`, naming the runner. */
export async function recordRunnerPaused(tx: Tx, stepId: string, runnerId: string): Promise<void> {
  counts.counter("dispand.runner.drain_pauses", { description: "Turns a stopping runner paused" }).add(1);
  emitLog("runners", "info", "turn paused by its stopping runner", { "dispand.step.id": stepId, "dispand.runner.id": runnerId });
  await recordStepPaused(tx, stepId, { reason: "runner", runnerId });
}

/** Whose plan limit a row is about, when it is a manager's on a runner's own login: that runner. A person's own says nothing. */
const ofLogin = (runnerId: string | undefined): AuditDetails => (runnerId ? { scope: "runner", runnerId } : {});

/** A step newly held at a plan limit: its Job's `job.paused`, with the window that holds it and none of its figures. */
export async function recordPlanPaused(tx: Tx, stepId: string, plan: PlanHold): Promise<void> {
  countPlanHold(plan.harness, "held");
  emitLog("spending", "info", "step held at a plan limit", { "dispand.step.id": stepId, "dispand.harness.kind": plan.harness });
  await recordStepPaused(tx, stepId, { reason: "planLimit", ...ofLogin(plan.runnerId), window: plan.window });
}

/** A step a plan limit held, let go (at a reset, or its limit raised or removed), or let past it by its person. */
export const countPlanHold = (harness: PlanHold["harness"], result: "held" | "released" | "overridden") =>
  counts
    .counter("dispand.plan_limit.holds", { description: "Steps a plan limit held, and what let them go on" })
    .add(1, { "dispand.harness.kind": harness, "dispand.result": result });

/** A step paused, whatever for: its Job's `job.paused`. */
export async function recordStepPaused(tx: Tx, stepId: string, details: AuditDetails): Promise<void> {
  const [run] = await tx
    .select({ id: runs.id, workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId, source: runs.source })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepId));
  if (run?.source !== "agent") return;
  await recordAudit(tx, {
    workspaceId: run.workspaceId,
    ownerId: run.ownerId,
    actor: { type: "job", runId: run.id },
    agentId: run.agentId,
    jobId: run.id,
    action: "job.paused",
    resource: { type: "job", id: run.id },
    details,
  });
}

/** When each of `jobs` last paused, from its `job.paused`: none for a workflow run, which writes none. */
export async function lastPaused(db: Db | Tx, workspaceId: string, jobs: string[] | SQLWrapper): Promise<Map<string | null, Date | null>> {
  const rows = await db
    .select({ jobId: audit.jobId, at: max(audit.at) })
    .from(audit)
    .where(and(eq(audit.workspaceId, workspaceId), eq(audit.action, "job.paused"), inArray(audit.jobId, jobs)))
    .groupBy(audit.jobId);
  return new Map(rows.map((r) => [r.jobId, r.at]));
}

/** The steps of a workspace's active runs a budget's subject holds, by the mark (`PendingAction.by`): the workspace's own when it names none. */
export function heldByMark(by: Exclude<HeldBy, { scope: "job" }>) {
  return by.scope === "workspace"
    ? sql`${stepRuns.pendingAction}->>'paused' = 'budget' and coalesce(${stepRuns.pendingAction}->'by'->>'scope', 'workspace') = 'workspace'`
    : sql`${stepRuns.pendingAction}->>'paused' = 'budget' and ${stepRuns.pendingAction}->'by'->>'scope' = ${by.scope} and ${stepRuns.pendingAction}->'by'->>'id' = ${by.id ?? ""}`;
}

/** A budget of `workspaceId` whose work goes on, told once: its subject, whatever name its Jobs kept for it (a trigger or an agent renamed between them). */
export function subjectKey(workspaceId: string, by: HeldBy): string {
  return JSON.stringify([
    workspaceId,
    by.scope,
    "id" in by ? by.id : null,
    "period" in by ? by.period : null,
    by.scope === "job" ? (by.agentId ?? null) : null,
  ]);
}

/** Two marks' `by`, field by field: JSONB keeps an object's keys in its own order, so their text differs. */
export const sameBy = (a: PendingAction["by"], b: PendingAction["by"]) =>
  (["scope", "id", "period", "name", "never"] as const).every((k) => (a?.[k] ?? null) === (b?.[k] ?? null));

/** A budget's subject as a mark and an Audit row name it. */
export const byOf = (b: Applying): Exclude<HeldBy, { scope: "job" }> =>
  b.scope === "workspace"
    ? { scope: "workspace", period: b.budget.period }
    : { scope: b.scope, id: b.scope === "agent" ? b.agentId : b.triggerId, period: b.budget.period };

/**
 * The budget a hold names (`named`), as it is in force now, reached in its current period: claimed
 * on its spending row (`reached_at`, the row made first for a budget reached before any call), so
 * however many steps it holds, it is told once per period, and again once a top-up or a raise let
 * its item go (`spending/items.ts`), with its amounts by kind, what the next call could cost
 * (`needMicros`, when a call was held) and the Jobs it holds then. An agent's names the agent. Told
 * already, the hold of a person's own chat or button Job (`runId`) may open its item again (`reopenFor`).
 */
export async function recordReached(
  tx: Tx,
  workspaceId: string,
  named: Applying,
  needMicros?: number | null,
  { now = new Date(), runId }: { now?: Date; runId?: string } = {},
): Promise<boolean> {
  const zone = await lockedZone(tx, workspaceId);
  // The period's row first, locked, then the budget in force read at use (none once removed, another
  // once its period kind changed): a change committed before is read here, one committed after
  // finds this reach told and lets its item go (`closeRelieved`).
  await periodState(tx, workspaceId, named, { zone, now, lock: true });
  const budget = await budgetOf(tx, workspaceId, named, now);
  if (!budget || budget.period !== named.budget.period) return false;
  const b: Applying = { ...named, budget };
  const state = await periodState(tx, workspaceId, b, { zone, now });
  // A raise or a top-up committed since the hold left room for its call: nothing was reached, and the period's reach stays to be told.
  if (!noRoom(state, needMicros ?? 0)) return false;
  const [claimed] = await tx
    .update(spending)
    // At the instant its period was chosen by, so it reads as within that period.
    .set({ reachedAt: now })
    .where(and(eq(spending.id, state.id!), isNull(spending.reachedAt)))
    .returning({ settled: spending.settledMicros, start: spending.periodStart, end: spending.periodEnd, reachedAt: spending.reachedAt });
  const [row] = claimed
    ? [claimed]
    : await tx
        .select({ settled: spending.settledMicros, start: spending.periodStart, end: spending.periodEnd, reachedAt: spending.reachedAt })
        .from(spending)
        .where(eq(spending.id, state.id!));
  const reach = async () => {
    const [plan] = await tx
      .select({ micros: sql<string>`coalesce(sum(${spendingCalls.costMicros}), 0)` })
      .from(spendingCalls)
      .where(
        and(
          eq(spendingCalls.workspaceId, workspaceId),
          eq(spendingCalls.planLogin, true),
          gte(spendingCalls.at, row!.start!),
          lt(spendingCalls.at, row!.end!),
          b.scope === "agent" ? eq(spendingCalls.agentId, b.agentId) : b.scope === "trigger" ? eq(spendingCalls.triggerId, b.triggerId) : undefined,
        ),
      );
    return {
      spendingId: state.id!,
      start: row!.start!,
      end: row!.end!,
      limitMicros: state.limitMicros,
      settledMicros: row!.settled,
      subscriptionMicros: Number(plan?.micros ?? 0),
      needMicros: needMicros ?? null,
      reachedAt: row!.reachedAt,
    };
  };
  if (!claimed) {
    if (runId) await reopenFor(tx, workspaceId, b, await reach(), { runId, now });
    return false;
  }
  const told = await reach();
  const by = byOf(b);
  const [held] = await tx
    .select({ n: countDistinct(stepRuns.runId) })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), heldByMark(by)));
  // About the budget, not the Job whose call reached it (a private conversation, maybe): it keeps no trace.
  await untraced(() =>
    recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: { type: "scheduler" },
      agentId: b.scope === "agent" ? b.agentId : null,
      action: "budget.reached",
      resource: { type: "budget" },
      details: {
        scope: b.scope,
        // A trigger's budget names the trigger, as its Jobs keep it (deleted, maybe).
        ...(b.scope === "trigger" ? { triggerId: b.triggerId, ...(b.name ? { triggerName: b.name } : {}) } : {}),
        period: b.budget.period,
        limit: toCents(state.limitMicros),
        spent: toCents(claimed.settled),
        subscriptionUse: toCents(told.subscriptionMicros),
        ...(needMicros != null ? { reserve: toCents(needMicros) } : {}),
        jobs: held?.n ?? 0,
      },
    }),
  );
  counts
    .counter("dispand.spending.reached", { description: "Budgets reached: once per period, and again once a top-up or a raise let its item go" })
    .add(1, { "dispand.spending.scope": b.scope });
  emitLog("spending", "info", "budget reached", { "dispand.spending.scope": b.scope });
  await openReached(tx, workspaceId, b, told, { now });
  return true;
}

/**
 * A Job held at its limit per Job: `budget.jobLimitReached`, with the limit, what it spent and what
 * its next call could cost (`needMicros`). Told once per pause, from the step's mark, as `job.paused`
 * is. Chats have no such limit.
 */
export async function recordJobLimitReached(tx: Tx, stepId: string, job: JobSpend, needMicros: number): Promise<void> {
  const [run] = await tx
    .select({ id: runs.id, workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId, source: runs.source })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepId));
  // A workflow run's step writes none, as it writes no `job.paused`: the run is its person's.
  if (run?.source !== "agent") return;
  await recordAudit(tx, {
    workspaceId: run.workspaceId,
    ownerId: run.ownerId,
    actor: { type: "job", runId: run.id },
    agentId: run.agentId,
    jobId: run.id,
    action: "budget.jobLimitReached",
    resource: { type: "budget" },
    details: { scope: "job", limit: toCents(job.limitMicros), spent: toCents(job.spentMicros), reserve: toCents(needMicros) },
  });
  counts
    .counter("dispand.spending.reached", { description: "Budgets reached: once per period, and again once a top-up or a raise let its item go" })
    .add(1, { "dispand.spending.scope": "job" });
}

/**
 * Work a budget held going on again (`by`: whose, as the steps' marks named it; `job` for a limit
 * per Job): `jobs` of its runs, and why. Written once their release has run.
 */
export async function recordResumed(db: Db, workspaceId: string, by: HeldBy, jobs: number, why: ResumedWhy): Promise<void> {
  await recordAuditAfter(db, {
    workspaceId,
    ownerId: null,
    actor: { type: "scheduler" },
    // An agent's budget, or the limit per Job of the agent whose Jobs go on.
    agentId: by.scope === "agent" ? (by.id ?? null) : by.scope === "job" ? (by.agentId ?? null) : null,
    action: "budget.resumed",
    resource: { type: "budget" },
    details: { scope: by.scope, ...(by.scope === "trigger" && by.id ? { triggerId: by.id } : {}), ...("period" in by ? { period: by.period } : {}), why, jobs },
  });
  counts.counter("dispand.spending.resumed", { description: "Steps a budget released" }).add(jobs, { "dispand.spending.why": why });
  emitLog("spending", "info", "budget released work", { "dispand.spending.why": why, "dispand.spending.resumed": jobs });
}

/** Work a plan limit held going on again, as `recordResumed` tells a budget's: a person's own in their list alone (`audit/list.ts`), a runner's login's (`runnerId`) in the workspace's. */
export async function recordPlanResumed(
  db: Db,
  workspaceId: string,
  { userId, harness, runnerId }: { userId: string | null; harness: PlanHold["harness"]; runnerId?: string | undefined },
  jobs: number,
  why: ResumedWhy,
): Promise<void> {
  await recordAuditAfter(db, {
    workspaceId,
    ownerId: userId,
    actor: { type: "scheduler" },
    action: "budget.resumed",
    resource: { type: "budget" },
    details: { setting: "plan-limit", ...ofLogin(runnerId), harnessKind: harness, why, jobs },
  });
  emitLog("spending", "info", "plan limit released work", { "dispand.harness.kind": harness, "dispand.spending.why": why, "dispand.spending.resumed": jobs });
}
