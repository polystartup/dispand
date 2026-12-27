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
 * None for a trigger whose Jobs run on its owner's own subscription, or for an agent whose model doesn't charge.
 */
export async function triggerHold(
  db: Db | Tx,
  trigger: Pick<typeof triggers.$inferSelect, "id" | "name" | "access" | "agentId" | "ownerId" | "kind">,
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
  const by = await spentBudgets(db, trigger, agent.workspaceId, now);
  if (by.length === 0) return null;
  // The Job it would make now, as its placement reads it (`ownActor`): fired as its kind fires it.
  const run: RunFacts = {
    source: "agent",
    cause: null,
    trigger: firing(trigger, now),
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

/**
 * The budgets with no room left for a trigger's metered work now, whoever pays for it: a rule's connections that charge
 * are held by them, as `resolveRule` holds them (Take next's pick, `engine/take-next.ts`).
 */
export async function spentBudgets(
  db: Db | Tx,
  trigger: Pick<typeof triggers.$inferSelect, "id" | "name" | "access" | "agentId">,
  workspaceId: string,
  now = new Date(),
): Promise<(Applying & { state: PeriodState })[]> {
  const limits = await limitsFor(
    db,
    { workspaceId, agentId: trigger.agentId, chat: false, placement: null, trigger: { id: trigger.id, name: recordedName(trigger) } },
    now,
  );
  const by: (Applying & { state: PeriodState })[] = [];
  for (const b of limits.budgets) {
    const state = await periodState(db, workspaceId, b, { zone: limits.timeZone, now });
    if (noRoom(state, 0)) by.push({ ...b, state });
  }
  return by;
}

/** What a Job of `trigger` would be fired with, as far as its placement reads it: its kind, never an item. */
function firing(trigger: Pick<typeof triggers.$inferSelect, "id" | "kind">, now: Date): RunFacts["trigger"] {
  if (trigger.kind === "primitive") return { type: "event", eventId: "", outputs: {} };
  if (trigger.kind === "poll") return { type: "poll", triggerId: trigger.id, itemId: "", toolId: "", action: "", outputs: {} };
  if (trigger.kind === "webhook") return { type: "webhook", triggerId: trigger.id, itemId: "", outputs: {} };
  return { type: "schedule", scheduledFor: now.toISOString() };
}
