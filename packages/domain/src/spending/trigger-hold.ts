import { eq } from "drizzle-orm";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, type triggers } from "../db/schema.ts";
import { ruleHeld } from "../models/resolve.ts";
import { placementFor, type RunFacts } from "../runners/grants.ts";
import { recordedName } from "../triggers/access.ts";
import { chargesNothing } from "./prices.ts";
import { type Applying, limitsFor, noRoom, type PeriodState, periodState } from "./scopes.ts";

/**
 * The budgets that hold a trigger's new work now (`by`, in lock order: its Jobs would wait at their
 * start, a spent workspace's, agent's or trigger's period), and until when at most: the
 * latest of their ends. It makes no Job meanwhile, and its waiting items name the first (`Scheduler.room`).
 * None for a schedule whose Jobs run on its owner's own subscription, or for an agent whose model doesn't charge.
 */
export async function triggerHold(
  db: Db | Tx,
  trigger: Pick<typeof triggers.$inferSelect, "id" | "name" | "access" | "agentId" | "ownerId">,
  now = new Date(),
): Promise<{ by: (Applying & { state: PeriodState })[]; until: Date } | null> {
  const { agentId } = trigger;
  const [agent] = await db
    .select({
      workspaceId: agents.workspaceId,
      model: agents.model,
      modelRule: agents.modelRule,
      harness: { id: harnesses.id, kind: harnesses.kind, runnerId: harnesses.runnerId },
    })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(eq(agents.id, agentId));
  if (!agent) return null;
  const limits = await limitsFor(
    db,
    { workspaceId: agent.workspaceId, agentId, chat: false, placement: null, trigger: { id: trigger.id, name: recordedName(trigger) } },
    now,
  );
  const by: (Applying & { state: PeriodState })[] = [];
  for (const b of limits.budgets) {
    const state = await periodState(db, agent.workspaceId, b, { zone: limits.timeZone, now });
    if (noRoom(state, 0)) by.push({ ...b, state });
  }
  if (by.length === 0) return null;
  // The Job it would make now, as its placement reads it: only a schedule's may be its owner's own work (`ownActor`).
  const run: RunFacts = {
    source: "agent",
    cause: null,
    trigger: { type: "schedule", scheduledFor: now.toISOString() },
    ownerId: trigger.ownerId,
    workspaceId: agent.workspaceId,
    triggerId: trigger.id,
    workflowId: null,
  };
  const { id, kind, runnerId } = agent.harness;
  const costs = agent.modelRule
    ? await ruleHeld(
        db,
        run,
        agent.modelRule,
        (await skillsAndTools(db, agentId)).tools.map((t) => t.toolId),
      )
    : runnerId
      ? (await placementFor(db, run, { kind, runnerId })).kind === "workspace"
      : !(await chargesNothing(db, id, agent.model));
  return costs ? { by, until: new Date(Math.max(...by.map((b) => b.state.end.getTime()))) } : null;
}
