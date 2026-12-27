import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, type waits } from "../db/schema.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { readableRun } from "../workspace/access.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { stoppedByHand } from "./errors.ts";

// What something waits for, and why it can't go yet. One model for a Job's wait (`waits.ts`) and,
// later, a task's dependencies: `whyNot` answers both, by kind. Read at use, never kept in sync.

/** A wait as `whyNot` reads it: its kind and what that kind names. */
export type Condition = Pick<typeof waits.$inferSelect, "kind" | "dueAt" | "runIds" | "match">;

/** Why a condition isn't met yet: not yet, or (for the kinds that watch a source) what it watched is gone or can't be read. */
export type WhyNot = "notYet" | "gone" | "noAccess" | "sourceGone";

/** How a linked Job ended, as its agent is told: done, failed or stopped; going while it still runs. A Job retention deleted counts as ended. */
export type Outcome = "done" | "failed" | "stopped" | "ended" | "going";

/** Each linked Job's outcome now, in the order the condition names them. */
export async function outcomes(db: Db | Tx, runIds: string[]): Promise<{ id: string; outcome: Outcome }[]> {
  const rows = runIds.length ? await db.select({ id: runs.id, status: runs.status, error: runs.error }).from(runs).where(inArray(runs.id, runIds)) : [];
  return runIds.map((id) => {
    const run = rows.find((r) => r.id === id);
    if (!run) return { id, outcome: "ended" };
    if (ACTIVE_RUN.includes(run.status)) return { id, outcome: "going" };
    if (run.status === "succeeded") return { id, outcome: "done" };
    return { id, outcome: stoppedByHand(run) ? "stopped" : "failed" };
  });
}

/** The waiting Job `runId` as a reader of other Jobs (`readableRun`): its person and agent; none once its person is gone. */
export async function readerOf(db: Db | Tx, runId: string): Promise<JobIdentity | null> {
  const [run] = await db.select({ ownerId: runs.ownerId, workspaceId: runs.workspaceId, agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  return run?.ownerId && run.agentId ? { runId, ownerId: run.ownerId, workspaceId: run.workspaceId, agentId: run.agentId } : null;
}

/** Of `runIds`, those `reader` may read now, as `jobs_show` reads them: a missing one is no more readable than a hidden one. */
export async function readableOf(db: Db | Tx, runIds: string[], reader: JobIdentity | null): Promise<Set<string>> {
  if (!reader || !runIds.length) return new Set();
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.id, runIds), eq(runs.source, "agent"), readableRun({ db, ownerId: reader.ownerId, job: reader })));
  return new Set(rows.map((r) => r.id));
}

/**
 * Null when the condition is met now; otherwise why not. `now`: the moment it is checked at; `runId`: the waiting Job, whose
 * access to a linked Job is read again at every check: one it may no longer read (or deleted) can't meet it (`noAccess`).
 */
export async function whyNot(db: Db | Tx, condition: Condition, now: Date, runId: string): Promise<WhyNot | null> {
  switch (condition.kind) {
    case "time":
      return condition.dueAt.getTime() <= now.getTime() ? null : "notYet";
    case "linked": {
      const ids = condition.runIds ?? [];
      if ((await readableOf(db, ids, await readerOf(db, runId))).size < new Set(ids).size) return "noAccess";
      const ended = (await outcomes(db, ids)).map((o) => o.outcome !== "going");
      const met = condition.match === "any" ? ended.some(Boolean) : ended.every(Boolean);
      return met ? null : "notYet";
    }
  }
}
