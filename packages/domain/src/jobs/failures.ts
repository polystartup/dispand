import { and, countDistinct, desc, eq, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { workflowNameFor } from "../workflows/names.ts";
import type { Db, Tx } from "../db/client.ts";
import { can } from "../workspace/permissions.ts";
import { agents, runs, user, workflows } from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { BY_HAND } from "../engine/errors.ts";
import { lockRuns } from "../engine/step-rows.ts";
import { readableRun, type RunReader } from "../workspace/access.ts";
import { type Access, hasRole } from "../workspace/authorize.ts";
import { jobAgentNameFor } from "./agent-name.ts";
import { keptOf } from "../engine/kept-input.ts";

// Failures that need a person (the Inbox's Needs you): what counts, who may see to one, and how.

/** The key of `Engine.questionChanges` for one person's changes in one workspace (`Engine.attentionChanged`). */
export const attentionKey = (workspaceId: string, userId: string) => `${workspaceId}/${userId}`;

/**
 * A failure someone may still acknowledge: a run that failed by itself (every stop fails it with
 * one of `BY_HAND`: by hand, at a declined checkpoint, a revoked consult, a deleted agent), not a
 * consult's Job (the Job that asked gets its failure), nor a case run (its results say it), not acknowledged yet.
 */
const failedByItself = (r: Runs = runs) =>
  and(
    eq(r.status, "failed"),
    or(isNull(r.error), notInArray(r.error, BY_HAND)),
    sql`coalesce(${r.cause}->>'kind', '') <> 'consult'`,
    sql`(${r.trigger}->>'case') is null`,
  );
/** `r`: the runs table, or an alias of it (`push/sender.ts`). */
export const unacknowledgedFailure = (r: Runs = runs) => and(failedByItself(r), isNull(r.failureAcknowledgedAt));
type Runs = Record<"status" | "error" | "cause" | "failureAcknowledgedAt" | "trigger" | "triggerId" | "workflowId" | "source" | "id", AnyPgColumn>;

/** The failures that need the reader in `workspaceId`: their own, as the bell counts and the Inbox lists them. */
export const failureNeedsYou = (reader: RunReader, workspaceId: string) =>
  and(eq(runs.ownerId, reader.ownerId), eq(runs.workspaceId, workspaceId), readableRun(reader), unacknowledgedFailure());

/**
 * The source repeated failures share, which makes them one Inbox item: a Job's trigger when a
 * schedule, an event or a poll fired it, a workflow when its schedule did. A run started by hand
 * (a chat, a Job's button, a workflow's Start), a Stem Job, or a Job whose trigger was deleted
 * since, is its own.
 */
export const sourceOf = (
  r: Runs = runs,
) => sql<string>`case when ${r.trigger}->>'type' in ('schedule', 'event', 'poll') and coalesce(${r.triggerId}, ${r.workflowId}) is not null
  then ${r.source} || ':' || coalesce(${r.triggerId}, ${r.workflowId}) else 'run:' || ${r.id} end`;
const failureSource = sourceOf();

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
 * workflow or agent, how many failures it stands for, and whether it can run again from there. Newest first.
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
      workflowName: workflowNameFor(reader),
      agentId: runs.agentId,
      agentName: jobAgentNameFor(reader),
      trigger: runs.trigger,
      cause: runs.cause,
      def: runs.def,
    })
    .from(runs)
    .leftJoin(workflows, eq(workflows.id, runs.workflowId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(failureNeedsYou(reader, workspaceId))
    .orderBy(failureSource, desc(runs.finishedAt), desc(runs.id));
  // Each source's latest, as `acknowledgeFailure` bounds an item; then the items newest first.
  rows.sort((a, b) => Number(b.finishedAt) - Number(a.finishedAt) || (a.id < b.id ? 1 : -1));
  return rows.map(({ workflowId, workflowName, agentId, agentName, trigger, cause, def, ...r }) => ({
    ...r,
    // Run again from the Inbox: an item of one Job's failure whose kind has an input to start from (`jobs/rerun.ts`); not
    // run again yet, as running it again acknowledges it. An item of several opens the latest instead.
    canRerun: r.count === 1 && r.source === "agent" && keptOf({ trigger, cause, def }) !== null,
    workflow: workflowId ? { id: workflowId, name: workflowName! } : null,
    // A Job's agent; `id` null once it was deleted, and its name then says so (`jobs/agent-name.ts`).
    agent: agentName !== null ? { id: agentId, name: agentName } : null,
  }));
}

/**
 * Whether `userId`, holding `role` in the run's workspace and reading the run, may acknowledge its failure: its person, or,
 * for a Job, who sets budgets. Another person's workflow run is read by all, and its failure stays in their Inbox until they see to it.
 */
export const mayAcknowledge = async (db: Db | Tx, workspaceId: string, run: { ownerId: string | null; source: string }, userId: string, role: Access["role"]) =>
  run.ownerId === userId || (run.source !== "workflow" && (await can(db, workspaceId, userId, "budgets", role)));

/**
 * A run's failure as its page shows it, for a run that failed by itself: when it was acknowledged
 * and by whom (by name; none for one acknowledged on upgrade, or by a person who left since), and
 * whether it still waits for one. Null for any other run (one stopped is a decision, not a failure).
 */
export async function failureOf(db: Db, runId: string) {
  const [row] = await db
    .select({ open: sql<boolean>`(${isNull(runs.failureAcknowledgedAt)}) is true`, at: runs.failureAcknowledgedAt, by: user.name })
    .from(runs)
    .leftJoin(user, and(eq(user.id, runs.failureAcknowledgedBy), hasRole(db, runs.failureAcknowledgedBy, runs.workspaceId)))
    .where(and(eq(runs.id, runId), failedByItself()));
  return row ?? null;
}

/**
 * Acknowledges the run's failure as `reader`: whoever may (`mayAcknowledge`) of those who read it
 * (`readableRun`, so never another person's private conversation), checked at use on the locked
 * run. With `earlier`, the Inbox's item it is the latest of too: every failure of the same person
 * from the same source (`failureSource`) still open, finished no later than it, so a new failure
 * the item didn't show yet stays. Null when it isn't theirs to acknowledge (NOT_FOUND for the
 * caller). `acknowledged` false when nothing needed an acknowledgement. No status changes; one
 * Audit row per run names who acknowledged it, as each run's own Audit lists it.
 */
export async function acknowledgeFailure(db: Db, reader: RunReader, access: Pick<Access, "workspaceId" | "role">, runId: string, earlier = false) {
  return db.transaction(async (tx) => {
    const read = async () =>
      (
        await tx
          .select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, finishedAt: runs.finishedAt, source: runs.source, from: failureSource })
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, access.workspaceId), readableRun(reader)))
      )[0];
    // The others share its person and workspace, so whoever may acknowledge it may acknowledge them.
    // Ordered as `failuresOf` picks an item's latest; a run not finished (a reopened chat) is its own.
    const which = (run: NonNullable<Awaited<ReturnType<typeof read>>>) =>
      and(
        eq(runs.workspaceId, run.workspaceId),
        readableRun(reader),
        unacknowledgedFailure(),
        earlier
          ? and(
              eq(failureSource, run.from),
              run.ownerId ? eq(runs.ownerId, run.ownerId) : isNull(runs.ownerId),
              run.finishedAt ? or(lt(runs.finishedAt, run.finishedAt), and(eq(runs.finishedAt, run.finishedAt), lte(runs.id, runId))) : eq(runs.id, runId),
            )
          : eq(runs.id, runId),
      );
    // Checked before any lock, then again under it: never a run its reader may not acknowledge locked.
    const seenFirst = await read();
    if (!seenFirst || !(await mayAcknowledge(tx, access.workspaceId, seenFirst, reader.ownerId, access.role))) return null;
    // It and its item's runs by id (`lockRuns`), as a trigger's deletion locks a trigger's runs: never one, then the others in table order.
    await lockRuns(tx, [], or(eq(runs.id, runId), which(seenFirst)));
    const run = await read();
    if (!run || !(await mayAcknowledge(tx, access.workspaceId, run, reader.ownerId, access.role))) return null;
    const seen = await tx
      .update(runs)
      .set({ failureAcknowledgedAt: new Date(), failureAcknowledgedBy: reader.ownerId })
      .where(which(run))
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
