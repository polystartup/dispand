import { and, countDistinct, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { recordAudit, recordAuditAfter } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import type { Hold } from "./holds.ts";

// What a budget's holds tell: a Job paused at it, once per pause (the step's mark, never the
// Audit trail, says it was told); the budget reached, once per period, claimed on its spending
// row; and its work going on again. A person's Stem's work is told by the `stem` actor, whose row
// the writer keeps free of any person, Job or amount (`audit/record.ts`).

const counts = meter("spending");

/** Millionths of a dollar as whole cents, rounded up: a spend is never told below what it was. */
const toCents = (micros: number) => Math.ceil(micros / 10_000);

/** Why held work went on: its period reset, or its budget was raised, removed or topped up. */
export type ResumedWhy = "reset" | "raise" | "removal" | "top-up";

/** A Job's limit per Job and what it spent, in millionths of a dollar (`spending/reservations.ts`). */
export type JobSpend = { limitMicros: number; spentMicros: number };

/**
 * A step newly held by a budget, or by its limit per Job (`job`): its Job's `job.paused`. A
 * person's Stem's names no one. A workflow run's step writes none, as no workflow step does.
 */
export async function recordPaused(tx: Tx, stepId: string, reason: Hold, job?: JobSpend): Promise<void> {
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
  const details = job
    ? ({ reason, scope: "job", limit: toCents(job.limitMicros), spent: toCents(job.spentMicros) } as const)
    : ({ reason, scope: "workspace" } as const);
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

/**
 * The workspace's budget, of `limitMicros`, reached in the period of spending row `spendingId`:
 * claimed once on the row (`reached_at`), so however many steps it holds, it is told once per
 * period, with its amounts by kind, what the next call could cost (`needMicros`, when a call was
 * held) and the Jobs it holds then.
 */
export async function recordReached(tx: Tx, spendingId: string, limitMicros: number, needMicros?: number | null): Promise<boolean> {
  const [claimed] = await tx
    .update(spending)
    .set({ reachedAt: sql`now()` })
    .where(and(eq(spending.id, spendingId), isNull(spending.reachedAt)))
    .returning({ workspaceId: spending.workspaceId, settled: spending.settledMicros, start: spending.periodStart, end: spending.periodEnd });
  if (!claimed) return false;
  const [plan] = await tx
    .select({ micros: sql<string>`coalesce(sum(${spendingCalls.costMicros}), 0)` })
    .from(spendingCalls)
    .where(
      and(
        eq(spendingCalls.workspaceId, claimed.workspaceId),
        eq(spendingCalls.planLogin, true),
        gte(spendingCalls.at, claimed.start!),
        lt(spendingCalls.at, claimed.end!),
      ),
    );
  const [held] = await tx
    .select({ n: countDistinct(stepRuns.runId) })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, claimed.workspaceId), inArray(runs.status, ACTIVE_RUN), sql`${stepRuns.pendingAction}->>'paused' = 'budget'`));
  await recordAudit(tx, {
    workspaceId: claimed.workspaceId,
    ownerId: null,
    actor: { type: "scheduler" },
    agentId: null,
    action: "budget.reached",
    resource: { type: "budget" },
    details: {
      scope: "workspace",
      period: "month",
      limit: toCents(limitMicros),
      spent: toCents(claimed.settled),
      subscriptionUse: toCents(Number(plan?.micros ?? 0)),
      ...(needMicros != null ? { reserve: toCents(needMicros) } : {}),
      jobs: held?.n ?? 0,
    },
  });
  counts.counter("dispand.spending.reached", { description: "Budgets reached, once per period" }).add(1, { "dispand.spending.scope": "workspace" });
  emitLog("spending", "info", "budget reached", { "dispand.spending.scope": "workspace" });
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
  counts.counter("dispand.spending.reached", { description: "Budgets reached, once per period" }).add(1, { "dispand.spending.scope": "job" });
}

/** Work the workspace's budget held going on again: `jobs` of its runs, and why. Written once their release has run. */
export async function recordResumed(db: Db, workspaceId: string, jobs: number, why: ResumedWhy): Promise<void> {
  await recordAuditAfter(db, {
    workspaceId,
    ownerId: null,
    actor: { type: "scheduler" },
    agentId: null,
    action: "budget.resumed",
    resource: { type: "budget" },
    details: { scope: "workspace", period: "month", why, jobs },
  });
  counts.counter("dispand.spending.resumed", { description: "Steps a budget released" }).add(jobs, { "dispand.spending.why": why });
  emitLog("spending", "info", "budget released work", { "dispand.spending.why": why, "dispand.spending.resumed": jobs });
}
