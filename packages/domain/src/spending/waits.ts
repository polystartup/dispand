import { and, countDistinct, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, eventFires, pollItems, runs, stepRuns, triggers } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { stored } from "../messages/index.ts";

// What a reached budget holds, as counts that name nothing: the budget's item, a chat's top-up, the
// agent and trigger callouts and a deletion's proposal line read them.

/** What a waiting poll item or table change says while a budget holds its trigger (`Scheduler.room`). */
export const WAITING_FOR_BUDGET = stored("spending.waitingForBudget");

export type Waiting = {
  /** Jobs held at a budget: a trigger's, a button's or a person's start. */
  jobs: number;
  /** Chats whose reply waits. */
  chats: number;
  /** Jobs a consult started, held: their askers wait too. */
  consults: number;
  workflowRuns: number;
  /** A poll trigger's items, and another trigger's table changes, that wait to start a Job. */
  pollItems: number;
  tableChanges: number;
};

/** What the workspace's reached budget holds now. */
export async function waitingCounts(db: Db | Tx, workspaceId: string): Promise<Waiting> {
  const held = await db
    .select({
      runId: runs.id,
      source: runs.source,
      consult: sql<boolean>`${runs.cause}->>'kind' = 'consult'`,
      chat: sql<boolean>`coalesce((${stepRuns.start}->>'interactive')::boolean, false)`,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN), sql`${stepRuns.pendingAction}->>'paused' = 'budget'`));
  const of = (kind: (h: (typeof held)[number]) => boolean) => new Set(held.filter(kind).map((h) => h.runId)).size;
  const ofWorkspace = db
    .select({ id: triggers.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(eq(agents.workspaceId, workspaceId));
  const waiting = (table: typeof pollItems | typeof eventFires) =>
    and(inArray(table.triggerId, ofWorkspace), eq(table.status, "deferred"), eq(table.message, WAITING_FOR_BUDGET));
  const [[items], [changes]] = await Promise.all([
    db
      .select({ n: countDistinct(pollItems.id) })
      .from(pollItems)
      .where(waiting(pollItems)),
    db
      .select({ n: countDistinct(eventFires.id) })
      .from(eventFires)
      .where(waiting(eventFires)),
  ]);
  return {
    jobs: of((h) => h.source === "agent" && !h.consult && !h.chat),
    chats: of((h) => h.chat),
    consults: of((h) => h.consult && !h.chat),
    workflowRuns: of((h) => h.source === "workflow" && !h.chat),
    pollItems: items?.n ?? 0,
    tableChanges: changes?.n ?? 0,
  };
}
