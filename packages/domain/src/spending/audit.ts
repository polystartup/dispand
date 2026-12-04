import { and, countDistinct, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { recordAudit, recordAuditAfter } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { emitLog, meter, untraced } from "../telemetry/index.ts";
import type { PendingAction } from "../db/jsonb.ts";
import type { BudgetPeriod } from "../db/schema.ts";
import type { Hold } from "./holds.ts";
import { budgetOf, openReached, reopenFor } from "./items.ts";
import { lockedZone } from "./periods.ts";
import { type Applying, noRoom, periodState, type Subject } from "./scopes.ts";

// What a budget's holds tell: a Job paused at it, once per pause (the step's mark, never the
// Audit trail, says it was told); the budget reached, once per period (again once a top-up or a
// raise let its item go), claimed on its spending row; and its work going on again. A person's Stem's work is told by the `stem` actor, whose row
// the writer keeps free of any person, Job or amount (`audit/record.ts`).

const counts = meter("spending");

/** Millionths of a dollar as whole cents, rounded up: a spend is never told below what it was. */
const toCents = (micros: number) => Math.ceil(micros / 10_000);

/** Why held work went on: its period reset, or its budget was raised, removed or topped up. */
export type ResumedWhy = "reset" | "raise" | "removal" | "top-up";

/** A Job's limit per Job and what it spent, in millionths of a dollar (`spending/reservations.ts`). */
export type JobSpend = { limitMicros: number; spentMicros: number };

/** Whose budget a row is about, as the step's mark keeps it (`PendingAction.by`); `job` for a limit per Job. */
export type HeldBy = { scope: "workspace" | "agent" | "trigger" | "stem"; id?: string; period: BudgetPeriod } | { scope: "job"; agentId?: string };

/**
 * A step newly held by a budget (`scope`: whose, the workspace's by default), or by its limit per
 * Job (`job`): its Job's `job.paused`. A person's Stem's names no one. A workflow run's step writes
 * none, as no workflow step does.
 */
export async function recordPaused(tx: Tx, stepId: string, reason: Hold, job?: JobSpend, scope: Subject["scope"] = "workspace"): Promise<void> {
  const [run] = await tx
    .select({ id: runs.id, workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId, source: runs.source, builtIn: agents.builtIn })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(stepRuns.id, stepId));
  if (!run) return;
  counts.counter("dispand.spending.pauses", { description: "Steps a budget held" }).add(1, { "dispand.pause.reason": reason });
  emitLog("spending", "info", "step held at a budget", { "dispand.step.id": stepId, "dispand.pause.reason": reason });
  if (run.source !== "agent") return;
  const details = job ? ({ reason, scope: "job", limit: toCents(job.limitMicros), spent: toCents(job.spentMicros) } as const) : ({ reason, scope } as const);
  if (run.builtIn === "assistant") {
    await recordAudit(tx, { workspaceId: run.workspaceId, ownerId: null, actor: { type: "stem" }, action: "job.paused", resource: { type: "job" }, details });
    return;
  }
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
    : { scope: b.scope, id: b.scope === "agent" ? b.agentId : b.scope === "trigger" ? b.triggerId : b.personId, period: b.budget.period };

/**
 * The budget a hold names (`named`), as it is in force now, reached in its current period: claimed
 * on its spending row (`reached_at`, the row made first for a budget reached before any call), so
 * however many steps it holds, it is told once per period, and again once a top-up or a raise let
 * its item go (`spending/items.ts`), with its amounts by kind, what the next call could cost
 * (`needMicros`, when a call was held) and the Jobs it holds then. An agent's names the agent; a
 * person's Stem's is told by the `stem` actor, with no person or amount. Told already, the hold of a
 * person's own chat or button Job (`runId`) may open its item again (`reopenFor`).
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
          b.scope === "agent"
            ? eq(spendingCalls.agentId, b.agentId)
            : b.scope === "trigger"
              ? eq(spendingCalls.triggerId, b.triggerId)
              : b.scope === "stem"
                ? eq(spendingCalls.personId, b.personId)
                : undefined,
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
  // About the budget, not the Job whose call reached it (a person's Stem's, maybe): it keeps no trace.
  await untraced(() =>
    recordAudit(tx, {
      workspaceId,
      ownerId: null,
      actor: b.scope === "stem" ? { type: "stem" } : { type: "scheduler" },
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
 * is. Chats and a person's Stem's Jobs have no such limit.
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
 * per Job): `jobs` of its runs, and why. Written once their release has run. A person's Stem's is
 * told by the `stem` actor.
 */
export async function recordResumed(db: Db, workspaceId: string, by: HeldBy, jobs: number, why: ResumedWhy): Promise<void> {
  await recordAuditAfter(db, {
    workspaceId,
    ownerId: null,
    actor: by.scope === "stem" ? { type: "stem" } : { type: "scheduler" },
    // An agent's budget, or the limit per Job of the agent whose Jobs go on.
    agentId: by.scope === "agent" ? (by.id ?? null) : by.scope === "job" ? (by.agentId ?? null) : null,
    action: "budget.resumed",
    resource: { type: "budget" },
    details: { scope: by.scope, ...(by.scope === "trigger" && by.id ? { triggerId: by.id } : {}), ...("period" in by ? { period: by.period } : {}), why, jobs },
  });
  counts.counter("dispand.spending.resumed", { description: "Steps a budget released" }).add(jobs, { "dispand.spending.why": why });
  emitLog("spending", "info", "budget released work", { "dispand.spending.why": why, "dispand.spending.resumed": jobs });
}
