import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import type { BudgetPeriod } from "../db/schema.ts";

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
