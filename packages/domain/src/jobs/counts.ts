import { and, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type JobCause, questions, runs, spendingCalls } from "../db/schema.ts";
import { STOPPED } from "../engine/errors.ts";
import { type Reader, spendColumns, spendOf, total } from "../spending/rows.ts";

// Jobs counted, by the week they started or over a whole range: how they ended, what they asked and
// what they cost. Counts only, for a reader who may read each Job counted.

/** How a run ended: a stop fails it with `STOPPED` (`Engine.stopRun`), which no failure of its own has. */
export const RUN_ENDS = ["finished", "failed", "stopped"] as const;
export const ended = {
  finished: eq(runs.status, "succeeded"),
  failed: and(eq(runs.status, "failed"), sql`${runs.error} is distinct from ${STOPPED}`)!,
  stopped: and(eq(runs.status, "failed"), eq(runs.error, STOPPED))!,
};

/** The causes that start a Job with no person there. */
const UNATTENDED: JobCause["kind"][] = ["schedule", "poll", "webhook", "event"];
const cause = sql`${runs.cause}->>'kind'`;
/** A trial of a trigger, which its person started, has its trigger's cause and says so. */
const notTrial = sql`(${runs.trigger}->>'trial') is null`;

/** A Job, not a conversation nor what one agent asked another. */
export const isJob = and(eq(runs.source, "agent"), isNull(runs.conversationId), sql`${cause} is distinct from 'consult'`);

export type CountedJobs = {
  /** The first instant counted, and the one the range ends before: each at a week's edge for whole weeks. */
  from: Date;
  to: Date;
  /** `week`: by the week a Job started, from Monday 00:00 in `timeZone`, a zone's name the caller checked. */
  timeZone: string;
  bucket: "week" | "none";
  agentId?: string;
  triggerId?: string;
  ownerId?: string;
  /** Only the Jobs a schedule, a poll, a webhook or a table change started: not a trial, which a person did. */
  unattended?: boolean;
  /** The runs the reader may read (`readableRun`). */
  readable: Reader["readable"];
};

/** The Jobs `of` names, for the reads of what else is theirs. */
export const countedJobs = (workspaceId: string, of: Omit<CountedJobs, "bucket" | "timeZone">) =>
  and(
    eq(runs.workspaceId, workspaceId),
    isJob,
    of.readable,
    gte(runs.createdAt, of.from),
    lt(runs.createdAt, of.to),
    of.agentId ? eq(runs.agentId, of.agentId) : undefined,
    of.triggerId ? eq(runs.triggerId, of.triggerId) : undefined,
    of.ownerId ? eq(runs.ownerId, of.ownerId) : undefined,
    of.unattended ? and(inArray(cause, UNATTENDED), notTrial) : undefined,
  );

/**
 * One row per bucket with a Job, oldest first (`start` null for `none`), all about the Jobs that started in it, whenever they
 * ended, asked or spent. With neither `agentId` nor `triggerId` given, one per agent and trigger too (null: deleted since, or a
 * Job with no trigger); with either, both are null.
 */
export async function jobCounts(db: Db | Tx, { workspaceId }: { workspaceId: string }, of: CountedJobs) {
  const counted = countedJobs(workspaceId, of);
  const apart = !of.agentId && !of.triggerId;
  const none = sql<null>`null::text`;
  const key = {
    start:
      of.bucket === "week"
        ? sql<Date | null>`date_trunc('week', ${runs.createdAt} at time zone ${of.timeZone}) at time zone ${of.timeZone}`.mapWith(runs.createdAt)
        : sql<Date | null>`null::timestamptz`,
    agentId: apart ? runs.agentId : none,
    triggerId: apart ? runs.triggerId : none,
  };
  // By position: an expression holding a parameter isn't matched twice.
  const by = [sql`1`, sql`2`, sql`3`] as const;
  const n = (where: ReturnType<typeof and>) => sql<number>`(count(*) filter (where ${where}))::int`;
  const jobs = await db
    .select({
      ...key,
      jobs: sql<number>`count(*)::int`,
      finished: n(ended.finished),
      failed: n(ended.failed),
      stopped: n(ended.stopped),
      medianMs: sql<number | null>`percentile_cont(0.5) within group (order by extract(epoch from ${runs.finishedAt} - ${runs.createdAt})::float8 * 1000)
        filter (where ${ended.finished})`.mapWith(Math.round),
    })
    .from(runs)
    .where(counted)
    .groupBy(...by)
    .orderBy(...by);
  // A call a limit answered at a runner's prompt (`Engine.answeredByLimit`) asked nobody.
  const approval = and(eq(questions.kind, "approval"), sql`${questions.answeredBy}->>'type' is distinct from 'nobody'`);
  const asked = await db
    .select({
      ...key,
      approvalsAsked: n(approval),
      approvalsRefused: n(and(approval, sql`${questions.answer}->>'decision' = 'deny'`)),
      // Settled with nobody left to ask (`QuestionFlow.moveOn`). One with no route was refused as it was asked: nobody saw it.
      questionsLapsed: n(and(eq(questions.kind, "question"), isNotNull(questions.route), sql`${questions.answeredBy}->>'type' = 'nobody'`)),
    })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(counted)
    .groupBy(...by);
  // As the lists show each run's spend (`runMarks`).
  const spent = await db
    .select({ ...key, ...spendColumns })
    .from(spendingCalls)
    .innerJoin(runs, eq(runs.id, spendingCalls.runId))
    .where(and(counted, eq(spendingCalls.personal, false)))
    .groupBy(...by);
  const keyOf = (r: { start: Date | null; agentId: string | null; triggerId: string | null }) => JSON.stringify([r.start, r.agentId, r.triggerId]);
  const asks = new Map(asked.map((r) => [keyOf(r), r]));
  const costs = new Map(spent.map((r) => [keyOf(r), total(spendOf(r))]));
  return jobs.map((r) => {
    const { approvalsAsked = 0, approvalsRefused = 0, questionsLapsed = 0 } = asks.get(keyOf(r)) ?? {};
    return { ...r, approvalsAsked, approvalsRefused, questionsLapsed, costMicros: costs.get(keyOf(r)) ?? 0 };
  });
}
