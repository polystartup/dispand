import { getTableColumns, inArray, is, sql } from "drizzle-orm";
import { getTableConfig, PgTimestamp, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.ts";

// How an import writes a table: a statement for many rows, bounded by their number and their size, so that no table is ever held whole.

/** Under the 65,535 parameters a statement may have. */
const MAX_PARAMETERS = 30_000;
const MAX_ROWS = 500;
const MAX_BYTES = 4 * 2 ** 20;

/** A row as an import makes it: a time is the archive's text, which keeps the microseconds a `Date` hasn't. */
export type Made<T extends PgTable> = {
  [K in keyof T["$inferInsert"]]: Date extends T["$inferInsert"][K] ? T["$inferInsert"][K] | string : T["$inferInsert"][K];
};
type Waiting = { rows: Record<string, unknown>[]; bytes: number; again: boolean; most: number; times: string[] };

export class Rows {
  readonly #tx: Tx;
  /** By table, in the order they were first given: a row goes in before those that name it. */
  readonly #waiting = new Map<PgTable, Waiting>();
  readonly #late: boolean;
  /** `late`: rows that come into a workspace that went on without them (`join.ts`). What they name may be gone, and one may be there already, which stays. */
  constructor(tx: Tx, { late = false } = {}) {
    this.#tx = tx;
    this.#late = late;
  }

  /** `again`: one that may be there already, which then stays. */
  async add<T extends PgTable>(table: T, row: Made<T>, { again = false } = {}): Promise<void> {
    let waiting = this.#waiting.get(table);
    if (!waiting) {
      const columns = Object.entries(getTableColumns(table) as Record<string, PgColumn>);
      const times = columns.filter(([, column]) => is(column, PgTimestamp)).map(([key]) => key);
      waiting = { rows: [], bytes: 0, again, most: Math.min(MAX_ROWS, Math.floor(MAX_PARAMETERS / columns.length)), times };
      this.#waiting.set(table, waiting);
    }
    waiting.rows.push(row);
    waiting.bytes += JSON.stringify(row).length;
    if (waiting.rows.length >= waiting.most || waiting.bytes > MAX_BYTES) await this.flush();
  }

  /** Writes what waits: before a statement of its own that reads or changes it. */
  async flush(): Promise<void> {
    for (const [table, waiting] of this.#waiting) {
      const { times } = waiting;
      if (waiting.rows.length === 0) continue;
      const rows = this.#late ? await this.#standing(table, waiting.rows) : waiting.rows;
      const again = waiting.again || this.#late;
      waiting.rows = [];
      waiting.bytes = 0;
      if (rows.length === 0) continue;
      for (const row of rows) for (const key of times) if (typeof row[key] === "string") row[key] = sql`${row[key]}::timestamptz`;
      const insert = this.#tx.insert(table).values(rows as never);
      await (again ? insert.onConflictDoNothing() : insert);
    }
    this.#waiting.clear();
  }

  /** The rows as they would be had they been there when what they name was deleted: each key does what its deletion does. */
  async #standing(table: PgTable, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    const keyOf = new Map(Object.entries(getTableColumns(table) as Record<string, PgColumn>).map(([key, column]) => [column, key]));
    let left = rows;
    for (const { reference, onDelete } of getTableConfig(table).foreignKeys) {
      const { columns, foreignColumns, foreignTable } = reference();
      const keys = columns.map((column) => keyOf.get(column)!);
      const named = (row: Record<string, unknown>) => JSON.stringify(keys.map((key) => row[key]));
      const naming = left.filter((row) => keys.every((key) => row[key] !== null && row[key] !== undefined));
      if (naming.length === 0) continue;
      const theirs = Object.fromEntries(foreignColumns.map((column, i) => [String(i), column]));
      const found = await this.#tx
        .select(theirs)
        .from(foreignTable)
        .where(inArray(foreignColumns[0]!, [...new Set(naming.map((row) => row[keys[0]!]))]));
      const there = new Set(found.map((row) => JSON.stringify(foreignColumns.map((_, i) => (row as Record<string, unknown>)[i]))));
      // A row may name one that comes with it.
      if (foreignTable === table) {
        const own = foreignColumns.map((column) => keyOf.get(column)!);
        for (const row of left) there.add(JSON.stringify(own.map((key) => row[key])));
      }
      const gone = new Set(naming.filter((row) => !there.has(named(row))));
      const dies = onDelete === "cascade" || columns.every((column) => column.notNull);
      if (dies) left = left.filter((row) => !gone.has(row));
      else for (const row of gone) for (const [i, key] of keys.entries()) if (!columns[i]!.notNull) row[key] = null;
    }
    return left;
  }
}
