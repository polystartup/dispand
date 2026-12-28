import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runners, stepRuns } from "../db/schema.ts";

// The sessions a runner has (`runners.open_sessions`), which a hold waits for (`at-work.ts`): each listed before its start
// goes, and removed only once its runner says it is gone: it ended there, or its hello doesn't list it, once the events before
// that hello are in. Kept on the runner, not on the step: a step ends before its session does (`submit_outputs`, a stop while the runner is away), or takes another one.
// Null until its first hello: an update to a null list leaves it null.

/** Writes that the session is about to start on the runner, for the run. A held workspace refuses it. */
export async function openSession(tx: Tx, { runnerId, sessionId, runId }: { runnerId: string; sessionId: string; runId: string }): Promise<void> {
  const entry = sql`jsonb_build_object(${sessionId}::text, jsonb_build_object('runId', ${runId}::text))`;
  await tx
    .update(runners)
    .set({ openSessions: sql`${runners.openSessions} || ${entry}` })
    .where(eq(runners.id, runnerId));
}

/**
 * What the runner's hello lists is there: added to its list. `settled`, once every event it sent before that hello is committed: what the
 * hello doesn't list is gone, and a list not known yet becomes the hello's. Until then what those events tell isn't in the database, a Job's
 * result among it, so what the list had stays. Nothing is added then: such an event may have ended a session after the hello was made.
 */
export async function listSessions(tx: Tx, runnerId: string, sessionIds: string[], settled = false): Promise<void> {
  const [row] = await tx.select({ open: runners.openSessions }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
  const open = row?.open;
  if (!open && !settled) return;
  const steps = await tx
    .select({ sessionId: stepRuns.sessionId, runId: stepRuns.runId })
    .from(stepRuns)
    .where(and(eq(stepRuns.runnerId, runnerId), inArray(stepRuns.sessionId, sessionIds)));
  const said: Record<string, { runId?: string }> = {
    ...Object.fromEntries(sessionIds.map((id) => [id, {}] as const)),
    ...Object.fromEntries(steps.map(({ sessionId, runId }) => [sessionId!, { runId }] as const)),
  };
  const openSessions = open && settled ? Object.fromEntries(Object.entries(open).filter(([id]) => id in said)) : { ...said, ...open };
  await tx.update(runners).set({ openSessions }).where(eq(runners.id, runnerId));
}

const has = (runnerId: string, sessionId: string) => and(eq(runners.id, runnerId), sql`${runners.openSessions} ? ${sessionId}::text`);

/** The session is gone from its runner, with all it ran. */
export async function closeSession(tx: Tx, runnerId: string, sessionId: string): Promise<void> {
  await tx
    .update(runners)
    .set({ openSessions: sql`${runners.openSessions} - ${sessionId}::text` })
    .where(has(runnerId, sessionId));
}

/** The session started something in the background: named before a move ends it, for information only. */
export async function leftRunning(tx: Db | Tx, runnerId: string, sessionId: string): Promise<void> {
  await tx
    .update(runners)
    .set({ openSessions: sql`jsonb_set(${runners.openSessions}, array[${sessionId}::text, 'background'], 'true')` })
    .where(has(runnerId, sessionId));
}
