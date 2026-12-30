import { ORPCError } from "@orpc/server";
import { and, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { organizationMembers, runs, stepRuns, workspaceMembers, workspaces } from "../db/schema.ts";
import { limitsOpen } from "../access/limits.ts";
import { privatePerson } from "./private-person.ts";
import { message } from "../messages/index.ts";
import { inPlacedScope, type InitialContext } from "../rpc/context.ts";
import { isManager, placeOfRun } from "./authorize.ts";

export type RunReader = Pick<InitialContext, "db" | "job"> & { ownerId: string };

/** The workspaces where this person has a role now, as `authorize` gives it: none they only read. */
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
    .where(or(eq(organizationMembers.role, "owner"), ne(workspaceMembers.role, "reader")));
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
 * Job read it, whoever started it.
 * Reading is no right to act: whatever answers, stops, continues or acknowledges a run says itself who may.
 * A run points to its conversation (`runs.conversation_id`); the conversation's own row alone says whose it is, read
 * at use, so sharing and stopping carry every run it consulted. A person's conversations are those they started. A Job
 * that is itself a conversation, not shared, has those its person started with its own agent: anyone who may edit an
 * agent could have it write down what it reads, so no agent reads what its person told another one. A consulted Job has
 * none and reads itself alone, since it answers another agent; a Job in no conversation has none either. One in a
 * shared conversation reads only what the workspace reads: everyone reads its answers.
 * A run that used a table only managers open (`runs.managers_only`) is read by who manages the workspace now, and in a
 * conversation by its person still. No Job reads one but itself: which tables it used isn't kept, so none is known to open them all.
 * Reading a run also takes access to each restricted item it used (`run_limits`, `limitsOpen`), but for its conversation's
 * own person, whose it stays whatever they can open now.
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
  const limits = limitsOpen({ db: context.db, ownerId: context.ownerId, job }, runs, accessibleWorkspaces(context));
  if (!job) {
    const open = or(not(runs.managersOnly), isManager(context.db, context.ownerId, runs.workspaceId));
    // The conversation's own person reads it whatever it used; anyone else, once they may open each item. Once per statement.
    const theirs = or(
      and(eq(runs.conversationId, runs.id), eq(runs.ownerId, context.ownerId)),
      and(ne(runs.conversationId, runs.id), ofConversation(eq(conversation.ownerId, context.ownerId))),
    );
    // A chat reads its own row; a consulted run, its conversation's, by its key.
    return and(
      within,
      or(theirs, limits),
      or(
        and(isNull(runs.conversationId), open),
        and(eq(runs.conversationId, runs.id), or(eq(runs.ownerId, context.ownerId), and(isNotNull(runs.sharedAt), open))),
        and(ne(runs.conversationId, runs.id), ofConversation(or(eq(conversation.ownerId, context.ownerId), and(isNotNull(conversation.sharedAt), open)))),
      ),
    );
  }
  // Read once per statement.
  const person = sql`(${privatePerson(context.db, job.runId)})`;
  return and(
    within,
    or(eq(runs.id, job.runId), and(not(runs.managersOnly), limits)),
    or(
      isNull(runs.conversationId),
      ofConversation(isNotNull(conversation.sharedAt)),
      and(
        eq(runs.ownerId, context.ownerId),
        or(
          // A consulted Job reads itself.
          eq(runs.id, job.runId),
          ofConversation(and(sql`${conversation.ownerId} = ${person}`, eq(conversation.agentId, job.agentId))),
        ),
      ),
    ),
  );
}

/**
 * Whether a run that is a conversation of its own is a chat: any but a private trigger's Job, which nobody writes in and which is
 * listed under its trigger. A workflow is one only when its chat opened it, whose definition its version keeps.
 */
export const ofChat = sql<boolean>`(${runs.source} <> 'agent' or ${runs.def} is null or ${runs.def} #>> '{trigger,field,type}' = 'chat')`;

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
        const [run] = await (context.job ? jobRow : personRow)(context.db, { ...values(context), runId });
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
  const rows = await (asked.length === 1 ? (context.job ? jobId : personId) : context.job ? jobIds : personIds)(context.db, {
    ...values(context),
    ids: asked,
    id: asked[0],
  });
  return new Set(rows.map((r) => r.id));
}

/** A placeholder the prepared statement fills in at each call: `readableRun`'s shape never depends on its reader. */
const slot = (name: string) => sql.placeholder(name) as unknown as string;
const reader = (db: Db | Tx, job: boolean): RunReader => ({
  db,
  ownerId: slot("ownerId"),
  job: job ? { runId: slot("jobId"), agentId: slot("agentId"), ownerId: slot("ownerId"), workspaceId: slot("jobWorkspaceId") } : undefined,
});
const values = ({ ownerId, job }: RunReader) => ({ ownerId, jobId: job?.runId, agentId: job?.agentId });
// Planned anew on every call, they spent more time planning and building their SQL than running. Each reader's kind is another shape.
// The ids are joined to the runs by their key (`unnest`): a generic plan of `= any($1)` may scan another index instead. One id has a
// shape of its own: costed for the ten ids PostgreSQL assumes an array holds, the generic plan would never replace its custom plans.
const readable = (db: Db | Tx, job: boolean, one: boolean) =>
  db
    .select({ id: runs.id })
    .from(runs)
    .where(and(one ? eq(runs.id, slot("id")) : sql`${runs.id} in (select unnest(${sql.placeholder("ids")}::text[]))`, readableRun(reader(db, job))));
const personId = prepared("runs.readable_id", (db) => readable(db, false, true));
const jobId = prepared("runs.readable_id.job", (db) => readable(db, true, true));
const personIds = prepared("runs.readable_ids", (db) => readable(db, false, false));
const jobIds = prepared("runs.readable_ids.job", (db) => readable(db, true, false));
const row = (db: Db | Tx, job: boolean) =>
  db
    .select()
    .from(runs)
    .where(and(eq(runs.id, slot("runId")), readableRun(reader(db, job))));
const personRow = prepared("runs.readable_row", (db) => row(db, false));
const jobRow = prepared("runs.readable_row.job", (db) => row(db, true));
