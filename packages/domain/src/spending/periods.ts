import { eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { workspaceSettings, type BudgetPeriod } from "../db/schema.ts";
import { DEFAULT_TIME_ZONE } from "./limits.ts";

/**
 * The calendar day or month `at` falls in, in the budget time zone: its first instant and the
 * next period's. The database's time zone rules decide them, daylight saving time included.
 */
export async function periodOf(db: Db | Tx, period: BudgetPeriod, timeZone: string, at: Date): Promise<{ start: Date; end: Date }> {
  const local = sql`date_trunc(${period}, ${at.toISOString()}::timestamptz at time zone ${timeZone})`;
  const result = await db.execute(
    sql`select ${local} at time zone ${timeZone} as "start", (${local} + ${`1 ${period}`}::interval) at time zone ${timeZone} as "end"`,
  );
  const [row] = (result as unknown as { rows: { start: Date | string; end: Date | string }[] }).rows;
  return { start: new Date(row!.start), end: new Date(row!.end) };
}

/**
 * The workspace's budget time zone, read under a lock held until `tx` ends: shared by the calls
 * recorded at once, exclusive (`change`) for the change that moves its periods (`setTimeZone`).
 * So a call never counts in a period of the zone a change has just left.
 */
export async function lockedZone(tx: Tx, workspaceId: string, change = false): Promise<string> {
  const key = `dispand:budget-zone:${workspaceId}`;
  await tx.execute(change ? sql`select pg_advisory_xact_lock(hashtext(${key}))` : sql`select pg_advisory_xact_lock_shared(hashtext(${key}))`);
  const [row] = await tx.select({ zone: workspaceSettings.budgetTimeZone }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  return row?.zone ?? DEFAULT_TIME_ZONE;
}
