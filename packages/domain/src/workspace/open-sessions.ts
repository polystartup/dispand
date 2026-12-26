import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runners, stepRuns } from "../db/schema.ts";

// The sessions a runner has (`runners.open_sessions`), which a hold waits for (`at-work.ts`): each listed before its start
// goes, and removed only once its runner says it is gone: it ended there, or its hello doesn't list it. Kept on the runner, not
// on the step: a step ends before its session does (`submit_outputs`, a stop while the runner is away), or takes another one.
// Null until its first hello: an update to a null list leaves it null.

/** Writes that the session is about to start on the runner, for the run. A held workspace refuses it. */
export async function openSession(tx: Tx, { runnerId, sessionId, runId }: { runnerId: string; sessionId: string; runId: string }): Promise<void> {
  const entry = sql`jsonb_build_object(${sessionId}::text, jsonb_build_object('runId', ${runId}::text))`;
  await tx
    .update(runners)
    .set({ openSessions: sql`${runners.openSessions} || ${entry}` })
    .where(eq(runners.id, runnerId));
}

/** What the runner's hello lists is all it has: the list becomes that. A held workspace refuses it. */
export async function listSessions(tx: Tx, runnerId: string, sessionIds: string[]): Promise<void> {
  const [row] = await tx.select({ open: runners.openSessions }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
  const listed = new Map(Object.entries(row?.open ?? {}));
  const added = sessionIds.filter((id) => !listed.has(id));
  const steps = added.length
    ? await tx
        .select({ sessionId: stepRuns.sessionId, runId: stepRuns.runId })
        .from(stepRuns)
        .where(and(eq(stepRuns.runnerId, runnerId), inArray(stepRuns.sessionId, added)))
    : [];
  for (const id of added) listed.set(id, {});
  for (const { sessionId, runId } of steps) listed.set(sessionId!, { runId });
  await tx
    .update(runners)
    .set({ openSessions: Object.fromEntries(sessionIds.map((id) => [id, listed.get(id)!])) })
    .where(eq(runners.id, runnerId));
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
