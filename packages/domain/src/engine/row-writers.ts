import { type SQL, sql } from "drizzle-orm";
import { events, runs } from "../db/schema.ts";

// Which Jobs wrote what a Job is given of a row: answered here alone, for its limits (`inheritLimits`), its managers-only
// mark and the chains a Take next pick checks.

/** Where a change (as `x`) stands in its row's history: by version, a deletion (which has none) after every write, then time, then id. */
const place = (x: string) => {
  const t = sql.identifier(x);
  return sql`(${t}.operation = 'deleted', coalesce(${t}.row_version, 0), ${t}.created_at, ${t}.id)`;
};

/** Of a change `d`, whether a value of it is still there: a field of it no later change wrote, up to `upTo` (a change as `e`) when given. */
const survives = (upTo?: string) => sql`exists (select 1 from jsonb_array_elements_text(d.changed_field_ids) f(id)
  where not exists (select 1 from ${events} n where n.table_id = d.table_id and n.row_id = d.row_id
    and ${place("n")} > ${place("d")}${upTo ? sql` and ${place("n")} < ${place(upTo)}` : sql``} and n.changed_field_ids ? f.id))`;

/** The row's changes (as `d`) whose values are still in it now. */
export const stillIn = survives();

/**
 * The Jobs whose values a Job is given of a row, each by its column (a deleted one's id included): `now`, those the row holds
 * (a Take next pick gives the row as it is); `{ eventId }`, those it held at that change, before it or with it (a change's Job
 * is given both its snapshots, a deletion's every last value).
 */
export function rowWriters(given: { now: { tableId: string; rowId: string } } | { eventId: string }): SQL {
  if ("now" in given)
    return sql`(select d.actor_run_id from ${events} d where d.table_id = ${given.now.tableId} and d.row_id = ${given.now.rowId}
      and d.actor_run_id is not null and ${stillIn})`;
  return sql`(select d.actor_run_id from ${events} e join ${events} d on d.table_id = e.table_id and d.row_id = e.row_id
    where e.id = ${given.eventId} and d.actor_run_id is not null and (d.id = e.id or ${place("d")} < ${place("e")}) and ${survives("e")})`;
}

/** Whether any of `writers` is a managers' record, or is gone (its mark with it: fail-closed). */
export const anyMarked = (writers: SQL) =>
  sql`exists (select 1 from ${writers} as w(id) left join ${runs} on ${runs.id} = w.id where coalesce(${runs.managersOnly}, true))`;
