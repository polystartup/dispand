import { and, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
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
 * conversation and the older rule lets them read it, or its conversation is shared, or it is the reader's.
 * A run points to its conversation (`runs.conversation_id`); the conversation's own row alone says whose it is, read
 * at use, so sharing and stopping carry every run it consulted. A person's conversations are those they started. A Job's
 * are those its own conversation's person (while that one isn't shared) started with the Job's own agent: anyone who may
 * edit an agent could have it write down what it reads, so no agent reads what its person told another one, its asker
 * included. A Job in no conversation has none. What isn't shared, a Job reads only within the rule for runs in none.
 */
export function readableRun(context: RunReader) {
  const assistantChat = exists(
    context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, runs.agentId), eq(agents.builtIn, "assistant"))),
  );
  const { job } = context;
  const conversation = alias(runs, "run_conversation");
  const ofConversation = (condition: SQL | undefined) =>
    exists(
      context.db
        .select({ id: conversation.id })
        .from(conversation)
        .where(and(eq(conversation.id, runs.conversationId), condition)),
    );
  const within = inArray(runs.workspaceId, accessibleWorkspaces(context));
  if (!job)
    // A chat reads its own row; a consulted run, its conversation's, by its key. In no conversation, a person reads
    // their own runs and the workspace's agent Jobs, but no other person's Assistant's.
    return and(
      within,
      or(
        and(isNull(runs.conversationId), or(eq(runs.ownerId, context.ownerId), and(eq(runs.source, "agent"), not(assistantChat)))),
        and(eq(runs.conversationId, runs.id), or(eq(runs.ownerId, context.ownerId), isNotNull(runs.sharedAt))),
        and(ne(runs.conversationId, runs.id), ofConversation(or(eq(conversation.ownerId, context.ownerId), isNotNull(conversation.sharedAt)))),
      ),
    );
  // The person of the Job's own conversation, while it isn't shared: read once per statement.
  const caller = alias(runs, "reader_job");
  const callerConversation = alias(runs, "reader_conversation");
  const person = sql`(${context.db
    .select({ id: callerConversation.ownerId })
    .from(caller)
    .innerJoin(callerConversation, eq(callerConversation.id, caller.conversationId))
    .where(and(eq(caller.id, job.runId), isNull(callerConversation.sharedAt)))})`;
  return and(
    within,
    or(
      ofConversation(isNotNull(conversation.sharedAt)),
      and(
        // Its person's runs, but an Assistant's only when it is that Assistant's.
        eq(runs.ownerId, context.ownerId),
        or(eq(runs.agentId, job.agentId), not(assistantChat)),
        or(
          isNull(runs.conversationId),
          // A consulted Job reads itself.
          eq(runs.id, job.runId),
          ofConversation(and(sql`${conversation.ownerId} = ${person}`, eq(conversation.agentId, job.agentId))),
        ),
      ),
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
