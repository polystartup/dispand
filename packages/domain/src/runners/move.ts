import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import { harnesses, runners, runs, stepRuns, subscriptionEnrollments } from "../db/schema.ts";
import { cliProblem } from "../engine/problems.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { message, storedText } from "../messages/index.ts";
import { managerProcedure, memberProcedure } from "../rpc/context.ts";
import { emitLog } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";

const CLI = { "claude-code": ["claude", "Claude Code"], codex: ["codex", "Codex"] } as const;

/**
 * A manager moves a runner's harnesses to another runner of the workspace, at once, so its
 * agents' next sessions start there and it can then be revoked: a step not started yet follows
 * its harness, and a chat's next session does (`engine/step-lifecycle.ts`). Live sessions stay
 * where they run until they end, and so do the run folders' files. Refused when the target can't
 * run a moved harness (its CLI, its model key or sign-in, as a start would refuse it), when it
 * never connected, or when the source holds a personal subscription, which is bound to it.
 */
const move = managerProcedure.input(z.object({ runnerId: z.string(), targetId: z.string() })).handler(async ({ input, context }) => {
  if (input.runnerId === input.targetId) throw new ORPCError("BAD_REQUEST", message("runners.move.sameRunner"));
  const workspaceId = context.access.workspaceId;
  const moved = await context.db.transaction(async (tx) => {
    // Both rows locked, in id order: no enrollment, revoke or pairing lands on either mid-move.
    const rows = await tx
      .select({ id: runners.id, name: runners.name, clis: runners.clis, lastSeenAt: runners.lastSeenAt })
      .from(runners)
      .where(and(inArray(runners.id, [input.runnerId, input.targetId]), eq(runners.workspaceId, workspaceId), isNull(runners.revokedAt)))
      .orderBy(asc(runners.id))
      .for("update");
    const source = rows.find((r) => r.id === input.runnerId);
    const target = rows.find((r) => r.id === input.targetId);
    if (!source || !target) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
    if (!target.lastSeenAt) throw new ORPCError("BAD_REQUEST", message("runners.move.targetUnseen", { runner: target.name }));
    const [enrolled] = await tx
      .select({ id: subscriptionEnrollments.id })
      .from(subscriptionEnrollments)
      .where(eq(subscriptionEnrollments.runnerId, source.id))
      .limit(1);
    if (enrolled) throw new ORPCError("CONFLICT", message("runners.move.enrolled"));
    // Steps a former session left pinned to the source, freed with the move (nothing is lost between
    // the two), and before the harness rows are locked: a session's start locks its step, then its harness.
    await context.engine.runnerMoved(tx, source.id);
    const list = await tx
      .select({ id: harnesses.id, name: harnesses.name, kind: harnesses.kind, permissionMode: harnesses.permissionMode })
      .from(harnesses)
      .where(and(eq(harnesses.runnerId, source.id), eq(harnesses.workspaceId, workspaceId)))
      // Locked, so an edit of one (its CLI, its mode) waits: the target is checked against what moves.
      .for("update");
    for (const h of list) {
      const [cli, label] = CLI[h.kind as keyof typeof CLI];
      if (!target.clis[cli]) throw new ORPCError("BAD_REQUEST", message("harness.cliNotReported", { cli: label }));
      const problem = cliProblem(h.kind, target);
      const reason = problem && storedText(problem);
      if (reason && "key" in reason) throw new ORPCError("CONFLICT", message(reason.key, reason.values));
    }
    if (!list.length) return list;
    await tx
      .update(harnesses)
      .set({ runnerId: target.id })
      .where(
        inArray(
          harnesses.id,
          list.map((h) => h.id),
        ),
      );
    for (const h of list)
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "workspace.harnessMoved",
        resource: { type: "harness", id: h.id },
        details: { harnessName: h.name, runnerId: target.id, runnerName: target.name },
      });
    return list;
  });
  emitLog("runners", "info", "runner harnesses moved", { "dispand.runner.id": input.runnerId, "dispand.count": moved.length });
  return {
    harnesses: moved.map(({ id, name }) => ({ id, name })),
    // What the target doesn't report, for the manager to check there.
    bypass: moved.filter((h) => h.permissionMode === "bypassPermissions").map((h) => h.name),
    codex: moved.some((h) => h.kind === "codex"),
  };
});

/**
 * What still runs on a runner, or waits for it: its sessions and the steps pinned to it (a
 * session that keeps its transcript there). Only the Jobs the person may read are listed; a
 * manager, who alone can revoke it, is also told whether others remain, never how many.
 */
const work = memberProcedure.input(z.object({ runnerId: z.string() })).handler(async ({ input, context }) => {
  const rows = await context.db
    .select({
      runId: runs.id,
      agentName: runs.agentName,
      status: stepRuns.status,
      live: isNotNull(stepRuns.startDeliveredAt).mapWith(Boolean),
      readable: sql<boolean>`coalesce(${readableRun({ db: context.db, ownerId: context.actorId, job: context.job })}, false)`.mapWith(Boolean),
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(stepRuns.runnerId, input.runnerId),
        eq(runs.workspaceId, context.access.workspaceId),
        inArray(stepRuns.status, OPEN_STEP),
        not(isNull(stepRuns.sessionId)),
      ),
    )
    .orderBy(asc(stepRuns.startedAt), asc(stepRuns.id));
  const manager = context.access.role === "owner" || context.access.role === "manager";
  return {
    work: rows.filter((r) => r.readable).map(({ runId, agentName, status, live }) => ({ runId, agentName, status, live })),
    ...(manager ? { otherWork: rows.some((r) => !r.readable) } : {}),
  };
});

export const moveProcedures = { move, work };
