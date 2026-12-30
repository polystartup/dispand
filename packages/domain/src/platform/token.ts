import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, min, not, notExists, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { inScope, SYSTEM, type Scope } from "../db/scope.ts";
import { runs, stepRuns, workspaces } from "../db/schema.ts";
import { STEERED_SESSION_OWED, UNSTEERED_SESSION } from "../engine/steering.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { secretAad, SecretError, type SecretBox } from "../secrets.ts";
import type { JobIdentity } from "./call.ts";

// A Job's token: what its session presents to the Job endpoint. Random, per Job, dead with the
// Job, and rotated when a finished chat reopens or a personal action pauses. The database keeps its hash (to find the Job) and its sealed form (to hand it to the
// Job's sessions, at each start), never the token itself.

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
/** Where a Job's token is sealed: its run's row. */
export const tokenAad = (runId: string) => secretAad("runs", runId, "token");

/** A new token for the Job `runId`, with what the run's row stores of it. */
export function issueJobToken(secrets: SecretBox, runId: string): { token: string; hash: string; sealed: string } {
  const token = `dj_${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashOf(token), sealed: secrets.seal(token, tokenAad(runId)) };
}

/** The Job's token, opened from its run; null when it has none (or it wasn't sealed for this run). */
export function jobTokenOf(secrets: SecretBox, run: { id: string; tokenSealed: string | null }): string | null {
  if (!run.tokenSealed) return null;
  try {
    return secrets.open(run.tokenSealed, tokenAad(run.id));
  } catch (err) {
    if (err instanceof SecretError) return null;
    throw err;
  }
}

/**
 * The Job a token names, while that Job is still going, with the scope of its run. The lookup runs under SYSTEM, by ids,
 * statuses and the token's hash: the token is all there is. Not once the Job is steered while its runner session wasn't
 * started steered (`UNSTEERED_SESSION`, read in the run's scope): that session gets nothing more of Dispand's, its tools'
 * results included, and the steered start it resumes in calls again.
 */
export async function jobOfToken(db: Db, token: string): Promise<(JobIdentity & { scope: Required<Scope> }) | null> {
  if (!token.startsWith("dj_")) return null;
  const hash = hashOf(token);
  const [run] = await inScope(SYSTEM, () =>
    db
      .select({
        id: runs.id,
        ownerId: runs.ownerId,
        agentId: runs.agentId,
        tokenHash: runs.tokenHash,
        traceId: runs.traceId,
        spanId: runs.spanId,
        workspaceId: runs.workspaceId,
        organizationId: workspaces.organizationId,
      })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(and(eq(runs.tokenHash, hash), eq(runs.source, "agent"), inArray(runs.status, ["running", "waiting"]))),
  );
  // A Job with no person gets no tools of Dispand's until procedures are gated by workspace role.
  if (!run?.agentId || !run.tokenHash || !run.ownerId) return null;
  // The lookup is by hash; the comparison itself takes the same time whatever the stored value.
  if (!timingSafeEqual(Buffer.from(run.tokenHash), Buffer.from(hash))) return null;
  const scope = { userId: run.ownerId, organizationId: run.organizationId, workspaceId: run.workspaceId };
  // Again in the run's scope, in one statement: still this token's live Job, and not steered past a session started
  // unsteered. Its steps' starts are content, never read under SYSTEM. With what this token's session began under.
  const [live] = await inScope(scope, () =>
    db
      .select({
        shareVersion: min(stepRuns.shareVersion),
        // The runners its steps are on as the token is checked: those a request with it may come from (`runners/serves.ts`).
        runners: sql<string[]>`coalesce(array_agg(distinct ${stepRuns.runnerId}) filter (where ${stepRuns.runnerId} is not null), '{}')`,
      })
      .from(runs)
      .leftJoin(stepRuns, eq(stepRuns.runId, runs.id))
      .where(
        and(
          eq(runs.id, run.id),
          eq(runs.tokenHash, hash),
          inArray(runs.status, ["running", "waiting"]),
          or(
            not(STEERED_SESSION_OWED),
            notExists(
              db
                .select({ id: stepRuns.id })
                .from(stepRuns)
                .where(and(eq(stepRuns.runId, runs.id), inArray(stepRuns.status, ACTIVE_STEP), UNSTEERED_SESSION)),
            ),
          ),
        ),
      )
      .groupBy(runs.id),
  );
  if (!live) return null;
  return {
    runId: run.id,
    ownerId: run.ownerId,
    workspaceId: run.workspaceId,
    agentId: run.agentId,
    shareVersion: live.shareVersion ?? undefined,
    runners: live.runners,
    scope,
    traceId: run.traceId,
    spanId: run.spanId,
  };
}
