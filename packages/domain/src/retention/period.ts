import { and, lt, sql, type Column, type SQL } from "drizzle-orm";
import { organizations, workspaces } from "../db/schema.ts";

/**
 * Whether `at` is older than the content period of the organization of `workspaceId` (a column or
 * an expression naming the row's workspace). The shortest period of any organization comes first:
 * one value for the whole statement, so the index on `at` bounds the rows the exact check reads.
 */
export function pastContentPeriod(at: Column, workspaceId: Column | SQL, now: Date): SQL {
  const before = (days: SQL) => lt(at, sql`${now.toISOString()}::timestamptz - make_interval(days => ${days})`);
  return and(
    before(sql`(select min(${organizations.contentRetentionDays}) from ${organizations})`),
    before(
      sql`(select ${organizations.contentRetentionDays} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id} where ${workspaces.id} = ${workspaceId})`,
    ),
  )!;
}
