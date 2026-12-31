import { eq, inArray } from "drizzle-orm";
import { payerOf } from "./own-key.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, type triggers } from "../db/schema.ts";
import { ruleHeld } from "../models/resolve.ts";
import { placementFor, type RunFacts } from "../runners/grants.ts";
import { recordedName } from "../triggers/access.ts";
import { chargesNothing } from "./prices.ts";
import { DEFAULT_TIME_ZONE, limitRows, limitsOfRows } from "./limits.ts";
import { type Applying, limitsFrom, noRoom, type PeriodState, periodStates, rowOf } from "./scopes.ts";

/**
 * The budgets that hold a trigger's new work now (`by`, in lock order: its Jobs would wait at their
 * start, a spent workspace's, agent's or trigger's period), and until when at most: the
 * latest of their ends. It makes no Job meanwhile, and its waiting items name the first (`Scheduler.room`).
 * None for a trigger whose Jobs run on its owner's own subscription or Private model key, or for an agent whose model doesn't charge.
 */
export async function triggerHold(db: Db | Tx, trigger: Hold, now = new Date()): Promise<{ by: (Applying & { state: PeriodState })[]; until: Date } | null> {
  return (await triggerHolds(db, [trigger], now)).get(trigger.id) ?? null;
}
type Hold = Pick<typeof triggers.$inferSelect, "id" | "name" | "access" | "agentId" | "ownerId" | "kind">;

/**
 * `triggerHold` of several triggers, read together: their agents in one statement, their limits in one (`limitRows`), and
 * their budgets' periods in a few (`periodStates`). What only a held one reads, whether its work would charge, is read for each.
 */
export async function triggerHolds(
  db: Db | Tx,
  list: Hold[],
  now = new Date(),
): Promise<Map<string, { by: (Applying & { state: PeriodState })[]; until: Date } | null>> {
  const holds = new Map<string, { by: (Applying & { state: PeriodState })[]; until: Date } | null>();
  if (!list.length) return holds;
  const agentIds = [...new Set(list.map((t) => t.agentId))];
  const found = await db
    .select({
      id: agents.id,
      workspaceId: agents.workspaceId,
      model: agents.model,
      modelRule: agents.modelRule,
      harness: {
        id: harnesses.id,
        kind: harnesses.kind,
        runnerId: harnesses.runnerId,
        access: harnesses.access,
        type: harnesses.type,
        apiKeySealed: harnesses.apiKeySealed,
      },
    })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(inArray(agents.id, agentIds));
  const agentOf = new Map(found.map((a) => [a.id, a]));
  const spent = new Map<string, (Applying & { state: PeriodState })[]>();
  for (const workspaceId of new Set(found.map((a) => a.workspaceId))) {
    const of = list.filter((t) => agentOf.get(t.agentId)?.workspaceId === workspaceId);
    for (const [id, by] of await spentBudgetsOf(db, of, workspaceId, now)) spent.set(id, by);
  }
  for (const trigger of list) {
    const agent = agentOf.get(trigger.agentId);
    const by = spent.get(trigger.id) ?? [];
    holds.set(trigger.id, agent && by.length ? await charged(db, trigger, agent, by, now) : null);
  }
  return holds;
}

/** The hold of a trigger whose budgets `by` have no room: none when its Jobs run on its owner's own subscription, or its agent's model charges nothing. */
async function charged(
  db: Db | Tx,
  trigger: Hold,
  agent: {
    workspaceId: string;
    model: string | null;
    modelRule: typeof agents.$inferSelect.modelRule;
    harness: { id: string; kind: string; runnerId: string | null; access: string; type: string; apiKeySealed: string | null };
  },
  by: (Applying & { state: PeriodState })[],
  now: Date,
) {
  const { agentId } = trigger;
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
    : payerOf(agent.harness).kind === "owner"
      ? false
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
  return (await spentBudgetsOf(db, [trigger], workspaceId, now)).get(trigger.id)!;
}

/** `spentBudgets` of several triggers of the workspace, by trigger: their limits in one statement, their periods' rows in a few. */
async function spentBudgetsOf(
  db: Db | Tx,
  list: Pick<typeof triggers.$inferSelect, "id" | "name" | "access" | "agentId">[],
  workspaceId: string,
  now: Date,
): Promise<Map<string, (Applying & { state: PeriodState })[]>> {
  const rows = await limitRows(db, workspaceId, { agentIds: [...new Set(list.map((t) => t.agentId))], triggerIds: list.map((t) => t.id) }, now);
  const budgets = list.map((t) => {
    const s = { agentId: t.agentId, chat: false, placement: null, trigger: { id: t.id, name: recordedName(t) } };
    return limitsFrom(limitsOfRows(rows, { agentId: t.agentId, triggerId: t.id }), s);
  });
  // Their periods' rows, each budget once: the workspace's and an agent's are every one of their triggers'.
  const keys = new Map<string, Applying>();
  for (const b of budgets.flatMap((l) => l.budgets)) keys.set(JSON.stringify(rowOf(b)), b);
  const zone = budgets[0]?.timeZone ?? DEFAULT_TIME_ZONE;
  const states = await periodStates(db, workspaceId, [...keys.values()], { zone, now });
  const stateOf = new Map([...keys.keys()].map((k, i) => [k, states[i]!]));
  return new Map(
    list.map((t, i) => [
      t.id,
      budgets[i]!.budgets.flatMap((b) => {
        const state = stateOf.get(JSON.stringify(rowOf(b)))!;
        return noRoom(state, 0) ? [{ ...b, state }] : [];
      }),
    ]),
  );
}

/** What a Job of `trigger` would be fired with, as far as its placement reads it: its kind, never an item. */
function firing(trigger: Pick<typeof triggers.$inferSelect, "id" | "kind">, now: Date): RunFacts["trigger"] {
  if (trigger.kind === "primitive") return { type: "event", eventId: "", outputs: {} };
  if (trigger.kind === "poll") return { type: "poll", triggerId: trigger.id, itemId: "", toolId: "", action: "", outputs: {} };
  if (trigger.kind === "webhook") return { type: "webhook", triggerId: trigger.id, itemId: "", outputs: {} };
  return { type: "schedule", scheduledFor: now.toISOString() };
}
