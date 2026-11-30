import { and, inArray, lt, notExists, sql, type Column, type SQL } from "drizzle-orm";
import { organizations, runs, stepRuns, workspaces } from "../db/schema.ts";

/**
 * Days a run's record is kept at least, whatever the Audit's period: as long as the Audit's rows
 * when that is longer, never shorter (`docs/architecture/retention.md`), so lowering the Audit's
 * period prunes only the Audit.
 */
export const MIN_RECORD_DAYS = 730;

/**
 * Whether `at` is older than `days` (an organization's retention, as an expression over its row)
 * of the organization of `workspaceId` (a column or an expression naming the row's workspace).
 * The shortest of any organization comes first: one value for the whole statement, so the index
 * on `at` bounds the rows the exact check reads.
 */
function pastPeriod(days: SQL, at: Column | SQL, workspaceId: Column | SQL, now: Date): SQL {
  const before = (period: SQL) => lt(sql`${at}`, sql`${now.toISOString()}::timestamptz - make_interval(days => ${period})`);
  return and(
    before(sql`(select min(${days}) from ${organizations})`),
    before(
      sql`(select ${days} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId})`,
    ),
  )!;
}

/** Past the organization's content period (`content_retention_days`). */
export const pastContentPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`${organizations.contentRetentionDays}`, at, workspaceId, now);

/** Past the organization's record period: its Audit period (`audit_retention_days`), or `MIN_RECORD_DAYS` when that is longer. */
export const pastRecordPeriod = (at: Column | SQL, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`greatest(${organizations.auditRetentionDays}, ${sql.raw(String(MIN_RECORD_DAYS))})`, at, workspaceId, now);

/** When a run was last active: its end, or the end of a step of it that went on after (a failed run's other branch). */
const lastActive = sql`greatest(${runs.finishedAt}, (select max(${stepRuns.finishedAt}) from ${stepRuns} where ${stepRuns.runId} = ${runs.id}))`;

/**
 * A run over and last active before the period `past` gives (`pastContentPeriod`, `pastRecordPeriod`):
 * ended, no step of it still running or waiting (a failed run's branch whose turn goes on,
 * `Engine.closeEnded`), and neither the run nor any step of it ended within the period. Its own
 * end comes first, alone: the index on `finished_at` bounds the rows the rest reads.
 */
export const runPast = (past: typeof pastContentPeriod, now: Date) =>
  and(
    inArray(runs.status, ["succeeded", "failed"]),
    past(runs.finishedAt, runs.workspaceId, now),
    past(lastActive, runs.workspaceId, now),
    notExists(sql`(select 1 from ${stepRuns} where ${stepRuns.runId} = ${runs.id} and ${inArray(stepRuns.status, ["running", "waiting"])})`),
  );
