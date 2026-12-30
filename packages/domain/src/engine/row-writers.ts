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

/** Of two changes as `a` and `b`, by version, then time, then id: whether `a` came before `b`. */
const before = (a: string, b: string) =>
  sql.raw(`(coalesce(${a}.row_version, 0), ${a}.created_at, ${a}.id) < (coalesce(${b}.row_version, 0), ${b}.created_at, ${b}.id)`);

/**
 * The Jobs whose values the row held at the change `eventId`, before it or with it: a Job a change starts is given both
 * (`eventOutputs`), whoever made the change, so it carries what each of them used. Read at that change, not now: what came
 * after is not in what it is given.
 */
export function eventRowWriters(eventId: string): SQL {
  return sql`(select d.actor_run_id from ${events} e join ${events} d on d.table_id = e.table_id and d.row_id = e.row_id
    where e.id = ${eventId} and d.actor_run_id is not null and (d.id = e.id or ${before("d", "e")})
    and exists (select 1 from jsonb_array_elements_text(d.changed_field_ids) f(id)
      where not exists (select 1 from ${events} n where n.table_id = d.table_id and n.row_id = d.row_id
        and ${before("d", "n")} and ${before("n", "e")} and n.changed_field_ids ? f.id)))`;
}
