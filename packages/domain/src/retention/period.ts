import { and, asc, inArray, lt, notExists, sql, type Column, type SQL } from "drizzle-orm";
import { organizations, runs, stepRuns, workspaces } from "../db/schema.ts";
import { notHeld } from "../workspace/gate.ts";

/**
 * Days a run's record is kept at least, whatever the Audit's period: as long as the Audit's rows
 * when that is longer, never shorter (`docs/architecture/retention.md`), so lowering the Audit's
 * period prunes only the Audit.
 */
export const MIN_RECORD_DAYS = 730;

/**
 * Whether `at` is older than `days` (an organization's retention, as an expression over its row)
 * of the organization of `workspaceId` (a column or an expression naming the row's workspace).
 * The shortest of any organization comes first, on `indexed` (`at` itself, or a column `at` is
 * never earlier than): one value for the whole statement, so its index bounds the rows the exact
 * check reads. A held workspace's rows are never past it: a sweep of several leaves them as they are.
 */
function pastPeriod(days: SQL, at: Column | SQL, workspaceId: Column | SQL, now: Date, indexed: Column | SQL = at): SQL {
  const before = (value: Column | SQL, period: SQL) => lt(sql`${value}`, sql`${now.toISOString()}::timestamptz - make_interval(days => ${period})`);
  return and(notHeld(workspaceId), before(indexed, sql`(select min(${days}) from ${organizations})`), before(at, daysOf(days, workspaceId)))!;
}

/** `days` of the organization of `workspaceId`. */
const daysOf = (days: SQL, workspaceId: Column | SQL) =>
  sql`(select ${days} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId})`;

const contentDays = sql`${organizations.contentRetentionDays}`;

/** Past the organization's content period (`content_retention_days`). */
export const pastContentPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date, indexed?: Column) =>
  pastPeriod(contentDays, at, workspaceId, now, indexed);

/** Past the period a deleted person's private things are kept (`person_retention_days`). */
export const pastPersonPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`${organizations.personRetentionDays}`, at, workspaceId, now);

/** Past the organization's Audit period (`audit_retention_days`), set by its owner. */
export const pastAuditPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`${organizations.auditRetentionDays}`, at, workspaceId, now);

/** Past the organization's record period: its Audit period (`audit_retention_days`), or `MIN_RECORD_DAYS` when that is longer. */
export const pastRecordPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date, indexed?: Column) =>
  pastPeriod(sql`greatest(${organizations.auditRetentionDays}, ${sql.raw(String(MIN_RECORD_DAYS))})`, at, workspaceId, now, indexed);

/** When a run was last active: its end, or the end of a step of it that went on after (a failed run's other branch). */
const lastActive = sql`greatest(${runs.finishedAt}, (select max(${stepRuns.finishedAt}) from ${stepRuns} where ${stepRuns.runId} = ${runs.id}))`;

/** When an ended run's content is due to go (`runContentDue`): its organization's content period after it was last active. */
export const runContentUntil = sql<Date>`${lastActive} + make_interval(days => ${daysOf(contentDays, runs.workspaceId)})`.mapWith(runs.finishedAt);

/** A run over: ended, no step of it still running or waiting (a failed run's branch whose turn goes on, `Engine.closeEnded`). */
export const runOver = and(
  inArray(runs.status, ["succeeded", "failed"]),
  notExists(sql`(select 1 from ${stepRuns} where ${stepRuns.runId} = ${runs.id} and ${inArray(stepRuns.status, ["running", "waiting"])})`),
)!;

/**
 * A run over and last active before the period `past` gives (`pastContentPeriod`, `pastRecordPeriod`):
 * over (`runOver`), and neither the run nor any step of it ended within the period. The
 * shortest period bounds the run's own end, which its index reads; the exact one, its last activity.
 */
export const runPast = (past: typeof pastContentPeriod, now: Date) => and(runOver, past(lastActive, runs.workspaceId, now, runs.finishedAt));

/**
 * A sweep goes through the runs `runPast` finds by their end, then id: the order of
 * `runs_finished_idx`, whose bound then reads only the runs past the shortest period (an id order
 * walks every run instead). It goes on after the last run it read (`RunCursor`, the end in UTC to
 * the microsecond as `audit/list.ts` writes it, whatever the session's `DateStyle`), so a run it
 * reads and keeps isn't read again.
 */
export type RunCursor = { finishedAt: string; id: string };
export const runCursor = { id: runs.id, finishedAt: sql<string>`to_char(${runs.finishedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` };
export const runOrder = [asc(runs.finishedAt), asc(runs.id)];
export const afterRun = (cursor: RunCursor | null) =>
  cursor ? sql`(${runs.finishedAt}, ${runs.id}) > (${cursor.finishedAt}::timestamptz, ${cursor.id})` : undefined;
