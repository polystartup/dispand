import { getTableColumns, is, type SQL, sql } from "drizzle-orm";
import { PgJsonb, type PgColumn, type PgTable, PgTimestamp } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.ts";

// How an export reads a table: a cursor at a time, so that no table is ever held whole, and its times to the microsecond,
// which a `Date` hasn't.

type Timed<V> = V extends Date ? string : V;
/** A table's row, its times as ISO texts in UTC, to the microsecond where they have one. */
export type Raw<T extends PgTable> = { [K in keyof T["$inferSelect"]]: Timed<T["$inferSelect"][K]> };

/** A time as the archive writes it. */
export const utc = (time: PgColumn | SQL) => sql`regexp_replace(to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '000Z$', 'Z')`;

/** A stream read again from its start each time it is gone through, as the archive's writer does. */
export const again = <T>(read: () => AsyncIterable<T>): AsyncIterable<T> => ({ [Symbol.asyncIterator]: () => read()[Symbol.asyncIterator]() });

export async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

let cursors = 0;
/** The rows `query` gives, `size` at a time, in the transaction it runs in. */
export async function* fetched(tx: Tx, query: SQL, size = 100): AsyncGenerator<Record<string, unknown>> {
  const name = sql.identifier(`export_${++cursors}`);
  await tx.execute(sql`declare ${name} no scroll cursor for ${query}`);
  for (;;) {
    const { rows } = (await tx.execute(sql`fetch ${sql.raw(String(size))} from ${name}`)) as unknown as { rows: Record<string, unknown>[] };
    yield* rows;
    if (rows.length < size) break;
  }
  // One left before its end goes with the transaction.
  await tx.execute(sql`close ${name}`);
}

type Read<X> = {
  where: SQL | undefined;
  /** What gives each pass the same order: it ends with what no two rows share. */
  order: (SQL | PgColumn)[];
  /** What else each row brings, by its key. */
  more?: { [K in keyof X]: SQL<X[K]> };
  size?: number;
};
/** The rows of `table` that `where` keeps, in order. */
export async function* rowsOf<T extends PgTable, X extends object = object>(
  tx: Tx,
  table: T,
  { where, order, more, size }: Read<X>,
): AsyncGenerator<Raw<T> & X> {
  const columns = Object.entries(getTableColumns(table) as Record<string, PgColumn>);
  const given = [
    ...columns.map(([key, column]) => sql`${is(column, PgTimestamp) ? utc(column) : column} as ${sql.identifier(key)}`),
    ...Object.entries<SQL>(more ?? {}).map(([key, value]) => sql`${value} as ${sql.identifier(key)}`),
  ];
  const query = sql`select ${sql.join(given, sql`, `)} from ${table} where ${where ?? sql`true`} order by ${sql.join(order, sql`, `)}`;
  // The driver has parsed JSON already: read a second time, a text that is JSON itself would come back as what it says.
  const parsed = columns.filter(([, column]) => !is(column, PgTimestamp) && !is(column, PgJsonb));
  for await (const row of fetched(tx, query, size)) {
    for (const [key, column] of parsed) if (row[key] !== null) row[key] = column.mapFromDriverValue(row[key]);
    yield row as Raw<T> & X;
  }
}
