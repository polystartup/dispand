import { getTableColumns, is, sql } from "drizzle-orm";
import { PgTimestamp, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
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
  constructor(tx: Tx) {
    this.#tx = tx;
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
      const { rows, times, again } = waiting;
      if (rows.length === 0) continue;
      waiting.rows = [];
      waiting.bytes = 0;
      for (const row of rows) for (const key of times) if (typeof row[key] === "string") row[key] = sql`${row[key]}::timestamptz`;
      const insert = this.#tx.insert(table).values(rows as never);
      await (again ? insert.onConflictDoNothing() : insert);
    }
    this.#waiting.clear();
  }
}
