import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, organizationMembers, runs, user, workspaceMembers, workspaces } from "../db/schema.ts";
import type { InitialContext } from "../rpc/context.ts";

export type RunReader = Pick<InitialContext, "db"> & { ownerId: string; job?: { runId: string } };

/** The workspaces this person can open with their current organization and workspace memberships. */
export function accessibleWorkspaces({ db, ownerId: userId, job }: RunReader) {
  if (job) {
    const caller = alias(runs, "caller_run");
    return db
      .select({ id: caller.workspaceId })
      .from(caller)
      .where(and(eq(caller.id, job.runId), eq(caller.ownerId, userId)));
  }
  return db
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(organizationMembers, and(eq(organizationMembers.organizationId, workspaces.organizationId), eq(organizationMembers.userId, userId)))
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)))
    .where(or(eq(organizationMembers.role, "owner"), isNotNull(workspaceMembers.userId)));
}

/**
 * The runs a reader may read: every run of the workspaces they may open, whoever started it; a Job,
 * those of its own workspace. Reading one is no right to act on it: whatever changes a run, answers
 * it or ends it says itself who may.
 */
export const readableRun = (context: RunReader) => inArray(runs.workspaceId, accessibleWorkspaces(context));

/** Joins `user` as a run's person when that isn't `readerId`: the name a list or a run's page gives it, none on the reader's own. */
export const otherStarter = (readerId: string) => and(eq(user.id, runs.ownerId), ne(user.id, readerId));

/**
 * Whose private things (their own Stem's, apart from others') a reader sees: the person, or a Job
 * of their own Stem; any other Job reads as no one, since the workspace reads any other agent's Job.
 */
export async function privateViewer(context: RunReader): Promise<string> {
  if (!context.job) return context.ownerId;
  const [agent] = await context.db
    .select({ builtIn: agents.builtIn, ownerId: agents.ownerId })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.id, context.job.runId));
  return agent?.builtIn === "assistant" && agent.ownerId === context.ownerId ? context.ownerId : "";
}
