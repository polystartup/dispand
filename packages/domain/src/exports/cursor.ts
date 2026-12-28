import { getTableColumns, is, type SQL, sql } from "drizzle-orm";
import { PgJsonb, type PgColumn, type PgTable, PgText, PgTimestamp } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.ts";

// How an export reads a table: a page at a time, bounded by its bytes, so that no table is ever held whole, and its times to
// the microsecond, which a `Date` hasn't.

type Timed<V> = V extends Date ? string : V;
/** A table's row, its times as ISO texts in UTC, to the microsecond where they have one. */
export type Raw<T extends PgTable> = { [K in keyof T["$inferSelect"]]: Timed<T["$inferSelect"][K]> };

/** A time as the archive writes it. */
export const utc = (time: PgColumn | SQL) => sql`regexp_replace(to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '000Z$', 'Z')`;

/** A stream read again from its start each time it is gone through, as the archive's writer does. */
// A well-known symbol, not data.
// nosemgrep
export const again = <T>(read: () => AsyncIterable<T>): AsyncIterable<T> => ({ [Symbol.asyncIterator]: () => read()[Symbol.asyncIterator]() });

export async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

/** The most rows a page has, and the most bytes of them as the database gives them: a larger row is a page of its own. */
const PAGE_ROWS = 500;
const PAGE_BYTES = 4 * 2 ** 20;

let cursors = 0;
/** Opens a cursor for `query` in the transaction it runs in: what fetches its next rows, and what closes it once they are read. */
export async function opened(tx: Tx, query: SQL) {
  const name = sql.identifier(`export_${++cursors}`);
  await tx.execute(sql`declare ${name} no scroll cursor for ${query}`);
  return {
    next: async (count: number) =>
      ((await tx.execute(sql`fetch ${sql.raw(String(count))} from ${name}`)) as unknown as { rows: Record<string, unknown>[] }).rows,
    // Else it lasts as long as the export's transaction, with what it keeps on disk.
    close: () => tx.execute(sql`close ${name}`),
  };
}

/** The bytes a value takes as it is given. The database knows them without reading it, but for one it compressed. */
const bytesOf = (column: PgColumn) =>
  sql`coalesce(case when pg_column_compression(${column}) is null then pg_column_size(${column}) else octet_length(${column}::text) end, 0)`;

type Read<X> = {
  where: SQL | undefined;
  /** What gives each pass the same order: it ends with what no two rows share. */
  order: (SQL | PgColumn)[];
  /** What else each row brings, by its key. */
  more?: { [K in keyof X]: SQL<X[K]> };
};
/** The rows of `table` that `where` keeps, in order, a page at a time: as many as `PAGE_BYTES` holds, so that the largest are read one by one. */
export async function* pagesOf<T extends PgTable, X extends object = object>(
  tx: Tx,
  table: T,
  { where, order, more }: Read<X>,
): AsyncGenerator<(Raw<T> & X)[]> {
  const columns = Object.entries(getTableColumns(table) as Record<string, PgColumn>);
  const others = Object.entries<SQL>(more ?? {});
  const given = [
    ...columns.map(([key, column]) => sql`${is(column, PgTimestamp) ? utc(column) : column} as ${sql.identifier(key)}`),
    ...others.map(([key, value]) => sql`${value} as ${sql.identifier(key)}`),
  ];
  const sizes = [
    ...columns.filter(([, column]) => is(column, PgText) || is(column, PgJsonb)).map(([, column]) => bytesOf(column)),
    ...others.map(([, value]) => sql`coalesce(octet_length((${value})::text), 0)`),
  ];
  const from = sql`from ${table} where ${where ?? sql`true`} order by ${sql.join(order, sql`, `)}`;
  const sized = await opened(tx, sql`select ${sql.join([sql`0::bigint`, ...sizes], sql` + `)} as bytes ${from}`);
  const read = await opened(tx, sql`select ${sql.join(given, sql`, `)} ${from}`);
  // The driver has parsed JSON already: read a second time, a text that is JSON itself would come back as what it says.
  const parsed = columns.filter(([, column]) => !is(column, PgTimestamp) && !is(column, PgJsonb));
  const page = async (count: number) => {
    const rows = await read.next(count);
    for (const row of rows) for (const [key, column] of parsed) if (row[key] !== null) row[key] = column.mapFromDriverValue(row[key]);
    return rows as (Raw<T> & X)[];
  };
  for (;;) {
    const next = (await sized.next(PAGE_ROWS)).map((row) => Number(row.bytes));
    for (let at = 0; at < next.length;) {
      let bytes = next[at]!;
      let count = 1;
      while (at + count < next.length && bytes + next[at + count]! <= PAGE_BYTES) bytes += next[at + count++]!;
      yield await page(count);
      at += count;
    }
    if (next.length < PAGE_ROWS) {
      await sized.close();
      await read.close();
      return;
    }
  }
}

/**
 * What `to` makes of each page's rows, given each row's place among them all from 1, once `first` was told of the page.
 * What is given is let go of: the next page is read with none of this one.
 */
export async function* recordsOf<R, T>(pages: AsyncGenerator<R[]>, to: (row: R, n: number) => T, first?: (page: R[]) => Promise<void>): AsyncGenerator<T> {
  let n = 0;
  const next = async (): Promise<(T | undefined)[] | undefined> => {
    const step = await pages.next();
    if (step.done) return undefined;
    const page = step.value;
    await first?.(page);
    const from = n;
    n += page.length;
    return page.map((row, i) => to(row, from + i + 1));
  };
  /** Its last one is dropped as it is given. */
  const taken = (made: (T | undefined)[]) => made.pop()!;
  for (let made = await next(); made; made = await next()) {
    made.reverse();
    while (made.length > 0) yield taken(made);
  }
}

/** Each row of `pagesOf`. */
export async function* rowsOf<T extends PgTable, X extends object = object>(tx: Tx, table: T, read: Read<X>): AsyncGenerator<Raw<T> & X> {
  for await (const page of pagesOf(tx, table, read)) yield* page;
}
