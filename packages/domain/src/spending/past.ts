import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, stepRuns } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { agentLimitsOf } from "./limits.ts";
import { jobSpent } from "./reservations.ts";
import { limitsFor, stepOf } from "./scopes.ts";

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** Whose limit per Job: the workspace's, for the agents that set none, or an agent's own. */
export type JobLimitSubject = { scope: "workspace" } | { scope: "agent"; agentId: string };

/**
 * How many running Jobs a limit per Job of `cents` on `subject` would hold at their next model call:
 * the open, unpaused steps of active runs whose limit is the subject's and that spent `cents` or more,
 * read at use as the gate reads them. A workflow run's agent step counts on its own, as its limit
 * does; a chat, a person's Stem's work and a step on a person's own subscription have no limit per Job.
 */
export async function jobsPast(db: Db | Tx, workspaceId: string, subject: JobLimitSubject, cents: number): Promise<number> {
  const open = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), activeRun, inArray(stepRuns.status, OPEN_STEP), isNotNull(stepRuns.harnessId)));
  let past = 0;
  for (const { id } of open) {
    const s = await stepOf(db, id);
    if (!s?.agentId || s.pendingAction?.paused || (await limitsFor(db, s)).jobLimitCents === null) continue;
    const own = (await agentLimitsOf(db, workspaceId, s.agentId)).jobLimitCents !== null;
    const subjects = subject.scope === "agent" ? own && s.agentId === subject.agentId : !own;
    if (subjects && (await jobSpent(db, s, id)) >= cents * MICROS_PER_CENT) past++;
  }
  return past;
}
