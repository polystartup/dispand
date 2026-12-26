import { ORPCError } from "@orpc/server";
import { and, asc, count, eq, inArray, isNull, type SQL, sql, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  agentTables,
  attachments,
  fields as fieldsTable,
  rows as rowsTable,
  runs,
  tables as tablesTable,
  triggers,
  workflows,
  workflowVersions,
} from "../db/schema.ts";

import { beforeRemoval } from "../agents/audit.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { newId } from "../ids.ts";
import { type MessageKey, message } from "../messages/index.ts";
import { managerProcedure, memberProcedure, readerProcedure } from "../rpc/context.ts";
import { recordedAgentNameSql, recordedNameSql, triggerReader } from "../triggers/access.ts";
import { tableIdsOf, type TableSchema } from "../workflows/data-steps.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { StorableText } from "../workflows/model.ts";
import type { DataEvent } from "./events.ts";
import { inMessage, returnAttachments } from "./files.ts";
import { holdPlugin, recordCreated } from "../plugins/created.ts";
import { refuseOwnDelete } from "../plugins/overrides.ts";
import { callerReaches, joinCreatedTable } from "../platform/rights.ts";
import { refuseNaming, usesOf } from "./managers-only.ts";
import { mayOpenTable, openTables, type TableCaller, tableCaller, tableMark, tellTables } from "./table-access.ts";
import { type Cell, Choice, convertCells, FIELD_TYPES, type FieldSchema, type FieldType, MAX_CHOICES } from "./fields.ts";
import { uniqueConstraint } from "../db/unique.ts";
import { manages } from "../workspace/authorize.ts";

// Tables and their fields. Every schema change locks the table's row `FOR UPDATE` first, so
// changes to one table run one at a time, and a row write (which takes it `FOR SHARE`) waits for
// them and then sees the new fields.

export const MAX_FIELDS = 200;

const Name = StorableText(100).trim().min(1);
const Choices = z
  .array(Choice)
  .max(MAX_CHOICES)
  .superRefine((choices, ctx) => {
    const ids = new Set(choices.map((c) => c.id));
    const labels = new Set(choices.map((c) => c.label.toLowerCase()));
    if (ids.size < choices.length || labels.size < choices.length)
      ctx.addIssue({ code: "custom", message: "validation.choicesDifferent" satisfies MessageKey });
  });

type FieldRow = typeof fieldsTable.$inferSelect;

/** `referencesTableId`: a reference field's table, null for any other field. */
export type FieldView = { id: string; tableId: string; name: string; type: FieldType; choices: Choice[]; position: number; referencesTableId: string | null };
/** `parent`: a primitive table's parent table, the reference field that names its rows, and whether every row must. */
export type TableView = {
  id: string;
  name: string;
  fields: FieldView[];
  primitive: boolean;
  parent: { tableId: string; fieldId: string; required: boolean } | null;
  /** Whether only those who manage the workspace open it. */
  managersOnly: boolean;
};

function fieldView(f: FieldRow): FieldView {
  const { id, tableId, name, type, choices, position, referencesTableId } = f;
  return { id, tableId, name, type, choices, position, referencesTableId };
}

const schemaOf = (f: FieldRow): FieldSchema => ({ id: f.id, name: f.name, type: f.type, choices: f.choices, referencesTableId: f.referencesTableId });

/** A unique index refused the name: a CONFLICT naming it. Anything else goes on. */
function nameTaken(key: "data.table.nameTaken" | "data.field.nameTaken", name: string) {
  return (err: unknown): never => {
    if (uniqueConstraint(err) !== null) throw new ORPCError("CONFLICT", message(key, { name }));
    throw err;
  };
}

/** The table, locked: one the caller may not open is as if it weren't there. */
async function lockTable(tx: Tx, caller: TableCaller, id: string, mode: "update" | "key share" = "update") {
  const [table] = await tx
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, id), eq(tablesTable.workspaceId, caller.workspaceId)))
    .for(mode);
  if (!table || !(await mayOpenTable(tx, caller, table))) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return table;
}

/** The table a field will name, key-shared. Naming one that only managers open is a manager's act. */
async function lockNamed(tx: Tx, context: Parameters<typeof refuseNaming>[1], id: string) {
  const [table] = await tx
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, id), eq(tablesTable.workspaceId, context.access.workspaceId)))
    .for("key share");
  if (!table) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  await refuseNaming(tx, context, [table.id], "data.field.managersOnlyLink");
  return table;
}

/**
 * Locks the table for a schema change and key-shares `named`, the table one of its fields will name: kept from
 * being deleted or changed, still open to row writes. By id, as every path holding several tables takes them.
 */
async function lockNaming(tx: Tx, context: Parameters<typeof refuseNaming>[1], id: string, named: string) {
  const caller = tableCaller(context);
  if (named < id) {
    const other = await lockNamed(tx, context, named);
    return { table: await lockTable(tx, caller, id), named: other };
  }
  const table = await lockTable(tx, caller, id);
  return { table, named: await lockNamed(tx, context, named) };
}

/** Locks the field's table, then reads the field again (it may have gone meanwhile). */
async function lockField(tx: Tx, caller: TableCaller, id: string, mode: "update" | "key share" = "update") {
  // A field is its table's: the table's workspace decides.
  const mine = eq(fieldsTable.id, id);
  const [found] = await tx
    .select({ tableId: fieldsTable.tableId, table: tableMark })
    .from(fieldsTable)
    .innerJoin(tablesTable, eq(tablesTable.id, fieldsTable.tableId))
    .where(and(mine, eq(tablesTable.workspaceId, caller.workspaceId)));
  // Of a table the caller may not open, or of another workspace's: as a field that isn't there.
  if (!(await mayOpenTable(tx, caller, found?.table))) throw new ORPCError("NOT_FOUND", message("data.field.notFound"));
  await lockTable(tx, caller, found!.tableId, mode);
  const [field] = await tx.select().from(fieldsTable).where(mine);
  if (!field) throw new ORPCError("NOT_FOUND", message("data.field.notFound"));
  return field;
}

const fieldsOf = (tx: Tx | Db, tableId: string) =>
  tx.select().from(fieldsTable).where(eq(fieldsTable.tableId, tableId)).orderBy(asc(fieldsTable.position), asc(fieldsTable.id));

const touch = (tx: Tx, tableId: string) =>
  tx
    .update(tablesTable)
    .set({ updatedAt: sql`now()` })
    .where(eq(tablesTable.id, tableId));

async function tableView(tx: Tx | Db, table: typeof tablesTable.$inferSelect): Promise<TableView> {
  const fields = (await fieldsOf(tx, table.id)).map(fieldView);
  const parentField = fields.find((f) => f.id === table.parentFieldId);
  return {
    id: table.id,
    name: table.name,
    fields,
    primitive: table.primitive,
    parent: parentField?.referencesTableId ? { tableId: parentField.referencesTableId, fieldId: parentField.id, required: table.parentRequired } : null,
    managersOnly: table.managersOnly,
  };
}

/** The workspace's tables among `ids`, with their fields in order, as the workflow model sees them. */
export async function loadTableSchemas(db: Db | Tx, workspaceId: string, ids: string[]): Promise<TableSchema[]> {
  if (ids.length === 0) return [];
  const found = await db
    .select({ id: tablesTable.id, name: tablesTable.name })
    .from(tablesTable)
    .where(and(eq(tablesTable.workspaceId, workspaceId), inArray(tablesTable.id, ids)));
  return Promise.all(found.map(async (t) => ({ ...t, fields: (await fieldsOf(db, t.id)).map(schemaOf) })));
}

/** Whether a workflow's current version, or the version of a run still going, has a data step on the table. */
export async function tableInUse(db: Db | Tx, workspaceId: string, tableId: string): Promise<boolean> {
  const current = await db
    .select({ def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt)));
  const running = await db
    .select({ def: workflowVersions.def })
    .from(runs)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, runs.workflowId), eq(workflowVersions.version, runs.version)))
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ["running", "waiting"])));
  return [...current, ...running].some(({ def }) => tableIdsOf(def).includes(tableId));
}

/**
 * The workflows a field's removal stops: those whose current version, or the version of a run
 * still going, has a data step on its table naming the field. By name, each once.
 */
export async function workflowsUsingField(db: Db | Tx, workspaceId: string, tableId: string, fieldId: string): Promise<string[]> {
  const current = await db
    .select({ name: workflows.name, def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt)));
  const running = await db
    .select({ name: workflows.name, def: workflowVersions.def })
    .from(runs)
    .innerJoin(workflows, eq(workflows.id, runs.workflowId))
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, runs.workflowId), eq(workflowVersions.version, runs.version)))
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ["running", "waiting"])));
  // A data step on the table that writes the field, or filters on it.
  const names = (step: { inputs?: { fieldId: string }[]; filters?: { fieldId: string }[] }) =>
    [...(step.inputs ?? []), ...(step.filters ?? [])].some((r) => r.fieldId === fieldId);
  const uses = (def: WorkflowDef) => def.steps.some((step) => step.type === "data" && step.tableId === tableId && names(step));
  return [...new Set([...current, ...running].filter((w) => uses(w.def)).map((w) => w.name))].sort();
}

export function publish(events: { publish(event: DataEvent): void }, tableId: string, rowIds: string[] = []) {
  if (rowIds.length > 0) events.publish({ type: "rows", tableId, rowIds });
  events.publish({ type: "schema", tableId });
}

const create = memberProcedure.input(z.object({ name: Name })).handler(async ({ input, context }) => {
  const workspaceId = context.access.workspaceId;
  const table = await context.db
    .transaction(async (tx) => {
      if (context.pluginRecord) await holdPlugin(tx, context.pluginRecord.pluginId);
      const element = context.pluginElement;
      const [table] = await tx
        .insert(tablesTable)
        .values({
          id: newId("tbl"),
          ownerId: context.actorId,
          workspaceId,
          name: input.name,
          ...(element ? { pluginId: element.pluginId, pluginComponent: element.component, definition: element.definition ?? null } : {}),
        })
        .returning();
      await tx.insert(fieldsTable).values({ id: newId("fld"), ownerId: context.actorId, tableId: table!.id, name: "Name", type: "text", position: 0 });
      // Made by a Job: the table joins its rights in the same transaction, or isn't made.
      if (context.job) await joinCreatedTable(tx, context.job, table!.id);
      if (context.pluginRecord) await recordCreated(tx, context.pluginRecord.pluginId, "table", table!.id, context.pluginRecord.from);
      const view = await tableView(tx, table!);
      await context.auditCall?.(tx, view.id);
      return view;
    })
    .catch(nameTaken("data.table.nameTaken", input.name));
  publish(context.dataEvents, table.id);
  return table;
});

/** The workspace's tables the caller opens, by name: one only managers open is told to a Job's run first (`tellTables`). */
export async function listTables(db: Db, caller: TableCaller) {
  const listed = await db
    .select({
      id: tablesTable.id,
      name: tablesTable.name,
      managersOnly: tableMark.managersOnly,
      primitive: tablesTable.primitive,
      // The plugin it is a table of: listed as `<plugin>/<name>`.
      plugin: sql<{
        id: string;
        name: string;
      } | null>`(select jsonb_build_object('id', p.id, 'name', p.name) from "plugins" p where p.id = "tables"."plugin_id")`,
      rowCount: sql<number>`(select count(*) from "rows" where "rows"."table_id" = "tables"."id")::int`,
      updatedAt: tablesTable.updatedAt,
    })
    .from(tablesTable)
    .where(and(eq(tablesTable.workspaceId, caller.workspaceId), await openTables(db, caller)))
    .orderBy(sql`lower(${tablesTable.name})`, asc(tablesTable.id));
  await tellTables(db, caller, listed);
  return listed;
}

const list = readerProcedure.handler(({ context }) => listTables(context.db, tableCaller(context)));

const get = readerProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const [table] = await context.db
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, input.id), eq(tablesTable.workspaceId, context.access.workspaceId)));
  if (!table || !(await mayOpenTable(context.db, tableCaller(context), table))) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return tableView(context.db, table);
});

const rename = memberProcedure.input(z.object({ id: z.string(), name: Name })).handler(async ({ input, context }) => {
  const table = await context.db
    .transaction(async (tx) => {
      await lockTable(tx, tableCaller(context), input.id);
      const [table] = await tx
        .update(tablesTable)
        .set({ name: input.name, updatedAt: sql`now()` })
        .where(eq(tablesTable.id, input.id))
        .returning();
      const view = await tableView(tx, table!);
      await context.auditCall?.(tx, view.id);
      return view;
    })
    .catch(nameTaken("data.table.nameTaken", input.name));
  publish(context.dataEvents, table.id);
  return table;
});

/** Triggers as a refusal names them, each with its agent: the web app lists them per agent, and two may share a name. */
export const namedTriggers = (list: { name: string; agent: string | null }[]) => ({
  count: list.length,
  triggers: list.map((t) => (t.agent === null ? t.name : `${t.name} (${t.agent})`)).join(", "),
});

/** The triggers that are on and match `where`, each with its agent's name; of a private one, neither (`recordedName`). */
const triggersOn = (tx: Tx, where: SQL) =>
  tx
    .select({ name: recordedNameSql, agent: sql<string | null>`case when ${triggers.access} = 'workspace' then ${recordedAgentNameSql} end` })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.enabled, true), where))
    .orderBy(asc(triggers.createdAt), asc(triggers.id));

/**
 * Refuses deleting these tables, or turning off their row events, while a trigger that is on watches one: it would stay on
 * and start nothing. Called under the tables' locks by every path that does either, but a whole workspace's deletion.
 */
export async function refuseIfTablesWatched(tx: Tx, tableIds: string[]) {
  const watched = await tx.select({ id: tablesTable.id, name: tablesTable.name }).from(tablesTable).where(inArray(tablesTable.id, tableIds));
  for (const { id, name } of watched) {
    const watching = await triggersOn(tx, and(eq(triggers.kind, "primitive"), sql`${triggers.config} ->> 'tableId' = ${id}`)!);
    if (watching.length > 0) throw new ORPCError("CONFLICT", message("data.table.watched", { ...namedTriggers(watching), table: name }));
  }
}

/** Deletes the table, its fields and rows; refused while a workflow uses it or a trigger that is on watches it. */
const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    await lockTable(tx, tableCaller(context), input.id);
    const [own] = await tx.select({ pluginId: tablesTable.pluginId }).from(tablesTable).where(eq(tablesTable.id, input.id));
    await refuseOwnDelete(tx, own?.pluginId ?? null);
    if (await tableInUse(tx, context.access.workspaceId, input.id)) throw new ORPCError("CONFLICT", message("data.table.usedByWorkflow"));
    await refuseIfTablesWatched(tx, [input.id]);
    // A reference field of another table names its rows: that field goes first.
    const [referring] = await tx
      .select({ field: fieldsTable.name, table: tablesTable.name, mark: tableMark })
      .from(fieldsTable)
      .innerJoin(tablesTable, eq(tablesTable.id, fieldsTable.tableId))
      .where(and(eq(fieldsTable.referencesTableId, input.id), ne(fieldsTable.tableId, input.id)))
      .limit(1);
    if (referring) {
      // Named only to a caller who may reach that table: anyone else, a page and a Job included, learns no name of it. Nor does a
      // Job of one only managers open: the refusal undoes its mark with the rest.
      if ((context.job && referring.mark.managersOnly) || !(await callerReaches(tx, context, tableCaller(context), referring.mark)))
        throw new ORPCError("CONFLICT", message("data.table.referredByOther"));
      throw new ORPCError("CONFLICT", message("data.table.referredBy", { field: referring.field, table: referring.table }));
    }
    // The agents' rows naming it first, as a plugin's removal takes them (its agents' deletion), before the delete's
    // cascade reaches its files' organization row. No agent is locked.
    const recordLoss = await beforeRemoval(tx, { tables: [input.id] });
    await tx.delete(agentTables).where(eq(agentTables.tableId, input.id));
    await returnAttachments(tx, [input.id]);
    await tx.delete(tablesTable).where(eq(tablesTable.id, input.id));
    await recordLoss(calledBy(context));
    await context.auditCall?.(tx);
  });
  publish(context.dataEvents, input.id);
});

/** `base`, or `base (2)`, `base (3)`… : the first not in `taken` (lower case), at most 100 characters. */
export function unusedName(base: string, taken: Set<string>): string {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "" : ` (${i})`;
    // Cut by code points, never through a surrogate pair.
    const name = `${[...base]
      .slice(0, 100 - suffix.length)
      .join("")
      .slice(0, 100 - suffix.length)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd()}${suffix}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/**
 * Makes a table primitive or not, and sets its parent: the table's reference field naming the
 * parent table (created, named after it, when the table has none), and whether every row must
 * name one. Left out, `parent` stays as it is; null removes it. Only a primitive table has a
 * parent; a required one can't be set while rows lack it.
 */
const setPrimitive = memberProcedure
  .input(
    z.object({
      id: z.string(),
      primitive: z.boolean(),
      parent: z
        .object({ tableId: z.string().max(64), required: z.boolean() })
        .nullable()
        .optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (!input.primitive && input.parent) throw new ORPCError("BAD_REQUEST", message("data.table.parentNeedsPrimitive"));
    if (input.parent?.tableId === input.id) throw new ORPCError("BAD_REQUEST", message("data.table.ownParent"));
    const view = await context.db.transaction(async (tx) => {
      const locked = input.parent
        ? await lockNaming(tx, context, input.id, input.parent.tableId)
        : { table: await lockTable(tx, tableCaller(context), input.id), named: null };
      const table = locked.table;
      if (!input.primitive) await refuseIfTablesWatched(tx, [table.id]);
      // Left out, the parent stays while the table is primitive; only null removes it.
      const kept = input.primitive && input.parent === undefined;
      let parentFieldId = kept ? table.parentFieldId : null;
      if (input.parent) {
        const parentTable = locked.named!;
        const fields = await fieldsOf(tx, table.id);
        // The parent field it has if it still names that table, else a reference field that does.
        const names = (f: FieldRow) => f.type === "reference" && f.referencesTableId === parentTable.id;
        const existing = fields.find((f) => f.id === table.parentFieldId && names(f)) ?? fields.find(names);
        if (existing) parentFieldId = existing.id;
        else {
          if (fields.length >= MAX_FIELDS) throw new ORPCError("BAD_REQUEST", message("data.table.fieldLimit", { max: MAX_FIELDS }));
          const name = unusedName(parentTable.name, new Set(fields.map((f) => f.name.toLowerCase())));
          const [field] = await tx
            .insert(fieldsTable)
            .values({
              id: newId("fld"),
              ownerId: context.actorId,
              tableId: table.id,
              name,
              type: "reference",
              choices: [],
              position: fields.length,
              referencesTableId: parentTable.id,
            })
            .returning();
          parentFieldId = field!.id;
        }
        if (input.parent.required) {
          const [missing] = await tx
            .select({ n: count() })
            .from(rowsTable)
            .where(and(eq(rowsTable.tableId, table.id), sql`coalesce(${rowsTable.values} -> ${parentFieldId}::text, 'null'::jsonb) = 'null'::jsonb`));
          if (missing!.n > 0) throw new ORPCError("BAD_REQUEST", message("data.table.parentRowsMissing", { count: missing!.n, parent: parentTable.name }));
        }
      }
      const [updated] = await tx
        .update(tablesTable)
        .set({
          primitive: input.primitive,
          parentFieldId,
          parentRequired: kept ? table.parentRequired : (input.parent?.required ?? false),
          updatedAt: sql`now()`,
        })
        .where(eq(tablesTable.id, table.id))
        .returning();
      const view = await tableView(tx, updated!);
      await context.auditCall?.(tx, view.id);
      return view;
    });
    publish(context.dataEvents, view.id);
    return view;
  });

/**
 * Makes a table one that only those who manage the workspace open, or every member's again. What names it already stays,
 * and is answered (`uses`), a manager's to change from then on (`data/managers-only.ts`);
 * whoever has it open and doesn't manage the workspace loses it at the next change (`rows.stream`).
 */
const setManagersOnly = managerProcedure.input(z.object({ id: z.string(), managersOnly: z.boolean() })).handler(async ({ input, context }) => {
  const { id, managersOnly } = input;
  const view = await context.db.transaction(async (tx) => {
    // Their role again, in the transaction that writes.
    if (!(await manages(tx, context.access.workspaceId, context.actorId))) throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    const table = await lockTable(tx, tableCaller(context), id);
    const uses = await usesOf({ ...triggerReader(context), db: tx }, context.access.workspaceId, id);
    if (table.managersOnly === managersOnly) return { ...(await tableView(tx, table)), uses };
    const [updated] = await tx
      .update(tablesTable)
      .set({ managersOnly, updatedAt: sql`now()` })
      .where(eq(tablesTable.id, id))
      .returning();
    await recordAudit(tx, { ...calledBy(context), action: "table.updated", resource: { type: "table", id }, details: { managersOnly } });
    return { ...(await tableView(tx, updated!)), uses };
  });
  publish(context.dataEvents, id);
  return view;
});

/** What names a table now, for the manager who is about to make it managers only: the same answer `setManagersOnly` gives afterwards. */
const uses = managerProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const [table] = await context.db
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, input.id), eq(tablesTable.workspaceId, context.access.workspaceId)));
  if (!table || !(await mayOpenTable(context.db, tableCaller(context), table))) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return usesOf(triggerReader(context), context.access.workspaceId, input.id);
});

export const tables = { create, list, get, rename, delete: remove, setPrimitive, setManagersOnly, uses };

/** `fields.create`'s input, which a plugin's primitive definitions take with names in place of ids. */
export const FieldInput = z.object({
  tableId: z.string(),
  name: Name,
  type: z.enum(FIELD_TYPES),
  choices: Choices.optional(),
  /** For a reference field: the table whose rows it names. */
  referencesTableId: z.string().max(64).optional(),
});

const createField = memberProcedure.input(FieldInput).handler(async ({ input, context }) => {
  const choices = input.choices ?? [];
  if (choices.length > 0 && input.type !== "single-select") throw new ORPCError("BAD_REQUEST", message("data.field.choicesOnlySelect"));
  if ((input.type === "reference") !== (input.referencesTableId !== undefined)) {
    throw new ORPCError("BAD_REQUEST", message("data.field.referenceOnly"));
  }
  const field = await context.db
    .transaction(async (tx) => {
      if (context.pluginRecord) await holdPlugin(tx, context.pluginRecord.pluginId);
      // The table it names: the owner's, and kept from being deleted meanwhile.
      if (input.referencesTableId !== undefined && input.referencesTableId !== input.tableId)
        await lockNaming(tx, context, input.tableId, input.referencesTableId);
      else await lockTable(tx, tableCaller(context), input.tableId);
      const [n] = await tx.select({ n: count() }).from(fieldsTable).where(eq(fieldsTable.tableId, input.tableId));
      if (n!.n >= MAX_FIELDS) throw new ORPCError("BAD_REQUEST", message("data.table.fieldLimit", { max: MAX_FIELDS }));
      const [field] = await tx
        .insert(fieldsTable)
        .values({
          id: newId("fld"),
          ownerId: context.actorId,
          tableId: input.tableId,
          name: input.name,
          type: input.type,
          choices,
          position: n!.n,
          referencesTableId: input.referencesTableId ?? null,
          pluginField: context.pluginElement?.component ?? null,
        })
        .returning();
      await touch(tx, input.tableId);
      if (context.pluginRecord) await recordCreated(tx, context.pluginRecord.pluginId, "field", field!.id, context.pluginRecord.from);
      await context.auditCall?.(tx, field!.id);
      return field!;
    })
    .catch(nameTaken("data.field.nameTaken", input.name));
  publish(context.dataEvents, field.tableId);
  return fieldView(field);
});

/**
 * `fields.update`'s change of a field already read under its table's lock, in the caller's
 * transaction (a plugin's approved table change runs it so, `plugins/resolve.ts`).
 */
/**
 * A choice renamed, in the conditions of the Table change triggers on its field: a condition names a choice by its label (as
 * a view's filter does), and one left on the old label would match nothing from then on. In the rename's transaction.
 */
async function renameInConditions(tx: Tx, field: FieldRow, choices: { id: string; label: string }[]) {
  const renamed = new Map<string, string>();
  for (const c of field.choices) {
    const label = choices.find((n) => n.id === c.id)?.label;
    if (label !== undefined && label !== c.label) renamed.set(c.label.toLowerCase(), label);
  }
  if (renamed.size === 0) return;
  const watching = await tx
    .select({ id: triggers.id, config: triggers.config })
    .from(triggers)
    .where(and(sql`${triggers.config}->>'kind' = 'primitive'`, sql`${triggers.config}->>'tableId' = ${field.tableId}`, sql`${triggers.config} ? 'conditions'`))
    // By id, as `lockTriggers` takes them (`engine/step-rows.ts`).
    .orderBy(sql`${triggers.id} collate "C"`)
    .for("update");
  for (const { id, config } of watching) {
    if (config.kind !== "primitive" || !config.conditions) continue;
    const was = config.conditions;
    const conditions = was.map((c) => {
      const label = c.fieldId === field.id && c.value !== undefined ? renamed.get(c.value.trim().toLowerCase()) : undefined;
      return label === undefined ? c : { ...c, value: label };
    });
    if (conditions.some((c, i) => c !== was[i]))
      await tx
        .update(triggers)
        .set({ config: { ...config, conditions } })
        .where(eq(triggers.id, id));
  }
}

export async function updateFieldIn(
  tx: Tx,
  field: FieldRow,
  input: { name?: string; choices?: { id: string; label: string }[]; choicesBefore?: string[] },
  byJob = false,
) {
  let cleared: string[] = [];
  if (input.choices) {
    if (field.type !== "single-select") throw new ORPCError("BAD_REQUEST", message("data.field.choicesOnlySelect"));
    // A choice added since the caller read the list isn't one they removed.
    const { choicesBefore } = input;
    if (choicesBefore && field.choices.some((c) => !choicesBefore.includes(c.id)))
      throw new ORPCError("CONFLICT", message("data.field.choicesChanged", { field: field.name }));
    const kept = new Set(input.choices.map((c) => c.id));
    const removed = field.choices.filter((c) => !kept.has(c.id)).map((c) => c.id);
    if (removed.length > 0) {
      // A Job changes fields, not the rows under them: what clears values stays the owner's.
      if (byJob) throw new ORPCError("BAD_REQUEST", message("data.field.choiceRemoval"));
      const changed = await tx
        .update(rowsTable)
        .set({ values: sql`jsonb_set(${rowsTable.values}, array[${field.id}]::text[], 'null'::jsonb)`, updatedAt: sql`now()` })
        .where(and(eq(rowsTable.tableId, field.tableId), inArray(sql`${rowsTable.values} ->> ${field.id}`, removed)))
        .returning({ id: rowsTable.id });
      cleared = changed.map((r) => r.id);
    }
  }
  if (input.choices) await renameInConditions(tx, field, input.choices);
  const [updated] = await tx
    .update(fieldsTable)
    .set({ name: input.name ?? field.name, choices: input.choices ?? field.choices })
    .where(eq(fieldsTable.id, field.id))
    .returning();
  await touch(tx, field.tableId);
  return { field: updated!, cleared };
}

/** Renames, or replaces a single select's choices; cells holding a removed choice are cleared. */
const updateField = memberProcedure
  .input(
    z.object({
      id: z.string(),
      name: Name.optional(),
      choices: Choices.optional(),
      choicesBefore: z
        .array(Choice.shape.id)
        .max(MAX_CHOICES)
        .optional()
        .describe("The ids of the choices the new list was made from: refused if the field has others by now, which it would remove"),
    }),
  )
  .handler(async ({ input, context }) => {
    const { field, cleared } = await context.db
      .transaction(async (tx) => {
        const field = await lockField(tx, tableCaller(context), input.id);
        const updated = await updateFieldIn(tx, field, input, !!context.job);
        await context.auditCall?.(tx, field.id);
        return updated;
      })
      .catch(nameTaken("data.field.nameTaken", input.name ?? ""));
    publish(context.dataEvents, field.tableId, cleared);
    return fieldView(field);
  });

/** Sets the order of the table's fields: `fieldIds` must be exactly its fields. The first is the primary field. */
const reorder = memberProcedure
  .input(z.object({ tableId: z.string(), fieldIds: z.array(z.string()).min(1).max(MAX_FIELDS) }))
  .handler(async ({ input, context }) => {
    const view = await context.db.transaction(async (tx) => {
      const table = await lockTable(tx, tableCaller(context), input.tableId);
      const current = new Set((await fieldsOf(tx, table.id)).map((f) => f.id));
      const given = new Set(input.fieldIds);
      if (given.size !== input.fieldIds.length || given.size !== current.size || input.fieldIds.some((id) => !current.has(id))) {
        throw new ORPCError("BAD_REQUEST", message("data.table.listEveryField"));
      }
      for (const [position, id] of input.fieldIds.entries()) {
        await tx.update(fieldsTable).set({ position }).where(eq(fieldsTable.id, id));
      }
      await touch(tx, table.id);
      const view = await tableView(tx, table);
      await context.auditCall?.(tx, view.id);
      return view;
    });
    publish(context.dataEvents, view.id);
    return view;
  });

/** A table's files, for a retype from attachment: their names, and whether a message keeps them whatever the cells hold. */
const filesOf = (tx: Tx, tableId: string) =>
  tx
    .select({ id: attachments.id, name: attachments.name, inMessage: sql<boolean>`${inMessage}` })
    .from(attachments)
    .where(eq(attachments.tableId, tableId));

const isEmpty = (cell: Cell) => cell === null || cell === "" || (Array.isArray(cell) && cell.length === 0);

/**
 * Changes a field's type and converts every cell (`convertCells`). With `dryRun`, only counts:
 * `converted` non-empty cells keep a value, `cleared` become empty, and `files` lose their last
 * cell, so the sweep deletes them.
 */
const retype = memberProcedure.input(z.object({ id: z.string(), type: z.enum(FIELD_TYPES), dryRun: z.boolean() })).handler(async ({ input, context }) => {
  // A reference names a table, which a retype can't say: a reference field is created as one.
  if (input.type === "reference") throw new ORPCError("BAD_REQUEST", message("data.field.retypeToReference"));
  const result = await context.db.transaction(async (tx) => {
    // A dry run only counts: the table stays open to row writes meanwhile.
    const field = await lockField(tx, tableCaller(context), input.id, input.dryRun ? "key share" : "update");
    const retyped = await retypeIn(tx, field, input.type, input.dryRun, context.pluginChoices);
    await context.auditCall?.(tx);
    return retyped;
  });
  if (!input.dryRun) publish(context.dataEvents, result.field.tableId, result.rowIds);
  return { converted: result.converted, cleared: result.cleared, files: result.files, field: fieldView(result.field) };
});

/** Rows a retype reads at once: only their id and the field's cell, a long text's at most 100,000 characters. */
const RETYPE_BATCH = 250;

/**
 * `fields.retype`'s change of a field already read under its table's lock, in the caller's transaction.
 * Reads the field's cells in batches, in the rows' order. A dry run locks no row; the change locks
 * each batch it writes until the transaction ends, so it lands whole or not at all. `initial`: the choices
 * a field made a single select starts with (a plugin's), which its cells take by label.
 */
export async function retypeIn(tx: Tx, field: FieldRow, type: (typeof FIELD_TYPES)[number], dryRun: boolean, initial: Choice[] = []) {
  await refuseIfParent(tx, field);
  const from = schemaOf(field);
  // The files a cell holds are named by the table's files; the ones a change deletes are counted below.
  const files = from.type === "attachment" && type !== "attachment" ? await filesOf(tx, field.tableId) : [];
  const names = Object.fromEntries(files.map((f) => [f.id, f.name]));
  const held = new Set<unknown>();
  let choices = type !== "single-select" ? [] : field.type === "single-select" ? field.choices : initial;
  const counts = { converted: 0, cleared: 0, files: 0 };
  const rowIds: string[] = [];
  // created_at as text: a Date would lose its microseconds, and the next batch would skip or repeat rows.
  let after: { at: string; id: string } | null = null;
  for (;;) {
    // The page's ids first, then their cells: sorting the cells would read every row's values at each batch.
    const page = tx
      .select({ id: rowsTable.id, at: sql<string>`${rowsTable.createdAt}::text` })
      .from(rowsTable)
      .where(
        and(eq(rowsTable.tableId, field.tableId), after ? sql`(${rowsTable.createdAt}, ${rowsTable.id}) > (${after.at}::timestamptz, ${after.id})` : undefined),
      )
      .orderBy(asc(rowsTable.createdAt), asc(rowsTable.id))
      .limit(RETYPE_BATCH);
    // Not `update`, which a write naming two of these rows, holding one, would wait on.
    const ids: { id: string; at: string }[] = dryRun ? await page : await page.for("no key update");
    if (ids.length === 0) break;
    const read = await tx
      .select({ id: rowsTable.id, cell: sql<Cell | null>`${rowsTable.values} -> ${field.id}::text` })
      .from(rowsTable)
      .where(
        inArray(
          rowsTable.id,
          ids.map((r) => r.id),
        ),
      );
    const cellOf = new Map(read.map((r) => [r.id, r.cell]));
    const batch = ids.map((r) => ({ id: r.id, at: r.at, cell: cellOf.get(r.id) ?? null }));
    after = { at: batch.at(-1)!.at, id: batch.at(-1)!.id };
    const cells = batch.map((r) => r.cell ?? null);
    const converted = convertCells(cells, from, { ...from, type, choices }, () => newId("choice"), names);
    choices = converted.choices;
    counts.converted += cells.filter((c) => !isEmpty(c)).length - converted.cleared;
    counts.cleared += converted.cleared;
    if (files.length) for (const id of cells.flat()) held.add(id);
    if (dryRun) continue;
    const changes = batch
      .map((r, i) => ({ id: r.id, before: r.cell, v: converted.cells[i]! }))
      .filter((c) => c.before !== null && JSON.stringify(c.before) !== JSON.stringify(c.v));
    if (changes.length === 0) continue;
    // One statement per batch; a JSON null in the record set is SQL NULL, hence the coalesce.
    await tx.execute(sql`
      update ${rowsTable} set "values" = jsonb_set(${rowsTable}."values", array[${field.id}]::text[], coalesce(c.v, 'null'::jsonb)), "updated_at" = now()
      from jsonb_to_recordset(${JSON.stringify(changes.map(({ id, v }) => ({ id, v })))}::jsonb) as c(id text, v jsonb)
      where ${rowsTable}."id" = c.id`);
    rowIds.push(...changes.map((c) => c.id));
  }
  if (held.size) {
    // Only a files cell holds a list: a file another field holds too is kept. Read once, as distinct ids.
    const elsewhere = new Set(
      (
        await tx
          .selectDistinct({ id: sql<string>`cell.id #>> '{}'` })
          .from(rowsTable)
          .crossJoinLateral(sql`jsonb_path_query(${rowsTable.values} - ${field.id}::text, 'strict $.* ? (@.type() == "array")[*]') as cell(id)`)
          .where(eq(rowsTable.tableId, field.tableId))
      ).map((r) => r.id),
    );
    counts.files = files.filter((f) => held.has(f.id) && !elsewhere.has(f.id) && !f.inMessage).length;
  }
  if (dryRun) return { ...counts, field, rowIds };
  const [updated] = await tx
    .update(fieldsTable)
    .set({ type: type, choices: type === "single-select" ? choices : [], referencesTableId: null })
    .where(eq(fieldsTable.id, field.id))
    .returning();
  await touch(tx, field.tableId);
  return { ...counts, field: updated!, rowIds };
}

/** How many files changing the field's type deletes, as a dry run counts them. A field not there yet (one the same proposal makes) holds none. */
export const filesLostBy = (db: Db, caller: TableCaller, id: unknown, type: (typeof FIELD_TYPES)[number]) =>
  db.transaction(async (tx) => {
    if (typeof id !== "string") return 0;
    const field = await lockField(tx, caller, id, "key share").catch((error: unknown) => {
      if (error instanceof ORPCError && error.code === "NOT_FOUND") return null;
      throw error;
    });
    return field?.type === "attachment" ? (await retypeIn(tx, field, type, true)).files : 0;
  });

/** Deletes a field and its cells in every row. A table keeps at least one field. */
/** A table's parent field can't go or change type while it is the parent. */
async function refuseIfParent(tx: Tx, field: FieldRow) {
  const [table] = await tx.select({ parentFieldId: tablesTable.parentFieldId }).from(tablesTable).where(eq(tablesTable.id, field.tableId));
  if (table?.parentFieldId === field.id) throw new ORPCError("CONFLICT", message("data.field.isParent", { field: field.name }));
}

/** A field can't go while a trigger that is on names it among those it watches: the trigger would stay on and start nothing. */
async function refuseIfWatched(tx: Tx, field: FieldRow) {
  // Its fields count for changed rows only: a trigger saved before they were dropped may still hold some.
  const watching = await triggersOn(tx, sql`${triggers.config} @> ${JSON.stringify({ operations: ["updated"], fields: [field.id] })}::jsonb`);
  if (watching.length > 0) throw new ORPCError("CONFLICT", message("data.field.watched", { ...namedTriggers(watching), field: field.name }));
}

const removeField = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const tableId = await context.db.transaction(async (tx) => {
    const removed = await removeFieldIn(tx, await lockField(tx, tableCaller(context), input.id));
    await context.auditCall?.(tx);
    return removed;
  });
  publish(context.dataEvents, tableId);
});

/** `fields.delete`'s change of a field already read under its table's lock, in the caller's transaction. */
export async function removeFieldIn(tx: Tx, field: FieldRow): Promise<string> {
  await refuseIfParent(tx, field);
  await refuseIfWatched(tx, field);
  const rest = (await fieldsOf(tx, field.tableId)).filter((f) => f.id !== field.id);
  if (rest.length === 0) throw new ORPCError("BAD_REQUEST", message("data.table.lastField"));
  await tx.delete(fieldsTable).where(eq(fieldsTable.id, field.id));
  await tx
    .update(rowsTable)
    .set({ values: sql`${rowsTable.values} - ${field.id}::text` })
    .where(and(eq(rowsTable.tableId, field.tableId), sql`(${rowsTable.values} -> ${field.id}::text) is not null`));
  for (const [position, f] of rest.entries()) {
    if (f.position !== position) await tx.update(fieldsTable).set({ position }).where(eq(fieldsTable.id, f.id));
  }
  await touch(tx, field.tableId);
  return field.tableId;
}

export const fields = { create: createField, update: updateField, reorder, retype, delete: removeField };
