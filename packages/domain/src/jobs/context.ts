import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages, type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { OPEN_STEP } from "../engine/step-status.ts";

/** The messages a Job takes from its person in all: past them, they go on in a conversation, and a runner's own bound (20 waiting) is never passed. */
export const MAX_CONTEXT = 20;
/** Their bytes in all, well within a runner's own bound on what waits for a session (4 MiB), whatever reaches it at once. */
export const MAX_CONTEXT_BYTES = 1024 * 1024;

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

/**
 * The reader's own messages a finished Job never passed to its agent (`deliveredAt` unset): its page marks them unread and
 * puts them in the draft of a new conversation, so they aren't typed again. Their own words, to no one else.
 */
export async function unreadContext(db: Db | Tx, runId: string, readerId: string): Promise<string[]> {
  const rows = await db
    .select({ text: messages.text })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "user"), eq(messages.ownerId, readerId), isNull(messages.deliveredAt)))
    .orderBy(asc(messages.position));
  return rows.map((r) => r.text);
}
