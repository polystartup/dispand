import { and, eq, exists, inArray, isNotNull, not, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, organizationMembers, runs, workspaceMembers, workspaces } from "../db/schema.ts";
import type { InitialContext } from "../rpc/context.ts";

export type RunReader = Pick<InitialContext, "db" | "job"> & { ownerId: string };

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

/** A Job tool keeps its existing owner's rights within its own workspace. It never inherits a person's workspace grants. */
export function readableRun(context: RunReader) {
  const assistantChat = exists(
    context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, runs.agentId), eq(agents.builtIn, "assistant"))),
  );
  // A Job reads its person's runs, but an Assistant's chats only when it is that Assistant's: a
  // shared agent started by someone never reads their private conversations.
  if (context.job)
    return and(
      inArray(runs.workspaceId, accessibleWorkspaces(context)),
      eq(runs.ownerId, context.ownerId),
      or(eq(runs.agentId, context.job.agentId), not(assistantChat)),
    );
  // A person reads their own runs and the workspace's agent Jobs, but no other person's Assistant chat.
  return and(
    inArray(runs.workspaceId, accessibleWorkspaces(context)),
    or(eq(runs.ownerId, context.ownerId), and(eq(runs.source, "agent"), not(assistantChat))),
  );
}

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
