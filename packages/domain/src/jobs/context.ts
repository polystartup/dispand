import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages, type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { OPEN_STEP } from "../engine/step-status.ts";

/**
 * The bytes of its person's messages a Job's agent hasn't read yet (`unreadContext`): past them, a new one waits until it has.
 * Well within a runner's bound on the text waiting for a session (4 MiB, `apps/runner/src/outcome.ts`), past which it stops the
 * session, whatever else waits with them. What the agent has read counts for nothing, however many messages.
 */
export const MAX_UNREAD_CONTEXT_BYTES = 1024 * 1024;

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
  const rows = await db
    .select({ text: messages.text })
    .from(messages)
    .where(await unread(db, runId, readerId))
    .orderBy(asc(messages.position));
  return rows.map((r) => r.text);
}

/** The bytes of the reader's messages to a running Job its agent hasn't read yet, as `unreadContext` tells them. */
export async function unreadBytes(db: Db | Tx, runId: string, readerId: string): Promise<number> {
  const [row] = await db
    .select({ bytes: sql<number>`coalesce(sum(octet_length(${messages.text})), 0)::int` })
    .from(messages)
    .where(await unread(db, runId, readerId));
  return row?.bytes ?? 0;
}

/** Of the reader's messages to the Job, those its agent hasn't read, as a condition on `messages` (`unreadContext`). */
async function unread(db: Db | Tx, runId: string, readerId: string): Promise<SQL> {
  const [last] = await db
    .select({ at: sql<number | null>`max(${messages.position})` })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "assistant")));
  return and(
    eq(messages.runId, runId),
    eq(messages.role, "user"),
    eq(messages.ownerId, readerId),
    or(isNull(messages.deliveredAt), sql`${messages.position} > ${last?.at ?? 0}`),
  )!;
}
