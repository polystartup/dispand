import { and, asc, eq, inArray, isNotNull, isNull, not, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages, type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { OPEN_STEP } from "../engine/step-status.ts";

/**
 * The size of its person's messages a Job's agent hasn't read yet (`unreadContext`): past it, a new one waits until it has.
 * Well within a runner's bound on the text waiting for a session (4 MiB, `apps/runner/src/outcome.ts`), past which it stops the
 * session, whatever else waits with them. What the agent has read counts for nothing, however many messages.
 */
export const MAX_UNREAD_CONTEXT_BYTES = 1024 * 1024;
/**
 * What an unread message counts for at least: each is a row the database keeps and a runner shared with other work holds,
 * whatever its text, so a flood of tiny ones fills the bound too (about 1,000 unread), which no person typing reaches.
 */
export const MIN_UNREAD_BYTES = 1024;

/** The size a message counts for while unread (`MAX_UNREAD_CONTEXT_BYTES`). */
export const unreadSize = (text: string) => Math.max(Buffer.byteLength(text), MIN_UNREAD_BYTES);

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
 * but answered by no turn it finished (`transcriptInput` unset), as a runner acknowledges what it queues before a turn takes it. Its page marks
 * them unread and puts them in the draft of a new conversation, so they aren't typed again. Their own words, to no one else.
 */
export async function unreadContext(db: Db | Tx, runId: string, readerId: string): Promise<string[]> {
  const rows = await db.select({ text: messages.text }).from(messages).where(unread(runId, readerId)).orderBy(asc(messages.position));
  return rows.map((r) => r.text);
}

/** The size of the reader's messages to a running Job its agent hasn't read yet, as `unreadContext` tells them (`unreadSize`). */
export async function unreadBytes(db: Db | Tx, runId: string, readerId: string): Promise<number> {
  const [row] = await db
    .select({ bytes: sql<number>`coalesce(sum(greatest(octet_length(${messages.text}), ${MIN_UNREAD_BYTES})), 0)::int` })
    .from(messages)
    .where(unread(runId, readerId));
  // An aggregate: always one row.
  return row!.bytes;
}

/**
 * Of the reader's messages to the Job, those its agent hasn't read, as a condition on `messages` (`unreadContext`), never read
 * merely as its runner queued it (`deliveredAt`): read once a turn it finished answered it (`transcriptInput`, protocol 62) on
 * Claude Code, which says which; on a session that doesn't say (Codex, Dispand's own), once a turn ended after it reached it.
 */
function unread(runId: string, readerId: string): SQL {
  const tellsAnswers = sql`exists (select 1 from ${stepRuns} where ${stepRuns.id} = ${messages.stepRunId} and ${stepRuns.harness}->>'kind' = 'claude-code')`;
  const endedSince = sql`exists (select 1 from ${messages} as turn_ended where turn_ended.step_run_id = ${messages.stepRunId} and turn_ended.role = 'assistant' and turn_ended.ended_at >= ${messages.deliveredAt})`;
  const read = or(isNotNull(messages.transcriptInput), and(not(tellsAnswers), endedSince));
  return and(eq(messages.runId, runId), eq(messages.role, "user"), eq(messages.ownerId, readerId), or(isNull(messages.deliveredAt), not(read!)))!;
}
