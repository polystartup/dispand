import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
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

/** The reader's failures in `workspaceId`, newest first, named by their workflow or agent. */
export async function failuresOf(reader: RunReader, workspaceId: string) {
  const rows = await reader.db
    .select({
      id: runs.id,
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
    .orderBy(desc(runs.finishedAt), desc(runs.id));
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
 * run. Null when it isn't theirs to acknowledge (NOT_FOUND for the caller). `acknowledged` false
 * when it needs no acknowledgement: already acknowledged, or no failure that would. The run's
 * status never changes; an Audit row names who acknowledged it.
 */
export async function acknowledgeFailure(db: Db, reader: RunReader, access: Pick<Access, "workspaceId" | "role">, runId: string) {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, agentId: runs.agentId, open: sql<boolean>`(${unacknowledgedFailure()}) is true` })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, access.workspaceId), readableRun(reader)))
      .for("update");
    if (!run || !mayAcknowledge(run, reader.ownerId, access.role)) return null;
    if (!run.open) return { ...run, acknowledged: false };
    await tx.update(runs).set({ failureAcknowledgedAt: new Date(), failureAcknowledgedBy: reader.ownerId }).where(eq(runs.id, runId));
    await recordAudit(tx, {
      workspaceId: run.workspaceId,
      ownerId: run.ownerId,
      actor: { type: "user", userId: reader.ownerId },
      agentId: run.agentId,
      jobId: runId,
      action: "job.failureAcknowledged",
      resource: { type: "job", id: runId },
    });
    return { ...run, acknowledged: true };
  });
}
