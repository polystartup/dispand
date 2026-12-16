import { ORPCError } from "@orpc/server";
import { and, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { organizationMembers, runs, stepRuns, workspaceMembers, workspaces } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { inPlacedScope, type InitialContext } from "../rpc/context.ts";
import { placeOfRun } from "./authorize.ts";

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
 * The person whose private things the Job reads, when it is itself a conversation they haven't shared; no row for any
 * other Job. Both their other conversations with its agent (`readableRun`) and their private memory with it
 * (`memory/read.ts`, `memory/tools.ts`) ask this.
 */
function privatePerson(db: Db | Tx, runId: string) {
  const caller = alias(runs, "reader_job");
  return db
    .select({ id: caller.ownerId })
    .from(caller)
    .where(and(eq(caller.id, runId), eq(caller.conversationId, caller.id), isNull(caller.sharedAt)));
}

/**
 * Where a Job stands to private memory, as its conversation is now. `private`: it is a conversation of `personId`'s,
 * and reads and writes their private memory with its agent. `consulted`: one asked it, so it reads none and writes no
 * memory at all, since whatever it wrote would tell someone else the question. `workspace`: any other Job.
 */
export type Privacy = { kind: "private"; personId: string } | { kind: "consulted" } | { kind: "workspace" };

export async function privacyOf(db: Db | Tx, runId: string): Promise<Privacy> {
  const [own] = await privatePerson(db, runId);
  if (own?.id) return { kind: "private", personId: own.id };
  const conversation = alias(runs, "run_conversation");
  const [open] = await db
    .select({ id: runs.id })
    .from(runs)
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(and(eq(runs.id, runId), or(isNull(runs.conversationId), isNotNull(conversation.sharedAt))));
  return { kind: open ? "workspace" : "consulted" };
}

/**
 * `privacyOf` for what the Job writes, with `late` when its conversation is shared but the Job's session, or the one
 * that asked it, began before that (`step_runs.share_version`): what it holds may still be private, so it keeps it as a
 * private conversation does, until its person's next message starts a new session. Asked at each write: sharing never
 * waits for a turn to end. `shareVersion`: what the session that writes began under, when its call was admitted
 * (`JobIdentity`): one still under way may find the next session there.
 */
export async function writePrivacyOf(db: Db | Tx, { runId, shareVersion }: { runId: string; shareVersion?: number }): Promise<Privacy & { late?: true }> {
  const privacy = await privacyOf(db, runId);
  if (privacy.kind !== "workspace") return privacy;
  const conversation = alias(runs, "run_conversation");
  const [late] = await db
    .select({ id: conversation.id, personId: conversation.ownerId })
    .from(runs)
    .innerJoin(conversation, eq(conversation.id, runs.conversationId))
    .innerJoin(
      stepRuns,
      and(
        eq(stepRuns.runId, runs.id),
        or(ne(stepRuns.shareVersion, conversation.shareVersion), shareVersion === undefined ? undefined : ne(conversation.shareVersion, shareVersion)),
      ),
    )
    .where(eq(runs.id, runId))
    .limit(1);
  if (!late) return privacy;
  return late.id === runId && late.personId ? { kind: "private", personId: late.personId, late: true } : { kind: "consulted", late: true };
}

/**
 * The one condition on reading a run, for a person or a Job: the reader may open its workspace, and the run is in no
 * conversation, or its conversation is shared, or it is the reader's. A run in none (a schedule's, a poll's, an event's,
 * a button's, a workflow's not opened by its chat, and what those consulted) is the workspace's: every member and every
 * Job read it, whoever started it. The one exception is the Jobs of another person's Stem, theirs alone.
 * Reading is no right to act: whatever answers, stops, continues or acknowledges a run says itself who may.
 * A run points to its conversation (`runs.conversation_id`); the conversation's own row alone says whose it is, read
 * at use, so sharing and stopping carry every run it consulted. A person's conversations are those they started. A Job
 * that is itself a conversation, not shared, has those its person started with its own agent: anyone who may edit an
 * agent could have it write down what it reads, so no agent reads what its person told another one. A consulted Job has
 * none and reads itself alone, since it answers another agent; a Job in no conversation has none either. One in a
 * shared conversation reads only what the workspace reads, so not even its own Stem's Jobs: everyone reads its answers.
 */
export function readableRun(context: RunReader) {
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
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
    // A chat reads its own row; a consulted run, its conversation's, by its key. In no conversation, a person reads
    // their own runs and the workspace's agent Jobs.
||||||| 018aaf210
    // A chat reads its own row; a consulted run, its conversation's, by its key. In no conversation, a person reads
    // their own runs and the workspace's agent Jobs, but no other person's Assistant's.
=======
    // A chat reads its own row; a consulted run, its conversation's, by its key.
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
    return and(
      within,
      or(
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
        and(isNull(runs.conversationId), or(eq(runs.ownerId, context.ownerId), eq(runs.source, "agent"))),
||||||| 018aaf210
        and(isNull(runs.conversationId), or(eq(runs.ownerId, context.ownerId), and(eq(runs.source, "agent"), not(assistantChat)))),
=======
        and(isNull(runs.conversationId), or(eq(runs.ownerId, context.ownerId), not(assistantChat))),
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
        and(eq(runs.conversationId, runs.id), or(eq(runs.ownerId, context.ownerId), isNotNull(runs.sharedAt))),
        and(ne(runs.conversationId, runs.id), ofConversation(or(eq(conversation.ownerId, context.ownerId), isNotNull(conversation.sharedAt)))),
      ),
    );
  // Each read once per statement.
  const person = sql`(${privatePerson(context.db, job.runId)})`;
  const caller = alias(runs, "shared_job");
  const asked = alias(runs, "shared_conversation");
  const inShared = exists(
    context.db
      .select({ id: caller.id })
      .from(caller)
      .innerJoin(asked, eq(asked.id, caller.conversationId))
      .where(and(eq(caller.id, job.runId), isNotNull(asked.sharedAt))),
  );
  return and(
    within,
    or(
      ofConversation(isNotNull(conversation.sharedAt)),
      // The workspace's, but a Stem's: that Stem's own, unless its conversation is shared.
      and(isNull(runs.conversationId), or(and(eq(runs.agentId, job.agentId), eq(runs.ownerId, context.ownerId), not(inShared)), not(assistantChat))),
      and(
        // Its person's runs.
        eq(runs.ownerId, context.ownerId),
        or(
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
          and(isNull(runs.conversationId), or(not(inShared), eq(runs.source, "agent"))),
||||||| 018aaf210
          and(isNull(runs.conversationId), or(not(inShared), and(eq(runs.source, "agent"), not(assistantChat)))),
=======
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
          // A consulted Job reads itself.
          eq(runs.id, job.runId),
          ofConversation(and(sql`${conversation.ownerId} = ${person}`, eq(conversation.agentId, job.agentId))),
        ),
      ),
    ),
  );
}

export const runNotFound = () => new ORPCError("NOT_FOUND", message("workflows.runNotFound"));

/**
 * What `read` gives of the run, once it is still the reader's to read after it. `read` checks first and is several
 * statements: between two, its person may stop sharing and go on, and the later one finds what they then said. All of it
 * is older than this check, so either the sharing had not ended when it was read, or the reader gets none of it.
 */
export async function stillReadable<T>(reader: RunReader, runId: string, read: () => Promise<T>, notFound = runNotFound): Promise<T> {
  const value = await read();
  if (!(await readableIds(reader, [runId])).has(runId)) throw notFound();
  return value;
}

/**
 * The entrance to a run named by its id: `read` in its workspace's scope, with its row and its place, once the caller
 * is admitted there and `readableRun` lets them read it, before and after (`stillReadable`). Every refusal answers `notFound`, as for an id of no run.
 */
export async function inReadableRun<T>(
  context: InitialContext & { ownerId: string },
  runId: string | undefined,
  read: (run: typeof runs.$inferSelect, place: { organizationId: string; workspaceId: string }) => Promise<T>,
  notFound = runNotFound,
): Promise<T> {
  const place = runId === undefined ? undefined : await placeOfRun(context.db, runId);
  return inPlacedScope(context, place, notFound, () =>
    stillReadable(
      context,
      runId!,
      async () => {
        const [run] = await context.db
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId!), readableRun(context)));
        if (!run) throw notFound();
        return read(run, place!);
      },
      notFound,
    ),
  );
}

/**
 * Those of `ids` the reader can open. A run's id alone tells that a private conversation exists and when it started,
 * so whatever names a run to a reader (what caused a Job, who wrote a memory, who answered) names only these.
 */
export async function readableIds(context: RunReader, ids: (string | null | undefined)[]): Promise<Set<string>> {
  const asked = [...new Set(ids.filter((id) => id != null))];
  if (!asked.length) return new Set();
  const rows = await context.db
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.id, asked), readableRun(context)));
  return new Set(rows.map((r) => r.id));
}
