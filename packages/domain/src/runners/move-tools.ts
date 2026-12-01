import { and, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  agentSkills,
  agentSkillToolPermissions,
  agentTools,
  harnesses,
  pollItems,
  questions,
  runs,
  skillPackages,
  stepRuns,
  tools,
  triggers,
} from "../db/schema.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import type { Engine } from "../engine/engine.ts";
import { ACTIVE_STEP, startUnseen } from "../engine/step-lifecycle.ts";
import { runnerServers, sessionTooling } from "../engine/tooling.ts";
import { askAgain, refreshRunnerActions } from "../tools/store.ts";
import { visible } from "../triggers/procedures.ts";
import type { RunnerHub } from "./hub.ts";

/** Why a runner tool stays on its runner for now: each is bound to it until it ends. */
export type ToolLeft = "harnessElsewhere" | "session" | "question" | "job" | "poll";

type Context = { db: Db; hub: Pick<RunnerHub, "request">; engine: Pick<Engine, "narrowWorkspaceSessions">; actorId: string; access: { workspaceId: string } };

/**
 * The runner tools of `source` that follow its harnesses to `target` (`runners.move`, once they
 * moved). A tool moves only when every agent that has it now runs on `target`, and nothing on the
 * source still uses it: a live session that has it, a question about it still owed, an open Job a
 * poll on it started, or a poll on it with deferred items or a walk under way. A moved tool goes
 * as a re-pointed one does: its actions are discovered again on the target, its Run grants reset
 * (its Off choices stay), and none of the state the source's server produced crosses (its polls'
 * cursor, watermark and items: each starts over with a baseline). Running the move again moves the
 * tools left once what holds them ended.
 */
export async function moveRunnerTools(context: Context, source: { id: string }, target: { id: string; name: string }, abandon: string[] = []) {
  const workspaceId = context.access.workspaceId;
  const candidates = await context.db
    .select({ id: tools.id, name: tools.name })
    .from(tools)
    .where(and(eq(tools.workspaceId, workspaceId), eq(tools.kind, "runner"), eq(tools.runnerId, source.id)));
  // What the source's live sessions have, read as each session's tooling is (`narrowSessions`): a
  // session starting meanwhile on the source holds its tool until it ends, its grants reset.
  const live = new Set<string>();
  if (candidates.length) {
    const sessions = await context.db
      .select({ sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .innerJoin(runs, eq(runs.id, stepRuns.runId))
      // One whose start never reached the source holds nothing there: it follows its harness (`Engine.followMoved`).
      .where(
        and(
          eq(stepRuns.runnerId, source.id),
          inArray(stepRuns.status, ACTIVE_STEP),
          inArray(runs.status, ACTIVE_RUN),
          isNotNull(stepRuns.sessionId),
          not(startUnseen),
        ),
      );
    for (const { sessionId } of sessions) for (const t of runnerServers(await sessionTooling(context.db, sessionId!), source.id)) live.add(t.id);
  }
  const moved: { id: string; name: string; polls: string[]; otherPolls: boolean; abandoned: boolean }[] = [];
  const left: { id: string; name: string; reasons: ToolLeft[] }[] = [];
  for (const candidate of candidates) {
    const outcome = await context.db.transaction(
      async (tx): Promise<{ reasons: ToolLeft[] } | { row: typeof tools.$inferSelect; polls: string[]; otherPolls: boolean; abandoned: boolean } | null> => {
        // Its poll triggers first (as a poll that starts a Job locks its trigger, then its agent, and an
        // agent save its agent, then the tool), then the tool row; both before anything is read. A page
        // being recorded waits (no Job, item or walk lands between this check and the reset), while a
        // failed poll Job's retry, which only shares its trigger's key, does not.
        await tx
          .select({ id: triggers.id })
          .from(triggers)
          .where(and(eq(triggers.kind, "poll"), sql`${triggers.config} ->> 'toolId' = ${candidate.id}`))
          .for("no key update");
        const [tool] = await tx
          .select()
          .from(tools)
          .where(and(eq(tools.id, candidate.id), eq(tools.runnerId, source.id)))
          .for("update");
        if (!tool) return null;
        const reasons = await holds(tx, tool.id, workspaceId, target.id, live.has(tool.id));
        // A poll whose walk can't finish (its source no longer takes the token) would hold the tool for
        // good: a manager may move it anyway, dropping that walk and its deferred items, once told so.
        const abandoned = reasons.includes("poll") && abandon.includes(tool.id);
        if (reasons.some((r) => r !== "poll" || !abandoned)) return { reasons };
        const [row] = await tx
          .update(tools)
          .set({ runnerId: target.id, actions: [], refreshedAt: null, catalogId: null, permissionRevision: sql`${tools.permissionRevision} + 1` })
          .where(eq(tools.id, tool.id))
          .returning();
        await askAgain(tx, tool.id);
        // A skill's choices are bound to the tool's target: its Off choices go with it to the new one, its Run grants don't.
        await tx
          .update(agentSkillToolPermissions)
          .set({ target: toolPermissionTarget(row!), unasked: [] })
          .where(and(eq(agentSkillToolPermissions.toolId, tool.id), eq(agentSkillToolPermissions.target, toolPermissionTarget(tool))));
        const reset = await tx
          .update(triggers)
          .set({ pollCursor: null, lastCheckedAt: null })
          .where(and(eq(triggers.kind, "poll"), sql`${triggers.config} ->> 'toolId' = ${tool.id}`))
          .returning({ id: triggers.id, name: triggers.name, agentId: triggers.agentId });
        if (reset.length)
          await tx.delete(pollItems).where(
            inArray(
              pollItems.triggerId,
              reset.map((t) => t.id),
            ),
          );
        // The polls to grant again that the person may see by name; the others only as "other polls".
        const seen = reset.length
          ? await tx
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(
                  inArray(
                    agents.id,
                    reset.flatMap((t) => (t.agentId ? [t.agentId] : [])),
                  ),
                  visible(workspaceId, context.actorId),
                ),
              )
          : [];
        const polls = reset.filter((t) => seen.some((a) => a.id === t.agentId)).map((t) => t.name);
        await recordAudit(tx, {
          workspaceId,
          ownerId: context.actorId,
          actor: { type: "user", userId: context.actorId },
          action: "tool.moved",
          resource: { type: "tool", id: tool.id },
          details: { toolName: tool.name, runnerId: target.id, runnerName: target.name, ...(abandoned ? { outcome: "poll-abandoned" } : {}) },
        });
        return { row: row!, polls, otherPolls: polls.length < reset.length, abandoned };
      },
    );
    if (!outcome) continue;
    if ("reasons" in outcome) {
      left.push({ id: candidate.id, name: candidate.name, reasons: outcome.reasons });
      continue;
    }
    moved.push({ id: candidate.id, name: candidate.name, polls: outcome.polls, otherPolls: outcome.otherPolls, abandoned: outcome.abandoned });
    // Discovered again on the target, after the commit: a hub round trip holds no row.
    await refreshRunnerActions(context.db, context.hub, outcome.row);
  }
  if (moved.length) await context.engine.narrowWorkspaceSessions(workspaceId);
  return { moved, left };
}

/** What still binds the tool to its runner, read under its row's lock. */
async function holds(tx: Tx, toolId: string, workspaceId: string, targetId: string, live: boolean): Promise<ToolLeft[]> {
  const reasons: ToolLeft[] = [];
  // An agent that has it, explicitly or through a skill package, whose harness isn't on the target:
  // the tool goes only to the runner its agents run on.
  const required = sql`${skillPackages.requiredToolIds} @> ${JSON.stringify([toolId])}::jsonb`;
  const [elsewhere] = await tx
    .select({ id: agents.id })
    .from(agents)
    .leftJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        or(isNull(harnesses.runnerId), ne(harnesses.runnerId, targetId)),
        or(
          exists(
            tx
              .select({ id: agentTools.toolId })
              .from(agentTools)
              .where(and(eq(agentTools.agentId, agents.id), eq(agentTools.toolId, toolId))),
          ),
          exists(
            tx
              .select({ id: agentSkills.packageId })
              .from(agentSkills)
              .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
              .where(and(eq(agentSkills.agentId, agents.id), required)),
          ),
        ),
      ),
    )
    .limit(1);
  if (elsewhere) reasons.push("harnessElsewhere");
  if (live) reasons.push("session");
  // Still owed to an open Job: an answer given after its Job stopped is owed to nothing.
  const [question] = await tx
    .select({ id: questions.id })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(
      and(
        inArray(runs.status, ACTIVE_RUN),
        sql`${questions.about} ->> 'toolId' = ${toolId}`,
        or(eq(questions.status, "pending"), and(eq(questions.status, "answered"), isNull(questions.deliveredAt))),
      ),
    )
    .limit(1);
  if (question) reasons.push("question");
  const [job] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.status, ACTIVE_RUN), sql`${runs.trigger} ->> 'type' = 'poll'`, sql`${runs.trigger} ->> 'toolId' = ${toolId}`))
    .limit(1);
  if (job) reasons.push("job");
  const [stuck] = await tx
    .select({ id: triggers.id })
    .from(triggers)
    .where(
      and(
        eq(triggers.kind, "poll"),
        sql`${triggers.config} ->> 'toolId' = ${toolId}`,
        or(
          isNotNull(triggers.pollCursor),
          exists(
            tx
              .select({ id: pollItems.id })
              .from(pollItems)
              .where(and(eq(pollItems.triggerId, triggers.id), eq(pollItems.status, "deferred"))),
          ),
        ),
      ),
    )
    .limit(1);
  if (stuck) reasons.push("poll");
  return reasons;
}
