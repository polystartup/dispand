import { and, eq, inArray, not, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { tables } from "../db/schema.ts";
import type { TableScope } from "../platform/bundles.ts";
import { manages } from "../workspace/authorize.ts";

// Who opens a table: the one place that reads its Managers only mark (`tables.managers_only`). A table with it is open
// to those who manage the workspace, their role read at each call and never kept; to anyone else it is as if it weren't
// there. Every other file asks one of these (`table-readers.test.ts` lists who reads tables, rows and fields).

/** Which table, and whether only managers open it: read in the statement that reads the table, never kept. */
export const tableMark = { id: tables.id, managersOnly: tables.managersOnly };
export type TableMark = { id: string; managersOnly: boolean };

/** Who asks: a person, by their role now, or a Job. */
export type TableCaller = { type: "user"; userId: string; workspaceId: string } | { type: "job"; runId: string; workspaceId: string };

/** A procedure's caller: the Job that called it as a tool, else its person. */
export const tableCaller = (context: { actorId: string; access: { workspaceId: string }; job?: { runId: string } }): TableCaller =>
  context.job
    ? { type: "job", runId: context.job.runId, workspaceId: context.access.workspaceId }
    : { type: "user", userId: context.actorId, workspaceId: context.access.workspaceId };

/** Whether the caller opens the tables only managers open. No Job does. */
const opensMarked = async (db: Db | Tx, caller: TableCaller) => caller.type === "user" && (await manages(db, caller.workspaceId, caller.userId));

/** Whether the caller may open this table of its workspace: its fields, rows, files, and its name. None: no. */
export async function mayOpenTable(db: Db | Tx, caller: TableCaller, table: TableMark | undefined): Promise<boolean> {
  return !!table && (!table.managersOnly || (await opensMarked(db, caller)));
}

/** `mayOpenTable` of the table with this id: no for an id that names none of the workspace. */
export async function opensTable(db: Db | Tx, caller: TableCaller, id: string): Promise<boolean> {
  const [table] = await db
    .select(tableMark)
    .from(tables)
    .where(and(eq(tables.id, id), eq(tables.workspaceId, caller.workspaceId)));
  return mayOpenTable(db, caller, table);
}

/** Of these tables (of all of the workspace's, without `ids`), those the caller may not open. An id of nothing isn't one. */
export async function hiddenTables(db: Db | Tx, caller: TableCaller, ids?: string[]): Promise<Set<string>> {
  if (ids?.length === 0) return new Set();
  const marked = await db
    .select({ id: tables.id })
    .from(tables)
    .where(and(eq(tables.workspaceId, caller.workspaceId), eq(tables.managersOnly, true), ids && inArray(tables.id, ids)));
  return new Set(marked.length && !(await opensMarked(db, caller)) ? marked.map((t) => t.id) : []);
}

/** `mayOpenTable` as a condition of a statement that reads `tables`: none for who opens them all. */
export const openTables = async (db: Db | Tx, caller: TableCaller): Promise<SQL | undefined> =>
  (await opensMarked(db, caller)) ? undefined : not(tables.managersOnly);

/** Whether a scope of tables holds this one: "all" is every table but those only managers open, a list the tables it names. */
export const inScope = (scope: TableScope, table: TableMark): boolean => (scope === "all" ? !table.managersOnly : scope.includes(table.id));

/** `inScope` as a condition of a statement, on the id of a table (one deleted since is in "all"). */
export const idInScope = (scope: TableScope, id: SQLWrapper): SQL =>
  Array.isArray(scope) ? inArray(sql`${id}`, scope) : sql`not exists (select 1 from "tables" t where t."id" = ${id} and t."managers_only")`;

/** The tables a scope names one by one: none for "all". */
export const namedTables = (scope: TableScope | undefined): string[] => (Array.isArray(scope) ? scope : []);

/** The ids of the tables of a workspace (a column of the statement) that only managers open, for `narrow`. */
export const markedIn = (workspaceId: SQLWrapper) =>
  sql<string[]>`coalesce((select jsonb_agg(t."id") from "tables" t where t."workspace_id" = ${workspaceId} and t."managers_only"), '[]'::jsonb)`;

/**
 * What a call that touches these tables reaches (`null`: an id of the call names nothing): `within`, each is in `scope` and open to the caller; `known`, each is a table of the
 * workspace. An id that names no table is in "all", so the procedure behind the call says it isn't there.
 */
export async function reachOf(db: Db | Tx, caller: TableCaller, scope: TableScope, touched: (string | null)[]): Promise<{ within: boolean; known: boolean }> {
  const ids = touched.filter((id) => id !== null);
  if (ids.length < touched.length) return { within: false, known: false };
  if (ids.length === 0) return { within: true, known: true };
  const found = await db
    .select(tableMark)
    .from(tables)
    .where(and(inArray(tables.id, ids), eq(tables.workspaceId, caller.workspaceId)));
  const marks = ids.map((id) => found.find((t) => t.id === id) ?? { id, managersOnly: false });
  const closed = marks.find((t) => t.managersOnly);
  return {
    within: marks.every((t) => inScope(scope, t)) && (!closed || (await mayOpenTable(db, caller, closed))),
    known: ids.every((id) => found.some((t) => t.id === id)),
  };
}
