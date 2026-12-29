import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { OPEN_STEP } from "../engine/step-status.ts";

/** Messages its agent hasn't answered yet that a Job takes: past them, its person waits for its next turn, so a runner's own bound is never reached. */
export const MAX_UNREAD_CONTEXT = 5;

type Run = Pick<typeof runs.$inferSelect, "source" | "conversationId" | "status" | "contentRemovedAt">;

/**
 * Whether a person may still add context to the run (`runs.addContext`): an agent's Job, not a conversation (its own composer
 * takes messages), running or waiting, its content still kept. Who may is the person it runs for alone (`requireOwnedRun`):
 * someone else's words would spend their subscription, and writing together in one conversation isn't offered.
 */
export const takesContext = (run: Run) =>
  run.source === "agent" && run.conversationId === null && ACTIVE_RUN.includes(run.status) && run.contentRemovedAt === null;

/** Whether the Job's agent step is still open, so that context reaches it: a Job waiting on its final check has none. */
export async function jobStepOpen(db: Db | Tx, runId: string): Promise<boolean> {
  const [open] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP), inArray(stepRuns.status, OPEN_STEP)))
    .limit(1);
  return !!open;
}

/** Whether the run's work goes on its person's own subscription: a step of it placed on their personal plan (`runners/grants.ts`). */
export async function onOwnSubscription(db: Db | Tx, run: { id: string; ownerId: string | null }): Promise<boolean> {
  if (!run.ownerId) return false;
  const [own] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), sql`${stepRuns.placement}->>'kind' = 'personal'`, sql`${stepRuns.placement}->>'actorId' = ${run.ownerId}`))
    .limit(1);
  return !!own;
}
