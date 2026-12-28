import { authorizeReading } from "../workspace/authorize.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, eq, inArray, type SQL, sql } from "drizzle-orm";
import { monotonicFactory } from "ulid";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  type EventActor,
  events,
  fields as fieldsTable,
  rows as rowsTable,
  runs,
  tables as tablesTable,
  triggers as triggersTable,
  workspaceSettings,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { calledBy, recordAudit, recordAudits } from "../audit/record.ts";
import { errorCode } from "../log.ts";
import { isMessageKey, type Message, message, say } from "../messages/index.ts";
import { type InitialContext, inStreamScope, untilRefused, validationKey, memberProcedure, notJob, readerProcedure } from "../rpc/context.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { StorableText } from "../text.ts";
import { type Cell, CELL_LIMITS, cellSchema, cellText, type FieldSchema, MAX_FIELDS, takes } from "./fields.ts";
import { adoptAttachments, attachmentBytes, attachmentsById, lockAttachments, MAX_FILE_BYTES, type AttachmentView } from "./files.ts";
import { ColumnMap, type CsvFile, fieldNames, guessMap, mapProblem, readCsv, readXlsx, rowsOf } from "./import.ts";
import { isOffice } from "./office.ts";
import { type Filter, filterValue, GroupBy, MAX_GROUPS, Measure, queryProblem, RowQuery, type Sort, summaryProblem } from "./query.ts";
import { publish } from "./tables.ts";
import { DEFAULT_TIME_ZONE } from "../spending/limits.ts";
import { hiddenTables, inScope, mayOpenTable, type TableCaller, tableCaller, type TableMark, tableMark } from "./table-access.ts";
import { readableFiles } from "../platform/files-read.ts";
import { callerReaches, rightsOf } from "../platform/rights.ts";
import { annotate, meter } from "../telemetry/index.ts";
import { recordedNameSql } from "../triggers/access.ts";

// Rows of a table. Every write goes through `writeRow`, which takes the table's row `FOR SHARE`:
// a schema change (which locks it `FOR UPDATE`) finishes first, and the write is checked
// against the fields as they are after it.

const counts = meter("data");

export const MAX_PAGE = 500;

export type RowView = { id: string; tableId: string; values: Record<string, Cell>; createdAt: Date; updatedAt: Date };
export type RowDetails = RowView & {
  fields: { id: string; name: string; type: FieldSchema["type"]; choiceLabel?: string }[];
  attachments: Record<string, AttachmentView>;
  references: Record<string, ReferenceLabel>;
};

function rowView(r: typeof rowsTable.$inferSelect): RowView {
  const { id, tableId, values, createdAt, updatedAt } = r;
  return { id, tableId, values, createdAt, updatedAt };
}

const schemaOf = (f: typeof fieldsTable.$inferSelect): FieldSchema => ({
  id: f.id,
  name: f.name,
  type: f.type,
  choices: f.choices,
  referencesTableId: f.referencesTableId,
});

const cell = (id: string) => sql`${rowsTable.values} -> ${id}::text`;
const cellAsText = (id: string) => sql`${rowsTable.values} ->> ${id}::text`;
/** The cell as a number; null when it holds anything else. */
const cellAsNumber = (id: string) => sql`case when jsonb_typeof(${cell(id)}) = 'number' then (${cellAsText(id)})::double precision end`;
/** The same, exact: what a total adds up, never through a floating-point number. */
const cellAsNumeric = (id: string) => sql`case when jsonb_typeof(${cell(id)}) = 'number' then (${cellAsText(id)})::numeric end`;
const isChecked = (id: string) => sql`coalesce(${cell(id)} = 'true'::jsonb, false)`;
/** Empty: missing, null, "" or []. */
const isEmpty = (id: string) => sql`coalesce(${cell(id)}, 'null'::jsonb) in ('null'::jsonb, '""'::jsonb, '[]'::jsonb)`;

/** One condition per filter, ANDed. The query must have passed `queryProblem`. */
export function whereOf(fields: FieldSchema[], filters: Filter[]): SQL {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const conditions = filters.map((filter): SQL => {
    const field = byId.get(filter.fieldId)!;
    const id = field.id;
    if (filter.op === "empty") return isEmpty(id);
    if (filter.op === "not-empty") return sql`not ${isEmpty(id)}`;
    if (filter.op === "checked") return isChecked(id);
    if (filter.op === "unchecked") return sql`not ${isChecked(id)}`;
    const parsed = filterValue(field, filter);
    const value = parsed.ok ? parsed.value : null;
    if (field.type === "number") {
      const n = cellAsNumber(id);
      const v = sql`${Number(value)}::double precision`;
      const ops = {
        "=": sql`${n} = ${v}`,
        "!=": sql`${n} is distinct from ${v}`,
        "<": sql`${n} < ${v}`,
        "<=": sql`${n} <= ${v}`,
        ">": sql`${n} > ${v}`,
        ">=": sql`${n} >= ${v}`,
      };
      return ops[filter.op as keyof typeof ops];
    }
    const v = String(value);
    if (field.type === "date" || field.type === "single-select" || field.type === "reference") {
      // Dates are ISO text, so they compare as text; a single select compares choice ids, a reference row ids.
      const t = cellAsText(id);
      const ops = { is: sql`${t} = ${v}`, "is-not": sql`${t} is distinct from ${v}`, before: sql`${t} < ${v}`, after: sql`${t} > ${v}` };
      return ops[filter.op as keyof typeof ops];
    }
    // Text: case-insensitive; `strpos`, not LIKE, so `%` and `_` are literal.
    const t = sql`lower(coalesce(${cellAsText(id)}, ''))`;
    const ops = {
      contains: sql`strpos(${t}, lower(${v})) > 0`,
      "not-contains": sql`strpos(${t}, lower(${v})) = 0`,
      is: sql`${t} = lower(${v})`,
      "is-not": sql`${t} <> lower(${v})`,
    };
    return ops[filter.op as keyof typeof ops];
  });
  return conditions.length > 0 ? sql.join(conditions, sql` and `) : sql`true`;
}

/** A table's fields, as a query reads them. */
export async function fieldSchemas(db: Db | Tx, tableId: string): Promise<FieldSchema[]> {
  return (await db.select().from(fieldsTable).where(eq(fieldsTable.tableId, tableId))).map(schemaOf);
}

/**
 * Whether `values`, a row's cells by field id, meet every filter, read by the same SQL as a view's (`whereOf`), on the values
 * given as the one row of `rows`. The filters must have passed `queryProblem` on `fields`.
 */
export async function valuesMeet(db: Db | Tx, fields: FieldSchema[], filters: Filter[], values: Record<string, Cell>): Promise<boolean> {
  const result = await db.execute(
    sql`select 1 as "hit" from (select ${JSON.stringify(values)}::jsonb as "values") as ${rowsTable} where ${whereOf(fields, filters)}`,
  );
  return (result as unknown as { rows: unknown[] }).rows.length > 0;
}

/** The sort's keys, empty cells last, then creation order. The query must have passed `queryProblem`. */
export function orderOf(fields: FieldSchema[], sort: Sort[]): SQL[] {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const keys = sort.map((s): SQL => {
    const field = byId.get(s.fieldId)!;
    const id = field.id;
    const key =
      field.type === "number"
        ? cellAsNumber(id)
        : field.type === "checkbox"
          ? isChecked(id)
          : field.type === "single-select"
            ? sql`array_position(array[${sql.join(
                field.choices.map((c) => sql`${c.id}::text`),
                sql`, `,
              )}]::text[], ${cellAsText(id)})`
            : field.type === "date"
              ? cellAsText(id)
              : sql`lower(nullif(${cellAsText(id)}, ''))`;
    return s.dir === "asc" ? sql`${key} asc nulls last` : sql`${key} desc nulls last`;
  });
  return [...keys, asc(rowsTable.createdAt), asc(rowsTable.id)];
}

type Written = { row: RowView } | { problem: Message; notFound?: true };

/**
 * A rejected value as the message of its first issue: of another form, what its field takes (`takes`); a refinement's or a
 * pattern's message is already the key; a limit's is `validation.*` of the field.
 */
export function cellProblem(field: FieldSchema, issue: { code: string; message: string; path: PropertyKey[] } | undefined): Message {
  if (issue?.code === "invalid_type") return takes(field);
  if (issue && isMessageKey(issue.message)) return say(issue.message, { field: field.name });
  return validationKey({ ...(issue ?? { code: "custom" }), path: [field.name] });
}

/**
 * The one way a row is written (procedures, and the engine's Data steps). Waits for any schema
 * change of the table, checks every value against its field, then inserts the row or merges the
 * values into it (`||`, so concurrent edits of different cells both land).
 */
export async function writeRow(
  tx: Tx,
  input: { ownerId: string | null; workspaceId: string; tableId: string; rowId?: string; values: Record<string, Cell>; actor: EventActor },
): Promise<Written> {
  const [table] = await tx
    .select({
      id: tablesTable.id,
      workspaceId: tablesTable.workspaceId,
      name: tablesTable.name,
      primitive: tablesTable.primitive,
      parentFieldId: tablesTable.parentFieldId,
      parentRequired: tablesTable.parentRequired,
    })
    .from(tablesTable)
    .where(and(eq(tablesTable.id, input.tableId), eq(tablesTable.workspaceId, input.workspaceId)))
    .for("share");
  if (!table) return { problem: say("data.table.notFound"), notFound: true };
  const fields = new Map((await tx.select().from(fieldsTable).where(eq(fieldsTable.tableId, table.id))).map((f) => [f.id, schemaOf(f)]));
  for (const [id, value] of Object.entries(input.values)) {
    const field = fields.get(id);
    if (!field) return { problem: say("data.row.noField", { id }) };
    const checked = cellSchema(field).safeParse(value);
    if (!checked.success) return { problem: cellProblem(field, checked.error.issues[0]) };
  }
  // Files: only this table's own, or the writing Job's that no table has yet (they become this
  // table's once the row is written), locked so the sweep keeps them until this commits.
  const files = Object.entries(input.values).filter(([id, value]) => fields.get(id)!.type === "attachment" && Array.isArray(value));
  const { known, adopt } = await lockAttachments(
    tx,
    input.workspaceId,
    table.id,
    files.flatMap(([, ids]) => ids as string[]),
    input.actor,
  );
  for (const [id, ids] of files) {
    if ((ids as string[]).some((a) => !known.has(a))) return { problem: say("data.row.noFile", { field: fields.get(id)!.name }) };
  }
  // A required parent: a new row names one, and no write empties it.
  if (table.parentRequired && table.parentFieldId) {
    const parent = fields.get(table.parentFieldId)!;
    const given = input.values[parent.id];
    if (input.rowId ? given === null : given === null || given === undefined) return { problem: say("data.row.parentRequired", { field: parent.name }) };
  }
  // References: each names a row of its field's table, of this workspace.
  for (const [id, value] of Object.entries(input.values)) {
    const field = fields.get(id)!;
    if (field.type !== "reference" || typeof value !== "string") continue;
    const [target] = await tx
      .select({ id: rowsTable.id })
      .from(rowsTable)
      .innerJoin(tablesTable, eq(tablesTable.id, rowsTable.tableId))
      .where(and(eq(rowsTable.id, value), eq(rowsTable.tableId, field.referencesTableId ?? ""), eq(tablesTable.workspaceId, input.workspaceId)))
      // The referenced row only: its table isn't locked by a write to another table's row. Kept from being
      // deleted, still open to edits: two rows saved at once, each naming the other, never wait on each other.
      .for("key share", { of: rowsTable });
    if (!target) return { problem: say("data.row.noRow", { field: field.name }) };
  }
  const values = JSON.stringify(input.values);
  if (!input.rowId) {
    const [row] = await tx
      .insert(rowsTable)
      .values({ id: newId("row"), ownerId: input.ownerId, tableId: table.id, values: input.values })
      .returning();
    if (table.primitive) {
      const set = Object.entries(input.values).filter(([, v]) => v !== null);
      await recordEvents(tx, { ...writeOf(input, table), operation: "created" }, [
        { rowId: row!.id, changed: set.map(([id]) => id), before: {}, after: Object.fromEntries(set) },
      ]);
    }
    await adoptAttachments(tx, table.id, adopt);
    return { row: rowView(row!) };
  }
  // A primitive table's event says what changed: the row as it was, held until the write commits.
  const [current] = table.primitive
    ? await tx
        .select({ values: rowsTable.values })
        .from(rowsTable)
        .where(and(eq(rowsTable.id, input.rowId), eq(rowsTable.tableId, table.id)))
        // Not `update`, which a write naming this row would wait on.
        .for("no key update")
    : [];
  const [row] = await tx
    .update(rowsTable)
    .set({ values: sql`${rowsTable.values} || ${values}::jsonb`, updatedAt: sql`now()` })
    .where(and(eq(rowsTable.id, input.rowId), eq(rowsTable.tableId, table.id)))
    .returning();
  if (!row) return { problem: say("data.row.notFound"), notFound: true };
  await adoptAttachments(tx, table.id, adopt);
  if (current) {
    const was = (id: string) => current.values[id] ?? null;
    const changed = Object.keys(input.values).filter((id) => JSON.stringify(was(id)) !== JSON.stringify(input.values[id]));
    if (changed.length > 0) {
      await recordEvents(tx, { ...writeOf(input, table), operation: "updated" }, [
        {
          rowId: row.id,
          changed,
          before: Object.fromEntries(changed.map((id) => [id, was(id)])),
          after: Object.fromEntries(changed.map((id) => [id, input.values[id]!])),
        },
      ]);
    }
  }
  return { row: rowView(row) };
}

/** Whose write of which table an event records. */
const writeOf = (by: { ownerId: string | null; actor: EventActor }, table: { id: string; workspaceId: string; name: string }) => ({
  ownerId: by.ownerId,
  actor: by.actor,
  workspaceId: table.workspaceId,
  tableId: table.id,
  tableName: table.name,
});

/** Events inserted per statement: its parameters are bounded. */
const INSERT_CHUNK = 1000;

/**
 * Appends rows' changes to the outbox, one event each, in bulk, in the write's transaction. A Job's
 * or a step's write keeps its run's root cause as it is now (a chat's moves with each message), for
 * the Jobs it leads to. A person's or a Job's event also leaves its Audit row (`event.recorded`) when
 * it is appended, naming the event, never its values; a workflow step's leaves none.
 */
async function recordEvents(
  tx: Tx,
  by: { ownerId: string | null; workspaceId: string; tableId: string; tableName: string; operation: "created" | "updated" | "deleted"; actor: EventActor },
  changes: { rowId: string; changed: string[]; before: Record<string, Cell>; after: Record<string, Cell> }[],
) {
  if (changes.length === 0) return;
  const { ownerId, workspaceId, tableId, tableName, operation, actor } = by;
  const [writer] = actor.type === "user" ? [] : await tx.select({ rootId: runs.rootId, agentId: runs.agentId }).from(runs).where(eq(runs.id, actor.runId));
  const appended = changes.map(({ rowId, changed, before, after }) => ({
    id: newId("evt"),
    ownerId,
    workspaceId,
    tableId,
    rowId,
    operation,
    changedFieldIds: changed,
    before,
    after,
    actor,
    rootId: writer?.rootId ?? null,
  }));
  for (let i = 0; i < appended.length; i += INSERT_CHUNK) await tx.insert(events).values(appended.slice(i, i + INSERT_CHUNK));
  counts.counter("dispand.events.recorded").add(appended.length, { "dispand.event.kind": "table", "dispand.event.operation": operation });
  if (actor.type === "step") return;
  await recordAudits(
    tx,
    appended.map((e) => ({
      workspaceId,
      ownerId,
      actor,
      agentId: writer?.agentId ?? null,
      jobId: actor.type === "job" ? actor.runId : null,
      action: "event.recorded",
      resource: { type: "row", id: e.rowId },
      details: { tableId, tableName, eventId: e.id, operation, fields: e.changedFieldIds.length },
    })),
  );
}

/** Who a procedure's write is by: the Job that called it as a tool, or the signed-in owner. */
export function actorOf(context: { ownerId: string; job?: { runId: string } }): EventActor {
  return context.job ? { type: "job", runId: context.job.runId } : { type: "user", userId: context.ownerId };
}

function written(result: Written): RowView {
  if ("row" in result) return result.row;
  throw new ORPCError(result.notFound ? "NOT_FOUND" : "BAD_REQUEST", message(result.problem.key, result.problem.values));
}

/** A table of the workspace the caller may open; any other is as if it weren't there. */
async function requireTable(db: Db, caller: TableCaller, id: string) {
  const [table] = await db
    .select(tableMark)
    .from(tablesTable)
    .where(and(eq(tablesTable.id, id), eq(tablesTable.workspaceId, caller.workspaceId)));
  if (!table || !(await mayOpenTable(db, caller, table))) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return table;
}

/** A row of such a table: a row is its table's. */
async function requireRow(db: Db, caller: TableCaller, id: string) {
  const [found] = await db
    .select({ row: rowsTable, table: tableMark })
    .from(rowsTable)
    .innerJoin(tablesTable, eq(tablesTable.id, rowsTable.tableId))
    .where(and(eq(rowsTable.id, id), eq(tablesTable.workspaceId, caller.workspaceId)));
  if (!found || !(await mayOpenTable(db, caller, found.table))) throw new ORPCError("NOT_FOUND", message("data.row.notFound"));
  return found.row;
}

/** The files the attachment cells of these rows show. */
function attachmentsOf(db: Db, workspaceId: string, fields: FieldSchema[], page: { values: Record<string, Cell> }[]) {
  const ids = fields.filter((f) => f.type === "attachment").flatMap((f) => page.flatMap((r) => r.values[f.id] ?? []));
  return attachmentsById(
    db,
    workspaceId,
    ids.filter((id): id is string => typeof id === "string"),
  );
}

/**
 * A row a reference cell names: its first field as text, and its table (a Job sees only its own tables' labels).
 * `managersOnly`: only managers open that table; `hidden`: the reader doesn't, and the label is empty.
 */
export type ReferenceLabel = { label: string; tableId: string; managersOnly?: true; hidden?: true };

/** A label for each row the reference cells of these rows name: its first field, as text, of at most `longest` characters. */
export async function referencesOf(
  db: Db | Tx,
  caller: TableCaller,
  fields: Pick<FieldSchema, "id" | "type">[],
  page: { values: Record<string, Cell> }[],
  longest: number = CELL_LIMITS["long-text"],
): Promise<Record<string, ReferenceLabel>> {
  const ids = [
    ...new Set(
      fields
        .filter((f) => f.type === "reference")
        .flatMap((f) => page.map((r) => r.values[f.id]))
        .filter((v): v is string => typeof v === "string"),
    ),
  ];
  const labels = await rowLabels(db, caller, ids, longest);
  return Object.fromEntries(
    Object.entries(labels).map(([id, { label, tableId, managersOnly, hidden }]) => [
      id,
      { label, tableId, ...(managersOnly && { managersOnly }), ...(hidden && { hidden }) },
    ]),
  );
}

/**
 * What each of these rows of the workspace is called: its first field, as text, of at most `longest` characters, with its
 * table and that table's name. `via`: that first field's value, when it is another row or files, whose label is their ids.
 * One of a table the caller may not open is `hidden`, with no label nor name.
 */
export async function rowLabels(
  db: Db | Tx,
  caller: TableCaller,
  ids: string[],
  longest: number,
): Promise<Record<string, ReferenceLabel & { table: string; via?: { type: "reference" | "attachment"; value: Cell } }>> {
  if (ids.length === 0) return {};
  // That one cell, never the whole row: hundreds of rows may each hold long texts.
  const cell = sql`${rowsTable.values} -> ${fieldsTable.id}`;
  const named = await db
    .select({
      id: rowsTable.id,
      tableId: rowsTable.tableId,
      table: tablesTable.name,
      mark: tableMark,
      first: fieldsTable,
      value: sql<Cell>`case jsonb_typeof(${cell}) when 'string' then to_jsonb(left(${rowsTable.values} ->> ${fieldsTable.id}, ${longest}::int)) else ${cell} end`,
    })
    .from(rowsTable)
    .innerJoin(tablesTable, eq(tablesTable.id, rowsTable.tableId))
    .leftJoin(fieldsTable, and(eq(fieldsTable.tableId, rowsTable.tableId), eq(fieldsTable.position, 0)))
    .where(and(inArray(rowsTable.id, ids), eq(tablesTable.workspaceId, caller.workspaceId)));
  const closed = await hiddenTables(
    db,
    caller,
    named.filter((r) => r.mark.managersOnly).map((r) => r.tableId),
  );
  return Object.fromEntries(
    named.map((r): [string, Awaited<ReturnType<typeof rowLabels>>[string]] => {
      const marked = r.mark.managersOnly ? { managersOnly: true as const } : {};
      if (closed.has(r.tableId)) return [r.id, { label: "", tableId: r.tableId, table: "", ...marked, hidden: true as const }];
      const via = (r.first?.type === "reference" || r.first?.type === "attachment") && r.value !== null ? { via: { type: r.first.type, value: r.value } } : {};
      return [r.id, { label: r.first && r.value !== null ? cellText(schemaOf(r.first), r.value) : "", tableId: r.tableId, table: r.table, ...marked, ...via }];
    }),
  );
}

/**
 * What a person reads these rows called (`rowLabels`), never by an id: one whose first field names another row as that row
 * is called (one step, as a row named so again is untitled), one whose first field holds files by their names, when its
 * reader may open them all (`runId`, as `attachmentsById` reads it).
 */
export async function namedRows(db: Db, caller: TableCaller, ids: string[], longest: number, runId?: string | null) {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : [];
  const labels = await rowLabels(db, caller, ids, longest);
  const via = Object.values(labels).flatMap((r) => (r.via ? [r.via] : []));
  const of = (type: "reference" | "attachment") => via.flatMap((v) => (v.type === type ? strings(v.value) : []));
  const [rows, files] = await Promise.all([rowLabels(db, caller, of("reference"), longest), attachmentsById(db, caller.workspaceId, of("attachment"), runId)]);
  const called = ({ type, value }: NonNullable<(typeof labels)[string]["via"]>) => {
    if (type === "reference") {
      const row = typeof value === "string" ? rows[value] : undefined;
      return row && !row.via ? row.label : "";
    }
    const ids = strings(value);
    return ids.every((id) => files[id])
      ? ids
          .map((id) => files[id]!.name)
          .join(", ")
          .slice(0, longest)
      : "";
  };
  return Object.fromEntries(Object.entries(labels).map(([id, r]) => [id, { ...r, label: r.via ? called(r.via) : r.label }]));
}

// What an agent reads when a value is of no form a field takes: a person's page reads the issue's key.
const AnyCell = z.union(
  [z.string().max(CELL_LIMITS["long-text"]), z.number(), z.boolean(), z.array(z.string().max(200)).max(CELL_LIMITS.attachments), z.null()],
  "a value is text, a number, true or false, a list of attachment ids, or null: a reference is one row's id as text, such as row_01JFZ3K8Q9V5X2N7M4B6C8D0EF, never an object",
);
// Keys: field ids here. An agent may give names (`platform/field-names.ts`), so as long as a name may be.
const Values = z.record(z.string().max(100), AnyCell).refine((v) => Object.keys(v).length <= MAX_FIELDS, `At most ${MAX_FIELDS} values`);

/** A page of a table's rows, how many match, and the table's fields, in their order. */
export async function listRows(db: Db, caller: TableCaller, input: { tableId: string; query?: RowQuery; offset: number; limit: number }) {
  const table = await requireTable(db, caller, input.tableId);
  const fields = (await db.select().from(fieldsTable).where(eq(fieldsTable.tableId, table.id)).orderBy(asc(fieldsTable.position))).map(schemaOf);
  const query = input.query ?? { filters: [], sort: [] };
  const problem = queryProblem(query, fields);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  const where = and(eq(rowsTable.tableId, table.id), whereOf(fields, query.filters));
  const [page, [total]] = await Promise.all([
    db
      .select()
      .from(rowsTable)
      .where(where)
      .orderBy(...orderOf(fields, query.sort))
      .limit(input.limit)
      .offset(input.offset),
    db.select({ n: count() }).from(rowsTable).where(where),
  ]);
  return { fields, rows: page.map(rowView), total: total!.n };
}

const list = readerProcedure
  .input(
    z.object({
      tableId: z.string(),
      query: RowQuery.optional(),
      offset: z.number().int().min(0).max(100_000).default(0),
      limit: z.number().int().min(1).max(MAX_PAGE).default(100),
    }),
  )
  .handler(async ({ input, context }) => {
    const { fields, rows, total } = await listRows(context.db, tableCaller(context), input);
    return {
      rows,
      total,
      attachments: await attachmentsOf(context.db, context.access.workspaceId, fields, rows),
      references: await referencesOf(context.db, tableCaller(context), fields, rows),
    };
  });

/** How long a summary may take before it is refused (`data.summary.tooSlow`). */
const SUMMARY_TIMEOUT_MS = 5000;
/** The most characters of a referenced row's name a group gives. */
const GROUP_LABEL = 200;

/** What each measure makes of the numbers `n`: exact, as decimal text; null when there are none. */
const MEASURES = {
  count: sql`count(*)::text`,
  sum: sql`trim_scale(sum(n))::text`,
  average: sql`trim_scale(round(avg(n), 10))::text`,
  min: sql`trim_scale(min(n))::text`,
  max: sql`trim_scale(max(n))::text`,
};

/** A row's group as text, null for the empty one: a choice's id, `true` or `false`, a row's id, or a period's first day. */
function groupKey(by: GroupBy, field: FieldSchema | undefined, timeZone: string): SQL {
  const firstDay = (day: SQL) => sql`to_char(date_trunc(${by.step}::text, ${day}), 'YYYY-MM-DD')`;
  if (!field) return firstDay(sql`${rowsTable.createdAt} at time zone ${timeZone}::text`);
  const text = cellAsText(field.id);
  if (field.type === "checkbox") return sql`${isChecked(field.id)}::text`;
  // A date as written, in no zone; anything else is empty, never an error.
  if (field.type === "date")
    return sql`case when ${text} ~ '^\\d{4}-\\d{2}-\\d{2}$' and pg_input_is_valid(${text}, 'timestamp') then ${firstDay(sql`(${text})::timestamp`)} end`;
  return sql`nullif(${text}, '')`;
}

/** Groups by their key, in the order they are shown: a choice's, a date's, checked first; a reference's stay as read, most rows first. */
function groupOrder(field: FieldSchema | undefined): (a: string, b: string) => number {
  if (field?.type === "reference") return () => 0;
  if (field?.type === "checkbox") return (a, b) => (a < b ? 1 : -1);
  if (field?.type === "single-select") {
    const place = new Map(field.choices.map((c, i) => [c.id, i]));
    return (a, b) => (place.get(a) ?? place.size) - (place.get(b) ?? place.size);
  }
  return (a, b) => (a < b ? -1 : 1);
}

/** One measure over every row the filters keep, and by group when asked. Every figure is a decimal string, never a number that rounds it. */
const summary = readerProcedure
  .input(
    z.object({
      tableId: z.string(),
      query: RowQuery.pick({ filters: true }).optional(),
      measure: Measure,
      groupBy: GroupBy.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const { db, access } = context;
    const table = await requireTable(db, tableCaller(context), input.tableId);
    const fields = await fieldSchemas(db, table.id);
    const filters = input.query?.filters ?? [];
    const { measure, groupBy } = input;
    const problem = summaryProblem(filters, measure, fields, groupBy);
    if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
    const grouped = groupBy && "fieldId" in groupBy ? fields.find((f) => f.id === groupBy.fieldId) : undefined;
    annotate({
      "dispand.table.id": table.id,
      "dispand.summary.measure": measure.op,
      "dispand.summary.grouping": groupBy ? (grouped?.type ?? "created-at") : "none",
      "dispand.summary.too_slow": false,
    });
    const [settings] = await db
      .select({ zone: workspaceSettings.budgetTimeZone })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, access.workspaceId));
    const n = measure.op === "count" ? sql`null::numeric` : cellAsNumeric(measure.fieldId);
    const key = groupBy ? groupKey(groupBy, grouped, settings?.zone ?? DEFAULT_TIME_ZONE) : sql`null::text`;
    // The whole and its groups in one pass. `offset 0` keeps each cell read once: a long row is read whole for each key.
    const read = sql`
      select ${groupBy ? sql`grouping(key) = 1` : sql`true`} as "whole", ${groupBy ? sql`key` : sql`null::text`} as "key",
        count(*)::int as "rows", ${MEASURES[measure.op]} as "value", coalesce(max(scale(trim_scale(n))), 0)::int as "decimals"
      from (select ${key} as key, ${n} as n from ${rowsTable} where ${eq(rowsTable.tableId, table.id)} and ${whereOf(fields, filters)} offset 0) cells
      group by grouping sets (${groupBy ? sql`(), (key)` : sql`()`})
      order by 1 desc, 3 desc, 2
      limit ${MAX_GROUPS + 2}`;
    type Read = { whole: boolean; key: string | null; rows: number; value: string | null; decimals: number };
    const [whole, ...found] = await db
      .transaction(async (tx) => {
        await tx.execute(sql`select set_config('statement_timeout', ${String(context.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS)}, true)`);
        return ((await tx.execute(read)) as unknown as { rows: Read[] }).rows;
      })
      .catch((err: unknown) => {
        // `query_canceled`: past the timeout.
        if (errorCode(err) !== "57014") throw err;
        annotate({ "dispand.summary.too_slow": true });
        throw new ORPCError("BAD_REQUEST", message("data.summary.tooSlow"));
      });
    const { value, decimals, rows } = whole!;
    annotate({ "dispand.summary.rows": rows });
    if (!groupBy) return { value, decimals, rows };
    const order = groupOrder(grouped);
    const groups = found
      .slice(0, MAX_GROUPS)
      .sort((a, b) => (a.key === null || b.key === null ? Number(a.key === null) - Number(b.key === null) : order(a.key, b.key)))
      .map((g) => {
        const label = grouped?.type === "single-select" ? grouped.choices.find((c) => c.id === g.key)?.label : undefined;
        return { key: g.key, ...(label === undefined ? {} : { label }), value: g.value, rows: g.rows };
      });
    return {
      value,
      decimals,
      rows,
      groups,
      truncated: found.length > MAX_GROUPS,
      // The groups' names when they are other tables' rows, apart as `rows.list` gives them: a Job gets only its own tables'.
      references: grouped
        ? await referencesOf(
            db,
            tableCaller(context),
            [grouped],
            groups.map((g) => ({ values: { [grouped.id]: g.key } })),
            GROUP_LABEL,
          )
        : {},
    };
  });

const get = readerProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await requireRow(context.db, tableCaller(context), input.id);
  const fields = (await context.db.select().from(fieldsTable).where(eq(fieldsTable.tableId, row.tableId)).orderBy(asc(fieldsTable.position))).map(schemaOf);
  const visible = fields
    .filter((f) => Object.hasOwn(row.values, f.id))
    .map((f) => {
      const choiceLabel = f.type === "single-select" ? f.choices.find((choice) => choice.id === row.values[f.id])?.label : undefined;
      return { id: f.id, name: f.name, type: f.type, ...(choiceLabel === undefined ? {} : { choiceLabel }) };
    });
  return {
    ...rowView(row),
    fields: visible,
    attachments: await attachmentsOf(context.db, context.access.workspaceId, fields, [row]),
    references: await referencesOf(context.db, tableCaller(context), fields, [row]),
  } satisfies RowDetails;
});

const create = memberProcedure.input(z.object({ tableId: z.string(), values: Values.optional() })).handler(async ({ input, context }) => {
  // The caller's table, as the other row procedures find it; the write then checks its workspace.
  await requireTable(context.db, tableCaller(context), input.tableId);
  const workspaceId = context.access.workspaceId;
  const row = written(
    await context.db.transaction(async (tx) => {
      const result = await writeRow(tx, {
        ownerId: context.actorId,
        workspaceId,
        tableId: input.tableId,
        values: input.values ?? {},
        actor: actorOf({ ownerId: context.actorId, job: context.job }),
      });
      if ("row" in result) await context.auditCall?.(tx, result.row.id);
      return result;
    }),
  );
  context.dataEvents.publish({ type: "rows", tableId: row.tableId, rowIds: [row.id] });
  return row;
});

/** Sets the given cells; the others stay as they are. */
const update = memberProcedure.input(z.object({ id: z.string(), values: Values })).handler(async ({ input, context }) => {
  const current = await requireRow(context.db, tableCaller(context), input.id);
  const workspaceId = context.access.workspaceId;
  const row = written(
    await context.db.transaction(async (tx) => {
      const result = await writeRow(tx, {
        ownerId: context.actorId,
        workspaceId,
        tableId: current.tableId,
        rowId: current.id,
        values: input.values,
        actor: actorOf({ ownerId: context.actorId, job: context.job }),
      });
      if ("row" in result) await context.auditCall?.(tx, result.row.id);
      return result;
    }),
  );
  context.dataEvents.publish({ type: "rows", tableId: row.tableId, rowIds: [row.id] });
  return row;
});

/**
 * Adds and removes files of one files cell, applied to the cell as stored, in one transaction that
 * holds the row: two changes made at once (two tabs) both land, and none drops the other's files.
 */
const editFiles = memberProcedure
  .input(
    z.object({
      id: z.string(),
      fieldId: z.string().max(64),
      add: z.array(z.string().max(200)).max(CELL_LIMITS.attachments),
      remove: z.array(z.string().max(200)).max(CELL_LIMITS.attachments),
    }),
  )
  .handler(async ({ input, context }) => {
    const current = await requireRow(context.db, tableCaller(context), input.id);
    const workspaceId = context.access.workspaceId;
    const row = written(
      await context.db.transaction(async (tx): Promise<Written> => {
        // The table first, then the row: the order a schema change takes them in.
        await tx.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.id, current.tableId)).for("share");
        const [field] = await tx
          .select()
          .from(fieldsTable)
          .where(and(eq(fieldsTable.id, input.fieldId), eq(fieldsTable.tableId, current.tableId)));
        if (field?.type !== "attachment") return { problem: say("data.row.notFiles") };
        const [locked] = await tx.select({ values: rowsTable.values }).from(rowsTable).where(eq(rowsTable.id, current.id)).for("update");
        if (!locked) return { problem: say("data.row.notFound"), notFound: true };
        const stored = locked.values[field.id];
        const gone = new Set(input.remove);
        const next = [...new Set([...(Array.isArray(stored) ? stored : []).filter((id) => !gone.has(id)), ...input.add])];
        return writeRow(tx, {
          ownerId: context.actorId,
          workspaceId,
          tableId: current.tableId,
          rowId: current.id,
          values: { [field.id]: next.length > 0 ? next : null },
          actor: actorOf({ ownerId: context.actorId, job: context.job }),
        });
      }),
    );
    context.dataEvents.publish({ type: "rows", tableId: row.tableId, rowIds: [row.id] });
    return row;
  });

/**
 * Empties the reference cells that name rows of `tableId` just deleted, all of a field's in one
 * statement, each an event of its row as `writeRow`'s are. Returns the rows changed, by table. `by`: who deletes, and whether they
 * may write a table (`callerReaches`); a referring table they may not refuses the whole delete with `outside`, naming nothing;
 * one that only managers open, only once a row of it names a deleted one, or marking a table would stop every such delete.
 */
export async function clearReferences(
  tx: Tx,
  ownerId: string,
  workspaceId: string,
  tableId: string,
  deletedIds: string[],
  by: { actor: EventActor; reaches: (table: TableMark) => Promise<boolean>; outside: () => Error },
): Promise<Map<string, string[]>> {
  const { actor, reaches, outside } = by;
  const changed = new Map<string, string[]>();
  if (deletedIds.length === 0) return changed;
  const referring = await tx
    .select({ field: fieldsTable, table: tableMark })
    .from(fieldsTable)
    .innerJoin(tablesTable, eq(tablesTable.id, fieldsTable.tableId))
    .where(and(eq(fieldsTable.referencesTableId, tableId), eq(tablesTable.workspaceId, workspaceId)));
  for (const { field, table: mark } of referring) {
    // The fields read here are the ones cleared: one added since the caller's check is checked too.
    const reached = await reaches(mark);
    if (!reached && inScope("all", mark)) throw outside();
    // The table first, then its rows: the order a schema change takes them in.
    const [table] = await tx
      .select({
        id: tablesTable.id,
        workspaceId: tablesTable.workspaceId,
        name: tablesTable.name,
        primitive: tablesTable.primitive,
        parentFieldId: tablesTable.parentFieldId,
        parentRequired: tablesTable.parentRequired,
      })
      .from(tablesTable)
      .where(eq(tablesTable.id, field.tableId))
      .for("share");
    const naming = and(eq(rowsTable.tableId, field.tableId), inArray(cellAsText(field.id), deletedIds));
    const hits = await tx
      .select({ id: rowsTable.id, was: sql<string>`${cellAsText(field.id)}` })
      .from(rowsTable)
      .where(naming)
      // Locked, and the condition checked again on the row as it is then: a cell repointed meanwhile is kept.
      // Not `update`, which waits on a write naming both this row and a deleted one, itself waiting on the delete.
      .for("no key update");
    if (hits.length > 0 && !reached) throw outside();
    // Children of a required parent keep it: the parent can't go while they exist.
    if (!table || hits.length === 0) continue;
    if (table.parentRequired && table.parentFieldId === field.id) {
      // The refusal undoes a Job's mark with the rest, so it names no table that would need it.
      if (actor.type === "job" && mark.managersOnly) throw new ORPCError("CONFLICT", message("data.table.referredByOther"));
      throw new ORPCError("CONFLICT", message("data.row.children", { count: hits.length, table: table.name }));
    }
    // The rows just locked, by the same condition: no other row can come to name one deleted here.
    await tx
      .update(rowsTable)
      .set({ values: sql`${rowsTable.values} || ${JSON.stringify({ [field.id]: null })}::jsonb`, updatedAt: sql`now()` })
      .where(naming);
    if (table.primitive)
      await recordEvents(
        tx,
        { ...writeOf({ ownerId, actor }, table), operation: "updated" },
        hits.map((hit) => ({ rowId: hit.id, changed: [field.id], before: { [field.id]: hit.was }, after: { [field.id]: null } })),
      );
    changed.set(field.tableId, [...(changed.get(field.tableId) ?? []), ...hits.map((hit) => hit.id)]);
  }
  return changed;
}

/** Deletes rows of one of the owner's tables: an id of another owner or table deletes nothing. */
const remove = memberProcedure.input(z.object({ ids: z.array(z.string()).min(1).max(MAX_PAGE) })).handler(async ({ input, context }) => {
  const ids = [...new Set(input.ids)];
  const found = await context.db
    .select({ id: rowsTable.id, table: tableMark })
    .from(rowsTable)
    .innerJoin(tablesTable, eq(tablesTable.id, rowsTable.tableId))
    .where(and(inArray(rowsTable.id, ids), eq(tablesTable.workspaceId, context.access.workspaceId)));
  const caller = tableCaller(context);
  const tableId = found[0]?.table.id;
  if (found.length !== ids.length || found.some((r) => r.table.id !== tableId) || !(await mayOpenTable(context.db, caller, found[0]?.table)))
    throw new ORPCError("NOT_FOUND", message("data.row.notFound"));
  const { deleted, cleared } = await context.db.transaction(async (tx) => {
    // One delete at a time in a workspace: two rows deleted at once, each naming the other, would wait on each other.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:rows-delete:${context.access.workspaceId}`}))`);
    // The table before its rows, as every writer and schema change takes them.
    const [table] = await tx
      .select({ id: tablesTable.id, workspaceId: tablesTable.workspaceId, name: tablesTable.name, primitive: tablesTable.primitive })
      .from(tablesTable)
      .where(eq(tablesTable.id, tableId!))
      .for("share");
    const deleted = await tx
      .delete(rowsTable)
      .where(and(inArray(rowsTable.id, ids), eq(rowsTable.tableId, tableId!)))
      .returning({ id: rowsTable.id, values: rowsTable.values });
    const actor = actorOf({ ownerId: context.actorId, job: context.job });
    // A primitive table's deleted rows are events, each with every field's last value.
    if (table?.primitive && deleted.length > 0) {
      const fieldIds = (
        await tx.select({ id: fieldsTable.id }).from(fieldsTable).where(eq(fieldsTable.tableId, tableId!)).orderBy(asc(fieldsTable.position))
      ).map((f) => f.id);
      await recordEvents(
        tx,
        { ...writeOf({ ownerId: context.actorId, actor }, table), operation: "deleted" },
        deleted.map((r) => ({ rowId: r.id, changed: fieldIds, before: Object.fromEntries(fieldIds.map((id) => [id, r.values[id] ?? null])), after: {} })),
      );
    }
    // A page is refused as `pages.use` refuses it; a Job, as a table it can't reach (`platform/call.ts`).
    const outside = () =>
      context.pageTables ? new ORPCError("FORBIDDEN", message("pages.notAllowed")) : new ORPCError("NOT_FOUND", message("data.row.notFound"));
    const cleared = await clearReferences(
      tx,
      context.actorId,
      table?.workspaceId ?? "",
      tableId!,
      deleted.map((r) => r.id),
      { actor, reaches: (table) => callerReaches(tx, context, caller, table), outside },
    );
    await context.auditCall?.(tx, undefined, { items: deleted.length });
    return { deleted, cleared };
  });
  if (deleted.length > 0) context.dataEvents.publish({ type: "rows", tableId: tableId!, rowIds: deleted.map((r) => r.id) });
  for (const [otherTable, rowIds] of cleared) context.dataEvents.publish({ type: "rows", tableId: otherTable, rowIds });
});

/** Every change of these tables (the owner's), as it is published. */
const stream = readerProcedure.input(z.object({ tableIds: z.array(z.string()).min(1).max(20) })).handler(async function* ({ input, context, signal }) {
  const ids = [...new Set(input.tableIds)];
  // Subscribed before anything waits, so no change made once the stream is read is missed;
  // nothing is yielded unless every table is the owner's.
  const events = context.dataEvents.subscribe(ids, signal);
  const { organizationId, workspaceId } = context.access;
  const notFound = () => new ORPCError("NOT_FOUND", message("data.table.notFound"));
  // Before every event, the person's role there, and whether they may open these tables, read again: removed or not, the stream ends.
  const refuseHidden = async () => {
    if ((await hiddenTables(context.db, tableCaller(context), ids)).size > 0) throw notFound();
  };
  const admit = async () => {
    if (!context.job && !(await authorizeReading(context.db, context.actorId, organizationId, workspaceId)))
      throw new ORPCError("FORBIDDEN", message("workspace.membershipNotFound"));
    return { organizationId, workspaceId };
  };
  try {
    await inStreamScope({ ...context, ownerId: context.actorId }, admit, async () => {
      const [mine] = await context.db
        .select({ n: count() })
        .from(tablesTable)
        .where(and(inArray(tablesTable.id, ids), eq(tablesTable.workspaceId, workspaceId)));
      if (mine!.n !== ids.length) throw notFound();
      await refuseHidden();
    });
    const readmit = () => inStreamScope({ ...context, ownerId: context.actorId }, admit, refuseHidden);
    for (;;) {
      const next = await untilRefused(context, () => organizationId, readmit, events.next());
      if (next.done) break;
      await readmit();
      yield next.value;
    }
  } finally {
    await events.return?.();
  }
});

/** Rows inserted by one statement of an import. */
const IMPORT_CHUNK = 500;

/**
 * A person's CSV or Excel file into a table: with `dryRun`, what it would add (the file's columns, its sheets, the map
 * used, how many rows, the cells that can't be read, the formulas with no saved value and the triggers a new row starts); without,
 * every row at once or none. The rows record no event unless `startJobs`, so no trigger sees them.
 * Without a `map`, columns go to the fields of the same name; without a `sheet`, a workbook's first with a value is read.
 */
/** A workbook's sheet, by its name: Excel gives one at most 31 characters. */
const SheetName = z.string().max(31).optional();
const ImportOptions = z.object({
  tableId: z.string().max(64),
  sheet: SheetName,
  map: ColumnMap.optional(),
  dryRun: z.boolean(),
  startJobs: z.boolean().default(false),
});
type ImportContext = Pick<InitialContext, "db" | "job" | "dataEvents" | "auditCall" | "pageTables"> & { actorId: string; access: { workspaceId: string } };

/** A file's bytes as a workbook's sheet or as CSV, which they are by their first ones, or the problem that stops it. */
async function parseFile(bytes: Uint8Array, sheet: string | undefined): Promise<CsvFile> {
  const file = isOffice(bytes) ? await readXlsx(bytes, sheet) : readCsv(bytes);
  if ("problem" in file) throw new ORPCError("BAD_REQUEST", message(file.problem.key, file.problem.values));
  return file;
}

/** A person's file, read only once its size is known to be within the limit. */
async function uploaded(file: File, sheet: string | undefined): Promise<CsvFile> {
  if (file.size > MAX_FILE_BYTES) throw new ORPCError("BAD_REQUEST", message("data.import.tooLarge"));
  return parseFile(new Uint8Array(await file.arrayBuffer()), sheet);
}

/** Maps the file's columns onto the table's fields, says what it would add and, unless a dry run, adds every row, in `tx`. */
async function importInto(tx: Tx, context: ImportContext, tableId: string, file: CsvFile, input: { map?: ColumnMap; dryRun: boolean; startJobs: boolean }) {
  const workspaceId = context.access.workspaceId;
  // Held like any row write: a schema change finishes first, and none starts meanwhile.
  const [table] = await tx
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, tableId), eq(tablesTable.workspaceId, workspaceId)))
    .for("share");
  // One only managers open, or a Job's agent doesn't work on, is one that isn't there.
  if (!table || !(await callerReaches(tx, context, tableCaller(context), table))) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  const fields = (await tx.select().from(fieldsTable).where(eq(fieldsTable.tableId, table.id)).orderBy(asc(fieldsTable.position))).map(schemaOf);
  // A link can't be filled from a file yet, so neither can a required parent.
  if (table.parentRequired && table.parentFieldId) {
    const parent = fields.find((f) => f.id === table.parentFieldId);
    throw new ORPCError("BAD_REQUEST", message("data.import.parentRequired", { field: parent?.name ?? "" }));
  }
  const map = input.map ?? guessMap(file.header, fields);
  const problem = mapProblem(map, file.header, fields);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  const { values, unreadable } = rowsOf(file, map, fields);
  const triggers = table.primitive
    ? (
        await tx
          .select({ name: recordedNameSql })
          .from(triggersTable)
          .where(
            and(
              eq(triggersTable.enabled, true),
              sql`${triggersTable.config}->>'kind' = 'primitive' and ${triggersTable.config}->>'tableId' = ${table.id} and ${triggersTable.config}->'operations' ? 'created'`,
            ),
          )
      ).map((t) => t.name)
    : [];
  const preview = {
    header: file.header,
    separator: file.separator,
    sheets: file.sheets ?? [],
    sheet: file.sheet ?? null,
    map,
    rows: values.length,
    unreadable,
    emptyFormulas: (file.emptyFormulas ?? []).filter((e) => map[e.column]!.fieldId !== null),
    triggers,
  };
  if (input.dryRun) return { ...preview, rowIds: [] as string[] };
  const actor = actorOf({ ownerId: context.actorId, job: context.job });
  // Every row has the transaction's time: ids that grow keep the file's order (rows sort by time, then id).
  const nextId = monotonicFactory();
  const rowIds: string[] = [];
  for (let i = 0; i < values.length; i += IMPORT_CHUNK) {
    const inserted = await tx
      .insert(rowsTable)
      .values(values.slice(i, i + IMPORT_CHUNK).map((v) => ({ id: `row_${nextId()}`, ownerId: context.actorId, tableId: table.id, values: v })))
      .returning({ id: rowsTable.id });
    rowIds.push(...inserted.map((r) => r.id));
  }
  const startJobs = input.startJobs && table.primitive;
  if (startJobs) {
    await recordEvents(
      tx,
      { ownerId: context.actorId, workspaceId, tableId: table.id, tableName: table.name, operation: "created", actor },
      rowIds.map((rowId, i) => {
        const set = Object.entries(values[i]!);
        return { rowId, changed: set.map(([id]) => id), before: {}, after: Object.fromEntries(set) };
      }),
    );
  }
  await recordAudit(tx, {
    ...calledBy(context),
    action: "table.imported",
    resource: { type: "table", id: table.id },
    details: {
      tableId: table.id,
      tableName: table.name,
      items: rowIds.length,
      fields: map.filter((m) => m.fieldId !== null).length,
      events: startJobs ? rowIds.length : 0,
      format: file.separator === null ? "xlsx" : "csv",
    },
  });
  counts.counter("dispand.rows.imported").add(rowIds.length);
  return { ...preview, rowIds };
}

/** A person's CSV or Excel file: it travels with the call, which an agent can't make (`rows.importFile` is theirs). */
const importRows = memberProcedure
  .use(notJob)
  .input(ImportOptions.extend({ file: z.file() }))
  .handler(async ({ input, context }) => importOne(context, input, await uploaded(input.file, input.sheet)));

/**
 * A Job's import: a CSV or Excel file it may read (`readableFiles`, the right `files_read` has), named by its attachment id.
 * Any other file, and a person's call, get the same answer as an id that names nothing. The size first, as stored.
 */
const importFile = memberProcedure.input(ImportOptions.extend({ attachmentId: z.string().min(1).max(64) })).handler(async ({ input, context }) => {
  const job = context.job;
  const rights = job ? await rightsOf(context.db, job) : null;
  const [readable] = job && rights ? await readableFiles(context.db, job, rights, [input.attachmentId]) : [];
  if (!job || !readable) throw new ORPCError("NOT_FOUND", message("data.import.noFile"));
  if (readable.size > MAX_FILE_BYTES) throw new ORPCError("BAD_REQUEST", message("data.import.tooLarge"));
  const bytes = (await attachmentBytes(context.db, context.files, job.workspaceId, [readable.id])).get(readable.id);
  if (!bytes) throw new ORPCError("NOT_FOUND", message("data.import.noFile"));
  return importOne(context, input, await parseFile(bytes, input.sheet));
});

/** Into an existing table, every row or none, recorded as the platform call it is when a Job makes it. */
async function importOne(context: ImportContext, input: z.output<typeof ImportOptions>, file: CsvFile) {
  const result = await context.db.transaction(async (tx) => {
    const imported = await importInto(tx, context, input.tableId, file, input);
    // How many rows it added, none for a dry run: what a Job did and its "Done when" count only those.
    await context.auditCall?.(tx, input.tableId, { items: imported.rowIds.length });
    return imported;
  });
  if (!input.dryRun) publish(context.dataEvents, input.tableId, result.rowIds);
  const { rowIds, ...preview } = result;
  return { ...preview, added: rowIds.length };
}

/**
 * A person's CSV or Excel file as a new table, for a first table to start from: one text field per column of its header,
 * named after it, then every row, or nothing at all. With `dryRun`, only what the file is: its header, its sheets and its formulas with no saved value, or why it can't be read. A table made so has no trigger yet: its rows start no Job.
 */
const importNew = memberProcedure
  .use(notJob)
  .input(z.object({ name: StorableText(100).trim().min(1), file: z.file(), sheet: SheetName, dryRun: z.boolean().default(false) }))
  .handler(async ({ input, context }) => {
    const file = await uploaded(input.file, input.sheet);
    const read = { header: file.header, sheets: file.sheets ?? [], sheet: file.sheet ?? null, emptyFormulas: file.emptyFormulas ?? [] };
    if (input.dryRun) return { tableId: null, added: 0, ...read };
    const result = await context.db
      .transaction(async (tx) => {
        const [table] = await tx
          .insert(tablesTable)
          .values({ id: newId("tbl"), ownerId: context.actorId, workspaceId: context.access.workspaceId, name: input.name })
          .returning({ id: tablesTable.id });
        // Column n fills field n: a header's empty or repeated names don't match by name.
        const fields = fieldNames(file.header).map((name, position) => ({
          id: newId("fld"),
          ownerId: context.actorId,
          tableId: table!.id,
          name,
          type: "text" as const,
          position,
        }));
        await tx.insert(fieldsTable).values(fields);
        const map = fields.map((f) => ({ fieldId: f.id }));
        // No preview here: a cell a text field can't hold refuses the whole file rather than being left out unseen.
        const [first] = (await importInto(tx, context, table!.id, file, { map, dryRun: true, startJobs: false })).unreadable;
        if (first)
          throw new ORPCError(
            "BAD_REQUEST",
            message("data.import.unreadableNew", { column: fields[first.column]!.name, count: first.count, row: first.firstRow }),
          );
        return { tableId: table!.id, ...(await importInto(tx, context, table!.id, file, { map, dryRun: false, startJobs: false })) };
      })
      .catch((err: unknown) => {
        if (uniqueConstraint(err) !== null) throw new ORPCError("CONFLICT", message("data.table.nameTaken", { name: input.name }));
        throw err;
      });
    publish(context.dataEvents, result.tableId, result.rowIds);
    return { tableId: result.tableId, added: result.rowIds.length, ...read };
  });

export const rows = { list, summary, get, create, update, editFiles, delete: remove, stream, import: importRows, importFile, importNew };
