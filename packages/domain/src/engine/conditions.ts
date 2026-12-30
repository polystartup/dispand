import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, type waits } from "../db/schema.ts";
import type { JobIdentity } from "../platform/rights.ts";
import { readableRun } from "../workspace/access.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { stoppedByHand } from "./errors.ts";
import { type Found, sourceMatch } from "./source-waits.ts";

// What something waits for, and why it can't go yet. One model for a Job's wait (`waits.ts`) and,
// later, a task's dependencies: `verdict` answers both, by kind. Read at use, never kept in sync.

/** A wait as `verdict` reads it: its kind and what that kind names (an event's or a row's source, filters and floor, `source-waits.ts`). */
export type Condition = Pick<typeof waits.$inferSelect, "kind" | "dueAt" | "runIds" | "match"> &
  Partial<
    Pick<
      typeof waits.$inferSelect,
      | "stepRunId"
      | "tableId"
      | "rowId"
      | "triggerId"
      | "operation"
      | "filters"
      | "floor"
      | "snapshot"
      | "systemId"
      | "delivered"
      | "repository"
      | "pullRequest"
      | "until"
      | "seen"
      | "lookAt"
      | "createdAt"
    >
  >;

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
 * Why the condition isn't met now (`why`, null when it is) and, when met, what met it (`by`), from the one reading: the first
 * linked Job that ended, or the change, item or row version that met it; none for a time. `now`: the moment it is checked at;
 * `runId`: the waiting Job, whose access to a linked Job is read again at every check: one it may no longer read (or deleted)
 * can't meet it (`noAccess`); so is its access to an event's or a row's source (`sourceMatch`). A settle takes both from here,
 * so what it says met it, and what it tells of it (`found`), is what it found met.
 */
export async function verdict(db: Db | Tx, condition: Condition, now: Date, runId: string): Promise<{ why: WhyNot | null; by: string | null; found?: Found }> {
  switch (condition.kind) {
    case "time":
      return { why: condition.dueAt.getTime() <= now.getTime() ? null : "notYet", by: null };
    case "linked": {
      const ids = condition.runIds ?? [];
      if ((await readableOf(db, ids, await readerOf(db, runId))).size < new Set(ids).size) return { why: "noAccess", by: null };
      const ended = (await outcomes(db, ids)).filter((o) => o.outcome !== "going");
      const met = condition.match === "any" ? ended.length > 0 : ended.length === ids.length;
      return met ? { why: null, by: ended[0]?.id ?? null } : { why: "notYet", by: null };
    }
    case "event":
    case "row": {
      const found = await sourceMatch(db, condition, runId);
      return typeof found === "object" ? { why: null, by: found.by, found } : { why: found, by: null };
    }
    // What its last look on GitHub saw (`Engine.lookPullRequests`), never GitHub itself: a settle reads no network. Read no more
    // (its tool, its account or a rule refuses it now) can't meet it, told.
    case "pull_request": {
      const seen = condition.seen;
      if (!seen || seen.state === "waiting") return { why: "notYet", by: null };
      return seen.state === "refused" ? { why: "noAccess", by: null } : { why: null, by: null };
    }
  }
}
