import type { Db, Tx } from "./client.ts";

/** What a drizzle prepared query and the session that runs it hold (drizzle 0.45, node-postgres and PGlite alike). */
type Session = { client: unknown; logger: unknown; cache: unknown };
type Executable = { execute(values?: Record<string, unknown>): Promise<unknown> };

/**
 * A statement of a hot path, built once per process and named: each call runs it on `db` or inside
 * a transaction `tx`, its `sql.placeholder`s filled from `values`, without building its SQL again.
 * On node-postgres it is a named statement, which PostgreSQL parses once per connection and may
 * plan once (it needs a direct connection, or a pooler that keeps named statements). Its shape must
 * not depend on its values: a shape per input is a statement per name.
 *
 * shortcut: drizzle 0.45 runs a prepared query on the session it was built on, and a transaction's
 * is another; each call runs it on the caller's session, through its client, logger and cache. Drop
 * it once drizzle prepares a query for any session.
 */
export function prepared<P extends Executable>(name: string, build: (db: Db | Tx) => { prepare(name: string): P }) {
  // Per driver: a query built for node-postgres doesn't run on PGlite.
  const built = new Map<unknown, P>();
  return (db: Db | Tx, values: Record<string, unknown> = {}): ReturnType<P["execute"]> => {
    const session = (db as unknown as { _: { session: Session } })._.session;
    let query = built.get(session.constructor);
    if (!query) built.set(session.constructor, (query = build(db).prepare(name)));
    const bound = Object.create(query, { client: { value: session.client }, logger: { value: session.logger }, cache: { value: session.cache } }) as P;
    return bound.execute(values) as ReturnType<P["execute"]>;
  };
}
