import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runners } from "../db/schema.ts";

// The sessions a runner has (`runners.open_sessions`), which a hold waits for (`at-work.ts`): each written with the number of
// its start, before that goes, and removed once its runner says it ended, or came back without it. Kept on the runner, not on the
// step: a step ends before its session does (`submit_outputs`, a stop while the runner is away), or takes another one.

/**
 * How long a session counts after the last sign of it (its start, its latest event, its runner's connection), once its runner
 * no longer says anything. A turn has no limit of its own, but one that goes on reports: a day of silence is a machine that is gone.
 */
export const OPEN_SESSION_MS = 24 * 3600_000;

/** Writes that the session is about to start on the runner, for the run. A held workspace refuses it. */
export async function openSession(tx: Tx, { runnerId, sessionId, runId }: { runnerId: string; sessionId: string; runId: string }): Promise<void> {
  const entry = sql`jsonb_build_object(${sessionId}::text, jsonb_build_object('at', ${new Date().toISOString()}::text, 'runId', ${runId}::text))`;
  await tx
    .update(runners)
    .set({ openSessions: sql`${runners.openSessions} || ${entry}` })
    .where(eq(runners.id, runnerId));
}

const has = (runnerId: string, sessionId: string) => and(eq(runners.id, runnerId), sql`${runners.openSessions} ? ${sessionId}::text`);

/** The session is gone from its runner. */
export async function closeSession(db: Db | Tx, runnerId: string, sessionId: string): Promise<void> {
  await db
    .update(runners)
    .set({ openSessions: sql`${runners.openSessions} - ${sessionId}::text` })
    .where(has(runnerId, sessionId));
}

/** The session started something that may outlive its turn: said before its chat is ended to move the workspace. */
export async function leftRunning(tx: Tx, runnerId: string, sessionId: string): Promise<void> {
  await tx
    .update(runners)
    .set({ openSessions: sql`jsonb_set(${runners.openSessions}, array[${sessionId}::text, 'background'], 'true')` })
    .where(has(runnerId, sessionId));
}

/** The ids of the sessions the runner has, as far as it said. */
export async function openOn(db: Db | Tx, runnerId: string): Promise<string[]> {
  const [row] = await db.select({ open: runners.openSessions }).from(runners).where(eq(runners.id, runnerId));
  return Object.keys(row?.open ?? {});
}
