import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { audit, runs, stepRuns, subscriptionEnrollments, type Placement } from "../db/schema.ts";
import { inRunScope } from "../db/scope.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { OPEN_STEP } from "./step-status.ts";

// A personal step keeps the enrollment it was placed on (`runners/grants.ts`). When that one ended and its own
// subscriber enrolls the same CLI on the same runner again, the step moves to the new one: never to another person's,
// another runner's, nor to the workspace's credential. Why it ended is read at the move, from its trail (written with its
// end): after a new sign-in it moves by itself; after anything else (the subscriber stopped using it) only once they continue it.

const counts = meter("engine");

type SubscriptionHarness = (typeof subscriptionEnrollments.$inferSelect)["harness"];
type Personal = Extract<Placement, { kind: "personal" }>;
type Step = { id: string; runId: string; workspaceId: string; runnerId: string; harness: SubscriptionHarness };
/** The steps on a runner where a subscription was enrolled, which move only after a new sign-in, or those of a run its subscriber continues. */
export type ReEnrolled = { runnerId: string } | { runId: string; userId: string };

/** Moves the open personal steps `which` names to their subscriber's live enrollment of their CLI on their runner; returns those moved. */
export async function reEnroll(db: Db, which: ReEnrolled): Promise<{ id: string; runId: string }[]> {
  const whose =
    "runnerId" in which
      ? eq(stepRuns.runnerId, which.runnerId)
      : and(eq(stepRuns.runId, which.runId), sql`${stepRuns.placement}->>'actorId' = ${which.userId}`);
  const open = await db
    .select({
      id: stepRuns.id,
      runId: stepRuns.runId,
      workspaceId: runs.workspaceId,
      runnerId: stepRuns.runnerId,
      harness: stepRuns.harness,
      placement: stepRuns.placement,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.placement}->>'kind' = 'personal'`, whose));
  const moved: { id: string; runId: string }[] = [];
  // Read once per enrollment however many steps it held.
  const ends = new Map<string, Promise<boolean>>();
  const signedIn = (workspaceId: string, enrollmentId: string) => {
    if (!ends.has(enrollmentId)) ends.set(enrollmentId, endedForSignIn(db, workspaceId, enrollmentId));
    return ends.get(enrollmentId)!;
  };
  for (const step of open) {
    const { runnerId, harness } = step;
    if (!runnerId || (harness?.kind !== "codex" && harness?.kind !== "claude-code")) continue;
    const at = { id: step.id, runId: step.runId, workspaceId: step.workspaceId, runnerId, harness: harness.kind };
    if (await inRunScope(db, step.runId, () => moveStep(db, at, step.placement as Personal, which, signedIn))) moved.push({ id: step.id, runId: step.runId });
  }
  return moved;
}

async function moveStep(
  db: Db,
  step: Step,
  from: Personal,
  which: ReEnrolled,
  signedIn: (workspaceId: string, enrollmentId: string) => Promise<boolean>,
): Promise<boolean> {
  // One enrollment per CLI per runner: the step's own is gone, and the one there now is its own subscriber's.
  const [to] = await db
    .select({ id: subscriptionEnrollments.id, userId: subscriptionEnrollments.userId })
    .from(subscriptionEnrollments)
    .where(and(eq(subscriptionEnrollments.runnerId, step.runnerId), eq(subscriptionEnrollments.harness, step.harness)));
  if (!to || to.userId !== from.actorId || to.id === from.enrollmentId) return false;
  if ("runnerId" in which && !(await signedIn(step.workspaceId, from.enrollmentId))) return false;
  return db.transaction(async (tx) => {
    const placement: Personal = { kind: "personal", enrollmentId: to.id, actorId: from.actorId };
    // Only from the enrollment read, and to one still there: a step another path moved or ended meanwhile stays as it is.
    // Should the new one end meanwhile, its own trail decides the next move.
    const [row] = await tx
      .update(stepRuns)
      .set({ placement })
      .where(
        and(
          eq(stepRuns.id, step.id),
          inArray(stepRuns.status, OPEN_STEP),
          sql`${stepRuns.placement}->>'enrollmentId' = ${from.enrollmentId}`,
          exists(tx.select({ id: subscriptionEnrollments.id }).from(subscriptionEnrollments).where(eq(subscriptionEnrollments.id, to.id))),
        ),
      )
      .returning({ id: stepRuns.id });
    if (!row) return false;
    const [run] = await tx.select({ ownerId: runs.ownerId, agentId: runs.agentId }).from(runs).where(eq(runs.id, step.runId));
    if (run)
      await recordAudit(tx, {
        workspaceId: step.workspaceId,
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

/**
 * Whether the enrollment ended for a new sign-in, by the row its end wrote (`endEnrollments`): the runner reported
 * another sign-in, or its subscriber enrolled again in its place. Anything else (they stopped using it, lost access), or
 * no row, was not.
 */
async function endedForSignIn(db: Db, workspaceId: string, enrollmentId: string): Promise<boolean> {
  const [end] = await db
    .select({ actor: audit.actor, details: audit.details })
    .from(audit)
    .where(and(eq(audit.workspaceId, workspaceId), eq(audit.action, "workspace.subscriptionEnded"), sql`${audit.details}->>'enrollmentId' = ${enrollmentId}`))
    .limit(1);
  const reason = end?.details?.reason;
  return reason === "identity-changed" || (reason === "replaced" && end?.actor.type === "user" && end.actor.userId === end.details?.userId);
}
