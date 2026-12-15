import { and, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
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

/**
 * The one condition on reading a run, for a person or a Job: the reader may open its workspace, and the run is in no
 * conversation and today's rule lets them read it, or its conversation is shared, or the reader's person started it.
 * A run points to its conversation (`runs.conversation_id`); the conversation's own row alone says whose it is, read
 * at use, so sharing and stopping carry every run it consulted. A Job's person here is its own conversation's, while
 * that one isn't shared; a Job in no conversation has none, and reads no conversation that isn't shared.
 */
export function readableRun(context: RunReader) {
  const assistantChat = exists(
    context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, runs.agentId), eq(agents.builtIn, "assistant"))),
  );
  const { job } = context;
  // A run in no conversation, by today's rule: a Job reads its person's runs, but an Assistant's only when it is that
  // Assistant's; a person reads their own runs and the workspace's agent Jobs, but no other person's Assistant's.
  const unpointed = job
    ? and(eq(runs.ownerId, context.ownerId), or(eq(runs.agentId, job.agentId), not(assistantChat)))
    : or(eq(runs.ownerId, context.ownerId), and(eq(runs.source, "agent"), not(assistantChat)));
  // The Job's own conversation, and its person while it isn't shared: each read once per statement.
  const caller = alias(runs, "reader_job");
  const callerConversation = alias(runs, "reader_conversation");
  const own = job ? sql`(${context.db.select({ id: caller.conversationId }).from(caller).where(eq(caller.id, job.runId))})` : null;
  const person = job
    ? sql`(${context.db
        .select({ id: callerConversation.ownerId })
        .from(callerConversation)
        .where(and(sql`${callerConversation.id} = ${own}`, isNull(callerConversation.sharedAt)))})`
    : sql`${context.ownerId}`;
  const conversation = alias(runs, "run_conversation");
  return and(
    inArray(runs.workspaceId, accessibleWorkspaces(context)),
    or(
      and(isNull(runs.conversationId), unpointed),
      // A chat reads its own row; a consulted run, its conversation's, by its key.
      and(eq(runs.conversationId, runs.id), or(sql`${runs.ownerId} = ${person}`, isNotNull(runs.sharedAt))),
      and(
        ne(runs.conversationId, runs.id),
        exists(
          context.db
            .select({ id: conversation.id })
            .from(conversation)
            .where(and(eq(conversation.id, runs.conversationId), or(sql`${conversation.ownerId} = ${person}`, isNotNull(conversation.sharedAt)))),
        ),
      ),
      own ? sql`${runs.conversationId} = ${own}` : undefined,
    ),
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
