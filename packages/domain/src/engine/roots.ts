import { addresseeOf } from "./addressee.ts";
import type { QuestionPayload } from "@dispand/runner-protocol";
import { and, asc, count, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agents, questions, roots, runs, stepRuns, workspaces, workspaceSettings, type RootKind } from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { newId } from "../ids.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { stored } from "../messages/index.ts";
import { meter, spanEvent } from "../telemetry/index.ts";
import { recordInteraction } from "./interactions.ts";
import type { Refused } from "./slots.ts";
import { budgetHolds } from "../spending/holds.ts";
import { waitOpen } from "./waits.ts";

// A root cause and its checkpoints. Every Job is counted against its root in
// `Engine.createJob`, with the root's row locked (`lockRoot`, before the trigger's and the
// agent's share locks, so `Engine.deleteAgents`'s order holds); its state is read where a session would
// work again (`rootGoing`).

const counts = meter("engine");

/** The tool name of a checkpoint's Approval (a `permission` question with no session). */
export const CHECKPOINT = "checkpoint";

/** The workspace's checkpoint when it has none set. */
export const DEFAULT_CHECKPOINT = 100;

/** Why no Job of a declined root is made. */
export const ROOT_STOPPED = stored("engine.stoppedAtCheckpoint");

/** How many Jobs of one root cause go before a person is asked to let them go on. */
export const Checkpoint = z.number().int().min(1).max(100_000);

/** The most agents a checkpoint's Approval names. */
const MAX_AGENTS = 20;

export async function checkpointOf(db: Db | Tx, workspaceId: string): Promise<number> {
  const [row] = await db.select({ checkpoint: workspaceSettings.checkpoint }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  return row?.checkpoint ?? DEFAULT_CHECKPOINT;
}

/** A new root cause, going, with nothing counted yet. */
export async function newRoot(db: Db | Tx, ownerId: string | null, workspaceId: string, kind: RootKind, runId: string | null): Promise<string> {
  const id = newId("root");
  await db.insert(roots).values({ id, ownerId, workspaceId, kind, runId });
  return id;
}

/**
 * Whether the run may work: its root cause is going (a workflow run has none, and goes), and its
 * install doesn't refuse its organization; and, asked for one of its steps, no limit holds that
 * step (`spending/holds.ts`), a workflow run's agent step included, nor its open wait (`engine/waits.ts`): every path that
 * resumes, starts or sends to a step asks here, so only settling the wait lets it go. `starting`: it would start a new turn (`heldBy`).
 */
export async function rootGoing(db: Db | Tx, runId: string, refused: Refused, stepId?: string, starting = false): Promise<boolean> {
  const [row] = await db.select({ state: roots.state }).from(runs).innerJoin(roots, eq(roots.id, runs.rootId)).where(eq(runs.id, runId));
  return (
    (!row || row.state === "going") &&
    !(await refusedRun(db, runId, refused)) &&
    !(stepId && ((await waitOpen(db, stepId)) || (await budgetHolds(db, stepId, undefined, starting))))
  );
}

/** Whether the install refuses the run's organization now; read only when it may refuse one. */
export async function refusedRun(db: Db | Tx, runId: string, refused: Refused): Promise<boolean> {
  if (!refused.organization) return false;
  const [row] = await db
    .select({ organizationId: workspaces.organizationId })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .where(eq(runs.id, runId));
  return !!row && refused.organization(row.organizationId);
}

/**
 * The one Approval a paused root waits on (its row is locked by the caller), asked of a person on
 * the Job `onJob` (in the chat, for a chat message), naming the root, its Jobs, the agents involved
 * and since when. Names and counts only; no content.
 */
export async function askCheckpoint(tx: Tx, root: typeof roots.$inferSelect, onJob: string): Promise<string> {
  const involved = await tx
    .selectDistinct({ name: jobAgentNameSql() })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.rootId, root.id), eq(runs.source, "agent")))
    .orderBy(asc(jobAgentNameSql()))
    .limit(MAX_AGENTS);
  const [chat] =
    root.kind === "chat" && root.runId
      ? await tx
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, root.runId), isNotNull(stepRuns.sessionId)))
          .limit(1)
      : [];
  const payload: QuestionPayload = {
    kind: "permission",
    toolName: CHECKPOINT,
    input: { rootKind: root.kind, jobs: root.jobs, agents: involved.flatMap((a) => (a.name ? [a.name] : [])), since: root.createdAt.toISOString() },
    canAlwaysAllow: true,
  };
  const id = newId("q");
  const runId = chat ? root.runId! : onJob;
  // It holds agents' names and counts, and moves on as before: the workspace's Jobs behind it never wait for someone who left.
  const addressee = await addresseeOf(tx, runId, { checkpoint: true });
  await tx.insert(questions).values({
    id,
    ownerId: addressee,
    addresseeId: addressee,
    runId,
    stepRunId: chat?.id ?? null,
    placement: chat ? "chat" : "notifications",
    kind: "approval",
    payload,
    status: "pending",
    rootId: root.id,
  });
  await recordInteraction(tx, { id, ownerId: addressee, runId, stepRunId: chat?.id ?? null, kind: "approval" }, "created");
  counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": "approval" });
  return id;
}

/**
 * The root reached its checkpoint with the Job `reachedBy` (its row is locked by the caller, its
 * Jobs counted): it pauses and asks a person (`askCheckpoint`).
 */
export async function pause(tx: Tx, root: typeof roots.$inferSelect, reachedBy: string): Promise<string> {
  await tx.update(roots).set({ state: "paused" }).where(eq(roots.id, root.id));
  const id = await askCheckpoint(tx, root, reachedBy);
  const { jobs } = root;
  // The root's own row, besides its Approval's: the Job that reached it, and how many it counts.
  await recordAudit(tx, {
    ownerId: root.ownerId,
    actor: { type: "job", runId: reachedBy },
    jobId: reachedBy,
    action: "checkpoint.reached",
    resource: { type: "root", id: root.id },
    details: { questionId: id, jobs },
  });
  counts.counter("dispand.checkpoints.reached").add(1);
  spanEvent("engine.checkpoint", { "dispand.root.id": root.id, "dispand.root.kind": root.kind, "dispand.root.jobs": jobs });
  await pausedGauge(tx);
  return id;
}

/** How many roots wait on a person now. */
export async function pausedGauge(db: Db | Tx) {
  const [row] = await db.select({ n: count() }).from(roots).where(eq(roots.state, "paused"));
  counts.gauge("dispand.roots.paused", { description: "Root causes paused at a checkpoint" }).record(row?.n ?? 0);
}
