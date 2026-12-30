import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import { harnesses, runners, runs, stepRuns, subscriptionEnrollments, tools } from "../db/schema.ts";
import { cliProblem } from "../engine/problems.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { message, storedText } from "../messages/index.ts";
import { allowed, memberProcedure, permittedTo } from "../rpc/context.ts";
import { emitLog } from "../telemetry/index.ts";
import { moveRunnerTools } from "./move-tools.ts";
import { WIDENING } from "../harnesses/procedures.ts";
import { readableRun } from "../workspace/access.ts";

const CLI = { "claude-code": ["claude", "Claude Code"], codex: ["codex", "Codex"] } as const;

/**
 * A manager moves a runner's harnesses to another runner of the workspace, at once, so its
 * agents' next sessions start there and it can then be revoked: a step not started yet follows
 * its harness, so does a session whose start never reached the source (`Engine.followMoved`), and a
 * chat's next session does (`engine/step-lifecycle.ts`). Live sessions stay where they run until they
 * end, and so do the run folders' files. Refused when the target can't run a moved harness (its CLI,
 * its model key or sign-in, as a start would refuse it), when it never connected, or when the source
 * holds a personal subscription, which is bound to it. A revoked source has no harness left: moving
 * it again moves only the runner tools it was revoked with.
 */
const move = permittedTo("runners")
  .input(
    z.object({
      runnerId: z.string(),
      targetId: z.string(),
      // Runner tools whose poll can't finish its walk: the manager moves them anyway, dropping that walk and its deferred items.
      abandon: z.array(z.string().max(200)).max(100).default([]),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.runnerId === input.targetId) throw new ORPCError("BAD_REQUEST", message("runners.move.sameRunner"));
    const workspaceId = context.access.workspaceId;
    const moved = await context.db.transaction(async (tx) => {
      // Both rows locked, in id order: no enrollment, revoke or pairing lands on either mid-move.
      const rows = await tx
        .select({
          id: runners.id,
          name: runners.name,
          clis: runners.clis,
          tools: runners.tools,
          lastSeenAt: runners.lastSeenAt,
          revokedAt: runners.revokedAt,
          access: runners.access,
          ownerId: runners.ownerId,
        })
        .from(runners)
        .where(and(inArray(runners.id, [input.runnerId, input.targetId]), eq(runners.workspaceId, workspaceId)))
        .orderBy(asc(runners.id))
        .for("update");
      const source = rows.find((r) => r.id === input.runnerId);
      const target = rows.find((r) => r.id === input.targetId);
      // A revoked source still gives up the runner tools it was revoked with: its sessions have failed.
      if (!source || !target || target.revokedAt) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
      if (!target.lastSeenAt) throw new ORPCError("BAD_REQUEST", message("runners.move.targetUnseen", { runner: target.name }));
      const [enrolled] = await tx
        .select({ id: subscriptionEnrollments.id })
        .from(subscriptionEnrollments)
        .where(eq(subscriptionEnrollments.runnerId, source.id))
        .limit(1);
      if (enrolled) throw new ORPCError("CONFLICT", message("runners.move.enrolled"));
      // Each runner tool of the source names a server of the runner's own config: the target must
      // report it too (a plugin's server, named by no config, is the target's record to allow).
      const [missing] = await tx
        .select({ runnerTool: tools.runnerTool })
        .from(tools)
        .where(and(eq(tools.workspaceId, workspaceId), eq(tools.kind, "runner"), eq(tools.runnerId, source.id), isNotNull(tools.runnerTool)))
        .then((rows) => rows.filter((t) => !target.tools.includes(t.runnerTool!)));
      if (missing) throw new ORPCError("BAD_REQUEST", message("tools.runnerNoServer", { runnerTool: missing.runnerTool! }));
      const list = await tx
        .select({
          id: harnesses.id,
          name: harnesses.name,
          kind: harnesses.kind,
          permissionMode: harnesses.permissionMode,
          access: harnesses.access,
          ownerId: harnesses.ownerId,
        })
        .from(harnesses)
        .where(and(eq(harnesses.runnerId, source.id), eq(harnesses.workspaceId, workspaceId)))
        // Locked, so an edit of one (its CLI, its mode) waits: the target is checked against what moves.
        .for("update");
      for (const h of list) {
        // A Private runner serves its owner alone: only their own Private harnesses go there (`harness.privateRunner`).
        if (target.access === "private" && (h.access !== "private" || h.ownerId !== target.ownerId))
          throw new ORPCError("BAD_REQUEST", message("harness.privateRunner"));
        // A mode wider than Default saved on its owner's own Private runner goes to a Workspace one only as Manage harnesses would let it (`refuseWider`).
        if (
          h.access === "private" &&
          target.access !== "private" &&
          WIDENING.includes(h.permissionMode ?? "default") &&
          !(await allowed({ ...context, db: tx }, "harnesses"))
        )
          throw new ORPCError("FORBIDDEN", message("harness.modeManagers"));
        const [cli, label] = CLI[h.kind as keyof typeof CLI];
        if (!target.clis[cli]) throw new ORPCError("BAD_REQUEST", message("harness.cliNotReported", { cli: label }));
        const problem = cliProblem(h.kind, target);
        const reason = problem && storedText(problem);
        if (reason && "key" in reason) throw new ORPCError("CONFLICT", message(reason.key, reason.values));
      }
      // The container runner allows bypass mode itself: only the bare install needs its local opt-in.
      const to = { id: target.id, name: target.name, bypassOptIn: !target.clis.sandboxed };
      if (!list.length) return { list, to };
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
      return { list, to };
    });
    // The sessions the source never got the start of follow their harness: they hold none of its tools.
    const followed = await context.engine.followMoved(input.runnerId);
    let toolsMoved;
    try {
      // The source's runner tools follow, each once nothing on the source still uses it.
      toolsMoved = await moveRunnerTools(context, { id: input.runnerId }, moved.to, input.abandon);
    } finally {
      // Then those sessions start, with the tools that moved: even if a tool's move failed, none is left waiting.
      for (const runId of followed) await context.engine.continueRun(runId);
    }
    emitLog("runners", "info", "runner harnesses moved", {
      "dispand.runner.id": input.runnerId,
      "dispand.count": moved.list.length,
      "dispand.tools.moved": toolsMoved.moved.length,
      "dispand.tools.left": toolsMoved.left.length,
    });
    return {
      harnesses: moved.list.map(({ id, name }) => ({ id, name })),
      // What the target doesn't report, for the manager to check there.
      bypass: moved.to.bypassOptIn ? moved.list.filter((h) => h.permissionMode === "bypassPermissions").map((h) => h.name) : [],
      codex: moved.list.some((h) => h.kind === "codex"),
      tools: toolsMoved,
    };
  });

/**
 * What still runs on a runner, or waits for it: its sessions and the steps pinned to it (a
 * session that keeps its transcript there). Only the Jobs the person may read are listed; a
 * manager, who alone can revoke it, is also told whether others remain, never how many.
 */
const work = memberProcedure.input(z.object({ runnerId: z.string() })).handler(async ({ input, context }) => {
  // Read before who may read each Job: a report that comes after a Job stops being shared is not shown.
  const waiting = (await context.hub.draining(input.runnerId))?.sessions ?? [];
  const rows = await context.db
    .select({
      runId: runs.id,
      sessionId: stepRuns.sessionId,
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
  const manager = await allowed(context, "runners");
  // Its runner tools still here: a tool left by a move (a poll's walk, its items) stops working once the runner is revoked.
  const left = await context.db
    .select({ id: tools.id, name: tools.name })
    .from(tools)
    .where(and(eq(tools.workspaceId, context.access.workspaceId), eq(tools.kind, "runner"), eq(tools.runnerId, input.runnerId)))
    .orderBy(asc(tools.name));
  return {
    tools: left,
    // While the runner stops (protocol 63): what each session it still waits for is doing.
    work: rows
      .filter((r) => r.readable)
      .map(({ runId, sessionId, agentName, status, live }) => {
        const drain = waiting.find((s) => s.id === sessionId)?.state;
        return { runId, agentName, status, live, ...(drain ? { drain } : {}) };
      }),
    ...(manager ? { otherWork: rows.some((r) => !r.readable) } : {}),
  };
});

export const moveProcedures = { move, work };
