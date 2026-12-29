import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type runs, stepRuns } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";

type Run = Pick<typeof runs.$inferSelect, "source" | "conversationId" | "status" | "contentRemovedAt">;

/**
 * Whether a person may still add context to the run (`runs.addContext`): an agent's Job, not a conversation (its own composer
 * takes messages), running or waiting, its content still kept. Who may is the person it runs for alone (`requireOwnedRun`):
 * someone else's words would spend their subscription, and writing together in one conversation isn't offered.
 */
export const takesContext = (run: Run) =>
  run.source === "agent" && run.conversationId === null && ACTIVE_RUN.includes(run.status) && run.contentRemovedAt === null;

/** Whether the run's work goes on its person's own subscription: a step of it placed on their personal plan (`runners/grants.ts`). */
export async function onOwnSubscription(db: Db | Tx, run: { id: string; ownerId: string | null }): Promise<boolean> {
  if (!run.ownerId) return false;
  const [own] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, run.id), sql`${stepRuns.placement}->>'kind' = 'personal'`, sql`${stepRuns.placement}->>'actorId' = ${run.ownerId}`))
    .limit(1);
  return !!own;
}
