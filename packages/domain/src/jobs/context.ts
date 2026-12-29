import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages, type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { OPEN_STEP } from "../engine/step-status.ts";

/**
 * The messages a Job takes from its person in all: past them, they go on in a conversation. A runner holds 20 for a session at
 * most, its start's prompt among them while a Codex thread opens: all of these at once still leave it room.
 */
export const MAX_CONTEXT = 19;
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
 * The reader's own messages a finished Job's agent never took: never passed to its session (`deliveredAt` unset), or passed
 * but with nothing its agent wrote after them, as a runner acknowledges what it queues before a turn takes it. Its page marks
 * them unread and puts them in the draft of a new conversation, so they aren't typed again. Their own words, to no one else.
 */
export async function unreadContext(db: Db | Tx, runId: string, readerId: string): Promise<string[]> {
  const [last] = await db
    .select({ at: sql<number | null>`max(${messages.position})` })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "assistant")));
  const rows = await db
    .select({ text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.runId, runId),
        eq(messages.role, "user"),
        eq(messages.ownerId, readerId),
        or(isNull(messages.deliveredAt), sql`${messages.position} > ${last?.at ?? 0}`),
      ),
    )
    .orderBy(asc(messages.position));
  return rows.map((r) => r.text);
}
