import { and, lt, sql, type Column, type SQL } from "drizzle-orm";
import { organizations, workspaces } from "../db/schema.ts";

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
function pastPeriod(days: SQL, at: Column, workspaceId: Column | SQL, now: Date): SQL {
  const before = (period: SQL) => lt(at, sql`${now.toISOString()}::timestamptz - make_interval(days => ${period})`);
  return and(
    before(sql`(select min(${days}) from ${organizations})`),
    before(
      sql`(select ${days} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId})`,
    ),
  )!;
}

/** Past the organization's content period (`content_retention_days`). */
export const pastContentPeriod = (at: Column, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`${organizations.contentRetentionDays}`, at, workspaceId, now);

/** Past the organization's record period: its Audit period (`audit_retention_days`), or `MIN_RECORD_DAYS` when that is longer. */
export const pastRecordPeriod = (at: Column, workspaceId: Column | SQL, now: Date) =>
  pastPeriod(sql`greatest(${organizations.auditRetentionDays}, ${sql.raw(String(MIN_RECORD_DAYS))})`, at, workspaceId, now);
