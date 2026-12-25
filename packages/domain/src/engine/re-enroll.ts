import { and, eq, inArray, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { runs, stepRuns, subscriptionEnrollments, type Placement } from "../db/schema.ts";
import { inRunScope } from "../db/scope.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { OPEN_STEP } from "./step-status.ts";

// A personal step keeps the enrollment it was placed on (`runners/grants.ts`). When that one ended and its own
// subscriber enrolls the same CLI on the same runner again, the step moves to the new one: never to another person's,
// another runner's, nor to the workspace's credential. After a new sign-in it moves by itself (`signedIn`, set by
// `endEnrollments`); after any other end (the subscriber stopped using it) only once they continue it.

const counts = meter("engine");

type SubscriptionHarness = (typeof subscriptionEnrollments.$inferSelect)["harness"];
type Personal = Extract<Placement, { kind: "personal" }>;
/** The steps of a runner whose enrollment ended for a new sign-in, or those of a run its subscriber continues. */
export type ReEnrolled = { runnerId: string } | { runId: string; userId: string };

/** Moves the open personal steps `which` names to their subscriber's live enrollment of their CLI on their runner; returns those moved. */
export async function reEnroll(db: Db, which: ReEnrolled): Promise<{ id: string; runId: string }[]> {
  const whose =
    "runnerId" in which
      ? and(eq(stepRuns.runnerId, which.runnerId), sql`${stepRuns.placement}->>'signedIn' = 'true'`)
      : and(eq(stepRuns.runId, which.runId), sql`${stepRuns.placement}->>'actorId' = ${which.userId}`);
  const open = await db
    .select({ id: stepRuns.id, runId: stepRuns.runId, runnerId: stepRuns.runnerId, harness: stepRuns.harness, placement: stepRuns.placement })
    .from(stepRuns)
    .where(and(inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.placement}->>'kind' = 'personal'`, whose));
  const moved: { id: string; runId: string }[] = [];
  for (const step of open) {
    const from = step.placement as Personal;
    const { runnerId, harness } = step;
    if (!runnerId || (harness?.kind !== "codex" && harness?.kind !== "claude-code")) continue;
    const to = await inRunScope(db, step.runId, () => moveStep(db, { id: step.id, runId: step.runId, runnerId, harness: harness.kind }, from, which));
    if (to) moved.push({ id: step.id, runId: step.runId });
  }
  return moved;
}

async function moveStep(
  db: Db,
  step: { id: string; runId: string; runnerId: string; harness: SubscriptionHarness },
  from: Personal,
  which: ReEnrolled,
): Promise<boolean> {
  // One enrollment per CLI per runner: the step's own is gone, and the one there now is its own subscriber's.
  const there = await db
    .select({ id: subscriptionEnrollments.id, userId: subscriptionEnrollments.userId })
    .from(subscriptionEnrollments)
    .where(and(eq(subscriptionEnrollments.runnerId, step.runnerId), eq(subscriptionEnrollments.harness, step.harness)));
  const to = there[0];
  if (!to || to.userId !== from.actorId || to.id === from.enrollmentId) return false;
  return db.transaction(async (tx) => {
    const placement: Personal = { kind: "personal", enrollmentId: to.id, actorId: from.actorId };
    // Only from the enrollment read: a step another path moved or ended meanwhile stays as it is.
    const [row] = await tx
      .update(stepRuns)
      .set({ placement })
      .where(and(eq(stepRuns.id, step.id), inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.placement}->>'enrollmentId' = ${from.enrollmentId}`))
      .returning({ id: stepRuns.id });
    if (!row) return false;
    const [run] = await tx.select({ workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId }).from(runs).where(eq(runs.id, step.runId));
    if (run)
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: "runnerId" in which ? { type: "job", runId: step.runId } : { type: "user", userId: which.userId },
        agentId: run.agentId,
        jobId: step.runId,
        action: "job.subscriptionMoved",
        resource: { type: "job", id: step.runId },
        details: { enrollmentId: to.id, runnerId: step.runnerId },
      });
    counts.counter("dispand.personal.moves").add(1, { "dispand.result": "runnerId" in which ? "signin" : "continue" });
    emitLog("engine", "info", "personal step moved to its subscriber's new enrollment", { "dispand.step.id": step.id, "dispand.runner.id": step.runnerId });
    return true;
  });
}
