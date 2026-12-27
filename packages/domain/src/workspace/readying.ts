import { and, eq, gte, inArray, isNotNull, isNull, max, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { audit, runs, stepRuns, workspaces } from "../db/schema.ts";
import { STOPPED_BY_MOVE, STOPPED_FOR_CANCELLED_MOVE } from "../engine/errors.ts";
import { lockRuns } from "../engine/step-rows.ts";

// Getting ready to be held: for a while no new Job starts, so that what runs can end. It isn't exact, and needn't be: the
// hold itself checks (`at-work.ts`). New Jobs are made and wait, and go on once it ends (`Engine.redrainReleased`), held or not in between.

/** How long what runs is given to end, before the owner is asked what to do. */
export const READY_MS = 10 * 60_000;
/** How long new Jobs wait at most: a window closed without cancelling must not keep a workspace's work waiting. Asked again, it starts over. */
export const READYING_MS = 30 * 60_000;

/** A workspace (`of`) that gets ready to be held. */
export const readying = (of: SQLWrapper, now = new Date()): SQL =>
  sql`${of} in (select r.id from ${workspaces} r where r.readying_at > ${new Date(now.getTime() - READYING_MS).toISOString()}::timestamptz)`;

/** A workspace whose time to get ready ran out, neither held nor cancelled. */
export const readyingLapsed = (now: Date) =>
  and(
    isNotNull(workspaces.readyingAt),
    isNull(workspaces.heldAt),
    sql`${workspaces.readyingAt} <= ${new Date(now.getTime() - READYING_MS).toISOString()}::timestamptz`,
  );

/** Whether a step was begun: a run with none of these hasn't started. */
export const begun = (step: { sessionId: string | null; startedAt: Date | null }): boolean => step.sessionId !== null || step.startedAt !== null;
/** A run (`runs`) none of whose steps was begun, in a workspace that gets ready: it isn't started. */
export const waitsToStart = (now = new Date()): SQL =>
  sql`(${readying(runs.workspaceId, now)} and not exists (select 1 from ${stepRuns} b where b.run_id = ${runs.id} and (b.session_id is not null or b.started_at is not null)))`;

/** Begins to get the workspace ready, again from now if it was: false for one held already. */
export async function getReady(tx: Tx, { workspaceId, ownerId, now }: { workspaceId: string; ownerId: string; now: Date }): Promise<boolean> {
  const [found] = await tx
    .select({ heldAt: workspaces.heldAt, readyingAt: workspaces.readyingAt })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("no key update");
  if (!found || found.heldAt) return false;
  await tx.update(workspaces).set({ readyingAt: now }).where(eq(workspaces.id, workspaceId));
  if (!found.readyingAt) await audited(tx, { workspaceId, ownerId }, "workspace.readying");
  return true;
}

/** Stops getting ready: what waited goes on from the next tick. `ownerId`: null when its time ran out, which a renewal since undoes. */
export async function stopReadying(tx: Tx, { workspaceId, ownerId, now }: { workspaceId: string; ownerId: string | null; now: Date }): Promise<void> {
  const [ended] = await tx
    .update(workspaces)
    .set({ readyingAt: null, releasedAt: now })
    .where(and(eq(workspaces.id, workspaceId), ownerId ? and(isNotNull(workspaces.readyingAt), isNull(workspaces.heldAt)) : readyingLapsed(now)))
    .returning({ id: workspaces.id });
  if (!ended) return;
  await moveCancelled(tx, workspaceId);
  await audited(tx, { workspaceId, ownerId }, "workspace.readyingEnded");
}

/**
 * Says of the Jobs stopped since the workspace last began to get ready that the move was cancelled, if it no longer gets ready and isn't held, a release included:
 * they can be run again here. Those of an earlier move that was made say what they did.
 */
export async function moveCancelled(tx: Tx, workspaceId: string): Promise<void> {
  const [cancelled] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.readyingAt), isNull(workspaces.heldAt)));
  if (!cancelled) return;
  const since = tx
    .select({ at: max(audit.at) })
    .from(audit)
    .where(and(eq(audit.workspaceId, workspaceId), eq(audit.action, "workspace.readying")));
  const stopped = and(eq(runs.workspaceId, workspaceId), eq(runs.error, STOPPED_BY_MOVE), gte(runs.finishedAt, since));
  await lockRuns(tx, [], stopped);
  const said = await tx.update(runs).set({ error: STOPPED_FOR_CANCELLED_MOVE }).where(stopped).returning({ id: runs.id });
  const ids = said.map((r) => r.id);
  await tx
    .update(stepRuns)
    .set({ error: STOPPED_FOR_CANCELLED_MOVE })
    .where(and(inArray(stepRuns.runId, ids), eq(stepRuns.error, STOPPED_BY_MOVE)));
}

const audited = (tx: Tx, { workspaceId, ownerId }: { workspaceId: string; ownerId: string | null }, action: "workspace.readying" | "workspace.readyingEnded") =>
  recordAudit(tx, {
    workspaceId,
    ownerId,
    actor: ownerId ? { type: "user", userId: ownerId } : { type: "scheduler" },
    action,
    resource: { type: "workspace", id: workspaceId },
  });
