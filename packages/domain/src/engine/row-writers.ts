import { type SQL, sql } from "drizzle-orm";
import { events } from "../db/schema.ts";

/** The row's changes (as `d`) whose values are still in it: a field of each one no later change (by version) wrote. */
export const stillIn = sql`exists (select 1 from jsonb_array_elements_text(d.changed_field_ids) f(id)
  where not exists (select 1 from ${events} n where n.table_id = d.table_id and n.row_id = d.row_id
    and (coalesce(n.row_version, 0), n.created_at, n.id) > (coalesce(d.row_version, 0), d.created_at, d.id) and n.changed_field_ids ? f.id))`;

/** The Jobs whose values the row still holds, no later change replacing them. */
export function writersOf(tableId: string, rowId: string): SQL {
  return sql`(select d.actor_run_id from ${events} d where d.table_id = ${tableId} and d.row_id = ${rowId} and d.actor_run_id is not null and ${stillIn})`;
}

/**
 * The Jobs whose values the row of the change `eventId` still holds: a Job a change starts is given the whole row, whoever
 * made the change, so it keeps what each of them used (`inheritLimits`), as Take next does.
 */
export function eventRowWriters(eventId: string): SQL {
  return sql`(select d.actor_run_id from ${events} e join ${events} d on d.table_id = e.table_id and d.row_id = e.row_id
    where e.id = ${eventId} and d.actor_run_id is not null and ${stillIn})`;
}
