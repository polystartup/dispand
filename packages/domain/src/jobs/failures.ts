import { and, countDistinct, desc, eq, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, runs, user, workflows } from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { STOPPED } from "../engine/errors.ts";
import { readableRun, type RunReader } from "../workspace/access.ts";
import type { Access } from "../workspace/authorize.ts";
import { jobAgentNameSql } from "./agent-name.ts";

// Failures that need a person (the Inbox's Needs you): what counts, who may see to one, and how.

/** The key of `Engine.questionChanges` for one person's changes in one workspace (`Engine.attentionChanged`). */
export const attentionKey = (workspaceId: string, userId: string) => `${workspaceId}/${userId}`;

/**
 * A failure someone may still acknowledge: a run that failed by itself (every stop fails it with
 * `STOPPED`: by hand, at a declined checkpoint, a revoked consult, a deleted agent), not a
 * consult's Job (the Job that asked gets its failure), not acknowledged yet.
 */
const failedByItself = () =>
  and(eq(runs.status, "failed"), or(isNull(runs.error), ne(runs.error, STOPPED)), sql`coalesce(${runs.cause}->>'kind', '') <> 'consult'`);
const unacknowledgedFailure = () => and(failedByItself(), isNull(runs.failureAcknowledgedAt));

/** The failures that need the reader in `workspaceId`: their own, as the bell counts and the Inbox lists them. */
export const failureNeedsYou = (reader: RunReader, workspaceId: string) =>
  and(eq(runs.ownerId, reader.ownerId), eq(runs.workspaceId, workspaceId), readableRun(reader), unacknowledgedFailure());

/**
 * The source repeated failures share, which makes them one Inbox item: a Job's trigger when a
 * schedule, an event or a poll fired it, a workflow when its schedule did. A run started by hand
 * (a chat, a Job's button, a workflow's Start), a Stem Job, or a Job whose trigger was deleted
 * since, is its own.
 */
const failureSource = sql<string>`case when ${runs.trigger}->>'type' in ('schedule', 'event', 'poll') and coalesce(${runs.triggerId}, ${runs.workflowId}) is not null
  then ${runs.source} || ':' || coalesce(${runs.triggerId}, ${runs.workflowId}) else 'run:' || ${runs.id} end`;

/** How many Inbox items the reader's failures in `workspaceId` make, one per source, as `failuresOf` lists them: what the bell counts. */
export async function failureItemsOf(reader: RunReader, workspaceId: string) {
  const [row] = await reader.db
    .select({ n: countDistinct(failureSource) })
    .from(runs)
    .where(failureNeedsYou(reader, workspaceId));
  return row!.n;
}

/**
 * The reader's failures in `workspaceId`, one item per source: its latest failure, named by its
 * workflow or agent, and how many failures it stands for. Newest first.
 */
export async function failuresOf(reader: RunReader, workspaceId: string) {
  const rows = await reader.db
    .selectDistinctOn([failureSource], {
      id: runs.id,
      count: sql<number>`count(*) over (partition by ${failureSource})`.mapWith(Number),
      source: runs.source,
      error: runs.error,
      createdAt: runs.createdAt,
      finishedAt: runs.finishedAt,
      workflowId: workflows.id,
      workflowName: workflows.name,
      agentId: runs.agentId,
      agentName: jobAgentNameSql,
      builtIn: agents.builtIn,
    })
    .from(runs)
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(failureNeedsYou(reader, workspaceId))
    .orderBy(failureSource, desc(runs.finishedAt), desc(runs.id));
  // Each source's latest, as `acknowledgeFailure` bounds an item; then the items newest first.
  rows.sort((a, b) => Number(b.finishedAt) - Number(a.finishedAt) || (a.id < b.id ? 1 : -1));
  return rows.map(({ workflowId, workflowName, agentId, agentName, builtIn, ...r }) => ({
    ...r,
    workflow: workflowId ? { id: workflowId, name: workflowName! } : null,
    // A Job's agent; `id` null once it was deleted, and its name then says so (`jobs/agent-name.ts`).
    agent: agentName !== null ? { id: agentId, name: agentName, builtIn } : null,
  }));
}

/** Whether `userId`, holding `role` in the run's workspace and reading the run, may acknowledge its failure: its person, or a manager. */
export const mayAcknowledge = (run: { ownerId: string | null }, userId: string, role: Access["role"]) =>
  run.ownerId === userId || role === "owner" || role === "manager";

/**
 * A run's failure as its page shows it, for a run that failed by itself: when it was acknowledged
 * and by whom (by name; none for one acknowledged on upgrade, or by a person deleted since), and
 * whether it still waits for one. Null for any other run (one stopped is a decision, not a failure).
 */
export async function failureOf(db: Db, runId: string) {
  const [row] = await db
    .select({ open: sql<boolean>`(${isNull(runs.failureAcknowledgedAt)}) is true`, at: runs.failureAcknowledgedAt, by: user.name })
    .from(runs)
    .leftJoin(user, eq(user.id, runs.failureAcknowledgedBy))
    .where(and(eq(runs.id, runId), failedByItself()));
  return row ?? null;
}

/**
 * Acknowledges the run's failure as `reader`: its person, or a manager of its workspace who may
 * read it (`readableRun`, so never another person's Assistant chat), checked at use on the locked
 * run. With `earlier`, the Inbox's item it is the latest of too: every failure of the same person
 * from the same source (`failureSource`) still open, finished no later than it, so a new failure
 * the item didn't show yet stays. Null when it isn't theirs to acknowledge (NOT_FOUND for the
 * caller). `acknowledged` false when nothing needed an acknowledgement. No status changes; one
 * Audit row per run names who acknowledged it, as each run's own Audit lists it.
 */
export async function acknowledgeFailure(db: Db, reader: RunReader, access: Pick<Access, "workspaceId" | "role">, runId: string, earlier = false) {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, finishedAt: runs.finishedAt, source: failureSource })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, access.workspaceId), readableRun(reader)))
      .for("update");
    if (!run || !mayAcknowledge(run, reader.ownerId, access.role)) return null;
    // The others share its person and workspace, so whoever may acknowledge it may acknowledge them.
    // Ordered as `failuresOf` picks an item's latest; a run not finished (a reopened chat) is its own.
    const { finishedAt } = run;
    const theItem = and(
      eq(failureSource, run.source),
      run.ownerId ? eq(runs.ownerId, run.ownerId) : isNull(runs.ownerId),
      finishedAt ? or(lt(runs.finishedAt, finishedAt), and(eq(runs.finishedAt, finishedAt), lte(runs.id, runId))) : eq(runs.id, runId),
    );
    const seen = await tx
      .update(runs)
      .set({ failureAcknowledgedAt: new Date(), failureAcknowledgedBy: reader.ownerId })
      .where(and(eq(runs.workspaceId, run.workspaceId), readableRun(reader), unacknowledgedFailure(), earlier ? theItem : eq(runs.id, runId)))
      .returning({ id: runs.id, agentId: runs.agentId });
    for (const { id, agentId } of seen)
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: { type: "user", userId: reader.ownerId },
        agentId,
        jobId: id,
        action: "job.failureAcknowledged",
        resource: { type: "job", id },
      });
    return { ...run, acknowledged: seen.length > 0 };
  });
}
