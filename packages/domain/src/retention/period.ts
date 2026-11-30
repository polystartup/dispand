import { and, lt, sql, type Column, type SQL } from "drizzle-orm";
import { organizations, workspaces } from "../db/schema.ts";

/**
 * Whether `at` is older than `period` (one of the organization's retention days) of the
 * organization of `workspaceId` (a column or an expression naming the row's workspace). The
 * shortest period of any organization comes first: one value for the whole statement, so the
 * index on `at` bounds the rows the exact check reads.
 */
function pastPeriod(period: Column, at: Column, workspaceId: Column | SQL, now: Date): SQL {
  const before = (days: SQL) => lt(at, sql`${now.toISOString()}::timestamptz - make_interval(days => ${days})`);
  return and(
    before(sql`(select min(${period}) from ${organizations})`),
    before(
      sql`(select ${period} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId})`,
    ),
  )!;
}

/** Past the organization's content period (`content_retention_days`). */
export const pastContentPeriod = (at: Column, workspaceId: Column | SQL, now: Date) => pastPeriod(organizations.contentRetentionDays, at, workspaceId, now);

/** Past the organization's Audit period (`audit_retention_days`), which run records keep to as well. */
export const pastAuditPeriod = (at: Column, workspaceId: Column | SQL, now: Date) => pastPeriod(organizations.auditRetentionDays, at, workspaceId, now);
