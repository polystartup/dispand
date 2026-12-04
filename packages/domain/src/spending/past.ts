import { and, eq, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, spendingCalls, stepRuns } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { agentLimitsOf, triggerLimitsOf } from "./limits.ts";
import { limitsFor, stepOf } from "./scopes.ts";

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** Whose limit per Job: the workspace's, for the agents and triggers that set none, or an agent's or a trigger's own. */
export type JobLimitSubject = { scope: "workspace" } | { scope: "agent"; agentId: string } | { scope: "trigger"; triggerId: string };

/**
 * Whose limit holds a step's Job, as `limitsFor` resolves it: the one it kept from a deleted trigger
 * (no subject's), else its trigger's own, its agent's own, the workspace's.
 */
export async function limitOwner(db: Db | Tx, workspaceId: string, s: NonNullable<Awaited<ReturnType<typeof stepOf>>>) {
  if (s.jobLimitCents !== null) return null;
  if (s.trigger && (await triggerLimitsOf(db, workspaceId, s.trigger.id, new Date())).jobLimitCents !== null)
    return { scope: "trigger" as const, id: s.trigger.id };
  if (s.agentId && (await agentLimitsOf(db, workspaceId, s.agentId)).jobLimitCents !== null) return { scope: "agent" as const, id: s.agentId };
  return { scope: "workspace" as const };
}

/**
 * How many running Jobs a limit per Job of `cents` on `subject` would hold at their next model call:
 * the open steps of active runs the reader may read (`readable`) whose limit is the subject's and that
 * spent `cents` or more, read at use as the gate reads them. One a budget holds counts (its limit per
 * Job holds it once the budget lets it go); one already held at its limit per Job doesn't. A trigger's
 * or an agent's limit holds its Jobs whether it is set yet or not, unless a trigger's own limit comes
 * first; the workspace's, the Jobs nothing else sets one for. A workflow run's agent step counts on
 * its own, as its limit does; a chat, a person's Stem's work and a step on a person's own
 * subscription have no limit per Job, and a deleted trigger's Jobs keep theirs.
 */
export async function jobsPast(db: Db | Tx, workspaceId: string, subject: JobLimitSubject, cents: number, readable: SQL | undefined): Promise<number> {
  // What each step's Job spent, as `jobSpent` counts it: its run's calls, a workflow run's step's own.
  const spent = sql`coalesce((select sum(${spendingCalls.costMicros}) from ${spendingCalls} where ${spendingCalls.runId} = ${runs.id}
    and (${runs.source} <> 'workflow' or ${spendingCalls.stepRunId} = ${stepRuns.id})), 0)`;
  // Only the steps already past the amount are looked at one by one.
  const past = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        activeRun,
        readable,
        inArray(stepRuns.status, OPEN_STEP),
        isNotNull(stepRuns.harnessId),
        sql`coalesce(${stepRuns.pendingAction}->>'paused', '') <> 'jobLimit'`,
        // The trigger's Jobs; the agent's Jobs, and the workflow runs' steps, whose node names their agent.
        subject.scope === "trigger"
          ? eq(runs.jobTriggerId, subject.triggerId)
          : subject.scope === "agent"
            ? or(eq(runs.agentId, subject.agentId), eq(runs.source, "workflow"))
            : undefined,
        sql`${spent} >= ${cents * MICROS_PER_CENT}`,
      ),
    );
  let held = 0;
  for (const { id } of past) {
    const s = await stepOf(db, id);
    if (!s?.agentId || (await limitsFor(db, s)).jobLimitCents === null) continue;
    const owner = await limitOwner(db, workspaceId, s);
    if (!owner) continue;
    if (
      subject.scope === "trigger"
        ? s.trigger?.id === subject.triggerId && s.jobLimitCents === null
        : subject.scope === "agent"
          ? s.agentId === subject.agentId && owner.scope !== "trigger"
          : owner.scope === "workspace"
    )
      held++;
  }
  return held;
}
