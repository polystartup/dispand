import { limitsOpenToAll } from "../access/limits.ts";
import { everyone } from "../access/kinds.ts";
import { and, asc, eq, exists, or, inArray, isNull, not, notInArray, type SQL, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { hiddenTables, inScope, marksOf, reachOf, tableCaller } from "../data/table-access.ts";
import type { TableScope } from "../platform/bundles.ts";
import { inSnapshot, type Tx } from "../db/client.ts";
import {
  agents,
  type AnsweredBy,
  eventFires,
  events,
  questions,
  RUN_STATUSES,
  runs,
  TAKE_STATES,
  takeRows,
  triggers,
  user,
  WAIT_KINDS,
  WAIT_STATES,
  waits,
} from "../db/schema.ts";
import { memberOf } from "../agents/escalations.ts";
import { notTrial } from "../engine/kept-input.ts";
import { visibleJobs } from "../jobs/procedures.ts";
import { message } from "../messages/index.ts";
import type { PageRead } from "./reads.ts";
import { DETAILS, STATUSES, statusOf } from "./trigger-events-read.ts";

// One row's timeline, for a page that follows a task from start to end: the row's changes, what its triggers did with them,
// its takes, the Jobs they started and the Questions and Approvals those Jobs asked, with who answered and when. Never what
// changed (a value), what a Job was told, said or failed with, nor a question's words or answer; never a private trigger's
// or agent's; a Job only when the page rule lets it through (`visibleJobs`, no conversation's, none marked for managers).

/** What each part of a timeline gives at most: a task's story is short. */
const SHOWN = 100;
/** When a take is of: put back on the list, when it started waiting; else when it was taken. */
const takenAt =
  sql<Date>`case when ${takeRows.state} = 'waiting' or ${takeRows.takenAt} is null then ${takeRows.waitingSince} else ${takeRows.takenAt} end`.mapWith(
    takeRows.waitingSince,
  );

const Trigger = { triggerId: z.string(), triggerName: z.string(), agentName: z.string() };

const Step = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("change"),
    at: z.date(),
    changeId: z.string().describe("The change's id, which its fires name"),
    operation: z.enum(["created", "updated", "deleted"]),
    personName: z.string().nullable().describe("The person who made it, by name"),
    jobId: z.string().nullable().describe("The Job that made it, when the person who has the page open may see it"),
  }),
  z.object({
    kind: z.literal("fire"),
    at: z.date(),
    changeId: z.string().describe("The change it was about"),
    ...Trigger,
    status: z.enum(STATUSES).describe("What the trigger did with the change"),
    detail: z.enum(DETAILS).nullable(),
    jobId: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("take"),
    at: z.date().describe("When its agent took it, or since when it waits again"),
    ...Trigger,
    state: z.enum(TAKE_STATES).describe("Where the trigger's last pick left it: a row changed since by someone else waits again, which its work list tells"),
    jobId: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("job"),
    at: z.date(),
    jobId: z.string(),
    agentName: z.string().nullable().describe("Null for a private agent's or a deleted one's"),
    status: z.enum(RUN_STATUSES),
    finishedAt: z.date().nullable(),
  }),
  z.object({
    kind: z.literal("wait"),
    at: z.date().describe("When its Job began to wait"),
    jobId: z.string(),
    waitsFor: z.enum(WAIT_KINDS).describe("A time, other Jobs ending, a change or item on a source, or a row meeting filters"),
    state: z.enum(WAIT_STATES),
    dueAt: z.date().describe("Its moment, or when it times out"),
    settledAt: z.date().nullable(),
  }),
  z.object({
    kind: z.enum(["question", "approval"]),
    at: z.date().describe("When its Job asked"),
    jobId: z.string(),
    status: z.enum(["pending", "answered", "expired"]),
    answeredAt: z.date().nullable(),
    answeredBy: z.string().nullable().describe("Who answered, a person's or an agent's name; null for a private agent or none"),
  }),
]);

type Step = z.infer<typeof Step>;

/**
 * A row's timeline, oldest first, of a table the page's power names (`seeTimeline`) and its opener may open, the row deleted
 * since included: ids, names, kinds, statuses and times. The first 100 of each part (changes, fires, takes, questions).
 */
export const timelineRead: PageRead = {
  name: "row_timeline",
  input: z.object({ tableId: z.string().max(64), rowId: z.string().max(64) }),
  output: z.array(Step),
  read: (context, { tableId, rowId }: { tableId: string; rowId: string }) =>
    // One snapshot: what may be read is checked with what is read.
    inSnapshot(context.db, async (tx) => {
      // One it doesn't name, or one its opener may not open, is not found, as opening the table isn't; "all" never reaches one only managers open.
      const { within, known } = await reachOf(tx, tableCaller(context), context.given as string[] | "all", [tableId]);
      if (!within || !known) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
      const readable = and(
        visibleJobs({ ...context, db: tx, job: undefined }),
        isNull(runs.conversationId),
        not(runs.managersOnly),
        limitsOpenToAll(tx, runs, sql`${context.access.workspaceId}`),
      );
      const shownTrigger = and(eq(agents.workspaceId, context.access.workspaceId), everyone("trigger"), everyone("agent"));
      const ofRow = and(eq(events.tableId, tableId), eq(events.rowId, rowId));
      const told = and(shownTrigger, await openLists(tx, context, context.given as TableScope, shownTrigger));
      const changes = await tx
        .select({ eventId: events.id, at: events.createdAt, operation: events.operation, actor: events.actor, personName: user.name })
        .from(events)
        // A person by name only while they may open the workspace: after that, a former member, unnamed.
        .leftJoin(user, and(eq(user.id, sql`${events.actor}->>'userId'`), memberOf(context.access.workspaceId)))
        .where(and(ofRow, eq(events.workspaceId, context.access.workspaceId)))
        // In the row's own order: a change's time is when its transaction began, so two at once may be the wrong way round by it.
        // A deletion has no version, its row gone by then: it is the last.
        .orderBy(asc(sql`${events.operation} = 'deleted'`), asc(sql`coalesce(${events.rowVersion}, 0)`), asc(events.createdAt), asc(events.id))
        .limit(SHOWN);
      const fires = await tx
        .select({
          eventId: events.id,
          at: eventFires.createdAt,
          triggerId: triggers.id,
          triggerName: triggers.name,
          agentName: agents.name,
          status: eventFires.status,
          runId: eventFires.runId,
        })
        .from(eventFires)
        .innerJoin(events, eq(events.id, eventFires.eventId))
        .innerJoin(triggers, eq(triggers.id, eventFires.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(ofRow, told))
        .orderBy(asc(eventFires.createdAt), asc(eventFires.id))
        .limit(SHOWN);
      const takes = await tx
        .select({
          at: takenAt,
          eventId: takeRows.eventId,
          triggerId: triggers.id,
          triggerName: triggers.name,
          agentName: agents.name,
          state: takeRows.state,
          runId: takeRows.runId,
        })
        .from(takeRows)
        .innerJoin(triggers, eq(triggers.id, takeRows.triggerId))
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        // A take's state tells of its Job: only of one the page may name, as on its work list; waiting, it tells of none. One with
        // no Job left (deleted since, or dropped before one ran: the two look alike) is left out, before the first lines are cut.
        .where(
          and(
            eq(takeRows.tableId, tableId),
            eq(takeRows.rowId, rowId),
            told,
            or(
              eq(takeRows.state, "waiting"),
              exists(
                tx
                  .select({ id: runs.id })
                  .from(runs)
                  .where(and(eq(runs.id, takeRows.runId), readable)),
              ),
            ),
          ),
        )
        .orderBy(asc(takenAt), asc(takeRows.id))
        .limit(SHOWN);
      const writers = changes.flatMap((c) => (c.actor.type === "user" ? [] : [c.actor.runId]));
      // Every Job a change of the row started, by its cause (`runs_cause_event_idx`): a row taken again keeps its earlier Jobs,
      // whose ids its fire and take no longer hold. Only the cause's event id is read, never what the Job was told.
      const caused = await causedBy(tx, context.access.workspaceId, ofRow, and(told, readable));
      const started = [...new Set([...caused.map((c) => c.id), ...[...fires, ...takes].flatMap((s) => (s.runId ? [s.runId] : []))])];
      const asked = [...new Set([...writers, ...started])];
      const jobs = asked.length
        ? await tx
            .select({
              id: runs.id,
              at: runs.createdAt,
              status: runs.status,
              finishedAt: runs.finishedAt,
              agentName: agents.name,
              agentAccess: agents.access,
            })
            .from(runs)
            .leftJoin(agents, eq(agents.id, runs.agentId))
            .where(and(inArray(runs.id, asked), readable))
            .orderBy(asc(runs.createdAt), asc(runs.id))
        : [];
      const open = new Set(jobs.map((j) => j.id));
      const shownJob = (id: string | null) => (id && open.has(id) ? id : null);
      // The Jobs the row started, the first the page may name, oldest first.
      const ran = jobs.filter((j) => started.includes(j.id)).slice(0, SHOWN);
      // Of every one it started that the page may name, cut at their own first lines.
      // Their waits: what each waited for and how it ended, never what it watched (its filters are the run's content) nor what met it.
      const waited = await waitsOf(
        tx,
        jobs.flatMap((j) => (started.includes(j.id) ? [j.id] : [])),
      );
      const decisions = await decisionsOf(
        tx,
        context.access.workspaceId,
        jobs.flatMap((j) => (started.includes(j.id) ? [j.id] : [])),
      );
      const steps: Step[] = [
        ...changes.map((c): Step => ({
          kind: "change",
          at: c.at,
          changeId: c.eventId,
          operation: c.operation as "created" | "updated" | "deleted",
          personName: c.actor.type === "user" ? c.personName : null,
          jobId: c.actor.type === "user" ? null : shownJob(c.actor.runId),
        })),
        ...fires.map((f): Step => ({
          kind: "fire",
          at: f.at,
          changeId: f.eventId,
          triggerId: f.triggerId,
          triggerName: f.triggerName,
          agentName: f.agentName,
          status: statusOf[f.status]!,
          detail: (DETAILS as readonly string[]).includes(f.status) ? (f.status as (typeof DETAILS)[number]) : null,
          jobId: shownJob(f.runId),
        })),
        ...takes.map((t): Step => ({
          kind: "take",
          at: t.at,
          triggerId: t.triggerId,
          triggerName: t.triggerName,
          agentName: t.agentName,
          state: t.state,
          // Put back on the list, it keeps its last Job's id, which no longer took it: that Job is its own step.
          jobId: t.state === "waiting" ? null : shownJob(t.runId),
        })),
        ...ran.map((j): Step => ({
          kind: "job",
          at: j.at,
          jobId: j.id,
          agentName: j.agentAccess === "workspace" ? j.agentName : null,
          status: j.status,
          finishedAt: j.finishedAt,
        })),
        ...waited.map((w): Step => ({ kind: "wait", ...w })),
        ...decisions.map((d): Step => ({
          kind: d.kind as "question" | "approval",
          at: d.at,
          jobId: d.runId!,
          status: d.status,
          answeredAt: d.answeredAt,
          answeredBy: answererOf(d),
        })),
      ];
      // A take back on the list keeps its last Job's id, which didn't start from it.
      return inOrder(steps, changes, [...fires, ...takes.map((t) => (t.state === "waiting" ? { ...t, runId: null } : t))], caused);
    }),
};

/**
 * A Take next list on a table the opener may not open tells nothing of what it did, as its settings don't: left out before each
 * part is cut at its first lines, so no gap tells of it either.
 */
async function openLists(tx: Tx, context: Parameters<typeof tableCaller>[0], scope: TableScope, shownTrigger: SQL | undefined): Promise<SQL | undefined> {
  const lists = (
    await tx
      .select({ id: triggers.id, config: triggers.config })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(and(shownTrigger, eq(triggers.takes, true)))
  ).flatMap((t) => (t.config.kind === "primitive" && t.config.take ? [{ id: t.id, tableId: t.config.tableId }] : []));
  const closed = await hiddenTables(
    tx,
    tableCaller(context),
    lists.map((l) => l.tableId),
  );
  // Nor one on a table the page wasn't given: under "all", one only managers open, even when a manager has it open.
  const marks = await marksOf(
    tx,
    context.access.workspaceId,
    lists.map((l) => l.tableId),
  );
  const given = new Set(marks.flatMap((m) => (inScope(scope, m) && !m.gone ? [m.id] : [])));
  const closedIds = lists.flatMap((l) => (closed.has(l.tableId) || !given.has(l.tableId) ? [l.id] : []));
  return closedIds.length ? notInArray(triggers.id, closedIds) : undefined;
}

/** The Questions and Approvals of these Jobs, but one asked apart, which is its person's own (`tools/ask-later.ts`): oldest first. */
const decisionsOf = (tx: Tx, workspaceId: string, ids: string[]) =>
  ids.length
    ? tx
        .select({
          at: questions.createdAt,
          kind: questions.kind,
          runId: questions.runId,
          status: questions.status,
          answeredAt: questions.answeredAt,
          answeredBy: questions.answeredBy,
          personName: user.name,
          agentName: agents.name,
          agentAccess: agents.access,
        })
        .from(questions)
        .leftJoin(user, and(eq(user.id, sql`${questions.answeredBy}->>'userId'`), memberOf(workspaceId)))
        .leftJoin(agents, eq(agents.id, sql`${questions.answeredBy}->>'agentId'`))
        .where(and(inArray(questions.runId, ids), inArray(questions.kind, ["question", "approval"]), not(questions.apart)))
        .orderBy(asc(questions.createdAt), asc(questions.id))
        .limit(SHOWN)
    : [];

type Caused = { at: Date; eventId: string | null; runId: string | null };

function inOrder(steps: Step[], changes: { at: Date; eventId: string }[], caused: Caused[], started: { id: string; eventId: string }[]): Step[] {
  // Oldest first; at one time, in the order a task goes: a change, what a trigger made of it, its take, its Job, its questions.
  // A change sorts at the latest time of those before it, so the row's order holds, and what triggers made of it no earlier.
  const order = ["change", "fire", "take", "job", "wait", "question", "approval"];
  const changeAt = new Map<string, number>();
  let latest = 0;
  for (const c of changes) {
    latest = Math.max(latest, c.at.getTime());
    changeAt.set(c.eventId, latest);
  }
  // The steps begin with the changes, the fires and the takes (`caused`), in the order of their lists.
  const after = (s: Caused) => Math.max(s.at.getTime(), (s.eventId && changeAt.get(s.eventId)) || 0);
  const sortAt = [...changes.map((c) => changeAt.get(c.eventId)!), ...caused.map(after)];
  // A Job no earlier than what started it: its time, too, is its transaction's start.
  const startedAt = new Map<string, number>();
  // An earlier Job of a row taken again, which no fire or take names any more: no earlier than the change that started it.
  for (const j of started) startedAt.set(j.id, changeAt.get(j.eventId) ?? 0);
  for (const s of caused) if (s.runId) startedAt.set(s.runId, Math.max(startedAt.get(s.runId) ?? 0, after(s)));
  const when = new Map(steps.map((t, i) => [t, sortAt[i] ?? (t.kind === "job" ? Math.max(t.at.getTime(), startedAt.get(t.jobId) ?? 0) : t.at.getTime())]));
  return steps.sort((x, y) => when.get(x)! - when.get(y)! || order.indexOf(x.kind) - order.indexOf(y.kind));
}

/** Who answered, by name: a person while they may open the workspace, an agent only a workspace one; nobody, or anyone else, unnamed. */
function answererOf(d: { answeredBy: AnsweredBy | null; personName: string | null; agentName: string | null; agentAccess: string | null }): string | null {
  if (d.answeredBy?.type === "user") return d.personName;
  if (d.answeredBy?.type === "agent" && d.agentAccess === "workspace") return d.agentName;
  return null;
}

/**
 * The Jobs a change of the row started, from its changes to each Job by its cause's event id (`runs_cause_event_idx`), never by
 * reading the workspace's Jobs: the first 100, oldest first.
 */
export const causedBy = (tx: Tx, workspaceId: string, ofRow: SQL | undefined, told: SQL | undefined) =>
  tx
    .select({ id: runs.id, eventId: events.id })
    .from(events)
    .innerJoin(runs, eq(sql`(${runs.cause}->>'eventId')`, events.id))
    .innerJoin(triggers, eq(triggers.id, runs.triggerId))
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(ofRow, eq(events.workspaceId, workspaceId), notTrial, told))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(SHOWN);

/** The waits of these Jobs, oldest first: their kind, state and times only. */
const waitsOf = (tx: Tx, ids: string[]) =>
  ids.length
    ? tx
        .select({ at: waits.createdAt, jobId: waits.runId, waitsFor: waits.kind, state: waits.state, dueAt: waits.dueAt, settledAt: waits.settledAt })
        .from(waits)
        .where(inArray(waits.runId, ids))
        .orderBy(asc(waits.createdAt), asc(waits.id))
        .limit(SHOWN)
    : [];
