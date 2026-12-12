import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { runs, stepRuns } from "../db/schema.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { isCloud } from "./harness.ts";

// Steered Jobs: a Job that received outside text, text no person or approved proposal of its
// workspace wrote for it to act on, asks before every change from then on (SECURITY.md). The mark
// is written once, in the transaction that records what steered it, before the text can reach the
// Job; every decision reads it at use (`platform/call.ts`, `engine/tooling.ts`, `consultProblem`),
// and nothing else copies it. A chat conversation is one Job: it stays steered to its end.

const counts = meter("engine");

/**
 * What steered a Job: a consult's answer (`Consulting.deliverConsult`), or a tool's result read
 * from outside (`PlatformTool.steers`): a skill search, a marketplace's entries, one entry's
 * contents, a marketplace added. A community skill's text will mark it the same way.
 */
export type SteerKind = "consult-answer" | "skill-search" | "plugins-discover" | "plugins-preview" | "marketplace-add";

/** Whether the Job received outside text: read at each call, never kept anywhere else. */
export async function isSteered(db: Db | Tx, runId: string): Promise<boolean> {
  const [run] = await db.select({ at: runs.steeredAt }).from(runs).where(eq(runs.id, runId));
  return !!run?.at;
}

/**
 * Marks the Job steered, in the transaction that records the outside text it receives: once, with
 * its Audit row (ids and kinds only), its metric and a span event. Later text finds it marked.
 */
export async function markSteered(tx: Tx, runId: string, kind: SteerKind, from: { questionId?: string; consultedJobId?: string } = {}): Promise<void> {
  const [marked] = await tx
    .update(runs)
    .set({ steeredAt: new Date() })
    .where(and(eq(runs.id, runId), isNull(runs.steeredAt)))
    .returning({ ownerId: runs.ownerId, agentId: runs.agentId });
  if (!marked) return;
  await recordAudit(tx, {
    ownerId: marked.ownerId,
    actor: { type: "job", runId },
    agentId: marked.agentId,
    jobId: runId,
    action: "job.steered",
    resource: { type: "job", id: runId },
    details: { reason: kind, ...from },
  });
  counts.counter("dispand.jobs.steered").add(1, { "dispand.steer.kind": kind });
  spanEvent("engine.job.steered", { "dispand.job.id": runId, "dispand.steer.kind": kind });
  emitLog("engine", "info", "job steered", { "dispand.job.id": runId, "dispand.steer.kind": kind });
}

/**
 * Whether the Job's session runs on a cloud harness now: its one session step (its agent's, or a
 * chat's trigger node), as last started. A CLI session can't run steered yet, so steering text
 * never reaches one: such a Job keeps the same-side reach.
 */
export async function onCloudHarness(db: Db | Tx, runId: string): Promise<boolean> {
  const started = await db
    .select({ harness: stepRuns.harness })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harness)));
  return started.length > 0 && started.every((s) => isCloud(s.harness!));
}
