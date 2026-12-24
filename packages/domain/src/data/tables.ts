import { ORPCError } from "@orpc/server";
import { and, asc, count, eq, inArray, isNull, sql, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agentTables, attachments, fields as fieldsTable, rows as rowsTable, runs, tables as tablesTable, workflows, workflowVersions } from "../db/schema.ts";
import { beforeRemoval } from "../agents/audit.ts";
import { calledBy } from "../audit/record.ts";
import { newId } from "../ids.ts";
import { type MessageKey, message } from "../messages/index.ts";
import { memberProcedure } from "../rpc/context.ts";
import { tableIdsOf, type TableSchema } from "../workflows/data-steps.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { StorableText } from "../workflows/model.ts";
import type { DataEvent } from "./events.ts";
import { inMessage } from "./files.ts";
import { refuseOwnDelete } from "../plugins/overrides.ts";
import { joinCreatedTable, tablesOfCaller } from "../platform/rights.ts";
import { type Cell, Choice, convertCells, FIELD_TYPES, type FieldSchema, type FieldType, MAX_CHOICES } from "./fields.ts";
import { uniqueConstraint } from "../db/unique.ts";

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

async function lockTable(tx: Tx, workspaceId: string, id: string, mode: "update" | "key share" = "update") {
  const [table] = await tx
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, id), eq(tablesTable.workspaceId, workspaceId)))
    .for(mode);
  if (!table) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return table;
}

/**
 * Locks the table for a schema change and key-shares `named`, the table one of its fields will name: kept from
 * being deleted or changed, still open to row writes. By id, as every path holding several tables takes them.
 */
async function lockNaming(tx: Tx, workspaceId: string, id: string, named: string) {
  if (named < id) {
    const other = await lockTable(tx, workspaceId, named, "key share");
    return { table: await lockTable(tx, workspaceId, id), named: other };
  }
  const table = await lockTable(tx, workspaceId, id);
  return { table, named: await lockTable(tx, workspaceId, named, "key share") };
}

/** Locks the field's table, then reads the field again (it may have gone meanwhile). */
async function lockField(tx: Tx, workspaceId: string, id: string) {
  // A field is its table's: the table's workspace decides.
  const mine = eq(fieldsTable.id, id);
  const [found] = await tx.select({ tableId: fieldsTable.tableId }).from(fieldsTable).where(mine);
  if (!found) throw new ORPCError("NOT_FOUND", message("data.field.notFound"));
  await lockTable(tx, workspaceId, found.tableId);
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
      const view = await tableView(tx, table!);
      await context.auditCall?.(tx, view.id);
      return view;
    })
    .catch(nameTaken("data.table.nameTaken", input.name));
  publish(context.dataEvents, table.id);
  return table;
});

const list = memberProcedure.handler(async ({ context }) => {
  return context.db
    .select({
      id: tablesTable.id,
      name: tablesTable.name,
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
    .where(eq(tablesTable.workspaceId, context.access.workspaceId))
    .orderBy(sql`lower(${tablesTable.name})`, asc(tablesTable.id));
});

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const [table] = await context.db
    .select()
    .from(tablesTable)
    .where(and(eq(tablesTable.id, input.id), eq(tablesTable.workspaceId, context.access.workspaceId)));
  if (!table) throw new ORPCError("NOT_FOUND", message("data.table.notFound"));
  return tableView(context.db, table);
});

const rename = memberProcedure.input(z.object({ id: z.string(), name: Name })).handler(async ({ input, context }) => {
  const table = await context.db
    .transaction(async (tx) => {
      await lockTable(tx, context.access.workspaceId, input.id);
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

/** Deletes the table, its fields and rows; refused while a workflow uses it. */
const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await context.db.transaction(async (tx) => {
    await lockTable(tx, context.access.workspaceId, input.id);
    const [own] = await tx.select({ pluginId: tablesTable.pluginId }).from(tablesTable).where(eq(tablesTable.id, input.id));
    await refuseOwnDelete(tx, own?.pluginId ?? null);
    if (await tableInUse(tx, context.access.workspaceId, input.id)) throw new ORPCError("CONFLICT", message("data.table.usedByWorkflow"));
    // A reference field of another table names its rows: that field goes first.
    const [referring] = await tx
      .select({ field: fieldsTable.name, table: tablesTable.name, tableId: tablesTable.id })
      .from(fieldsTable)
      .innerJoin(tablesTable, eq(tablesTable.id, fieldsTable.tableId))
      .where(and(eq(fieldsTable.referencesTableId, input.id), ne(fieldsTable.tableId, input.id)))
      .limit(1);
    if (referring) {
      // Named only to a caller who may reach that table: a page or a Job limited to others learns no name of it.
      const scope = await tablesOfCaller(tx, context);
      if (scope !== "all" && !scope.includes(referring.tableId)) throw new ORPCError("CONFLICT", message("data.table.referredByOther"));
      throw new ORPCError("CONFLICT", message("data.table.referredBy", { field: referring.field, table: referring.table }));
    }
    // The agents' rows naming it first, as a plugin's removal takes them (its agents' deletion), before the delete's
    // cascade reaches its files' organization row. No agent is locked.
    const recordLoss = await beforeRemoval(tx, { tables: [input.id] });
    await tx.delete(agentTables).where(eq(agentTables.tableId, input.id));
    await tx.delete(tablesTable).where(eq(tablesTable.id, input.id));
    await recordLoss(calledBy(context));
    await context.auditCall?.(tx);
  });
  publish(context.dataEvents, input.id);
});

/** `base`, or `base (2)`, `base (3)`… : the first a table's fields don't use, at most 100 characters. */
function unusedName(base: string, taken: Set<string>): string {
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
        ? await lockNaming(tx, context.access.workspaceId, input.id, input.parent.tableId)
        : { table: await lockTable(tx, context.access.workspaceId, input.id), named: null };
      const table = locked.table;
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

export const tables = { create, list, get, rename, delete: remove, setPrimitive };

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
      // The table it names: the owner's, and kept from being deleted meanwhile.
      if (input.referencesTableId !== undefined && input.referencesTableId !== input.tableId)
        await lockNaming(tx, context.access.workspaceId, input.tableId, input.referencesTableId);
      else await lockTable(tx, context.access.workspaceId, input.tableId);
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
export async function updateFieldIn(tx: Tx, field: FieldRow, input: { name?: string; choices?: { id: string; label: string }[] }, byJob = false) {
  let cleared: string[] = [];
  if (input.choices) {
    if (field.type !== "single-select") throw new ORPCError("BAD_REQUEST", message("data.field.choicesOnlySelect"));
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
  .input(z.object({ id: z.string(), name: Name.optional(), choices: Choices.optional() }))
  .handler(async ({ input, context }) => {
    const { field, cleared } = await context.db
      .transaction(async (tx) => {
        const field = await lockField(tx, context.access.workspaceId, input.id);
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
      const table = await lockTable(tx, context.access.workspaceId, input.tableId);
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
    const retyped = await retypeIn(tx, await lockField(tx, context.access.workspaceId, input.id), input.type, input.dryRun);
    await context.auditCall?.(tx);
    return retyped;
  });
  if (!input.dryRun) publish(context.dataEvents, result.field.tableId, result.rowIds);
  return { converted: result.converted, cleared: result.cleared, files: result.files, field: fieldView(result.field) };
});

/** `fields.retype`'s change of a field already read under its table's lock, in the caller's transaction. */
export async function retypeIn(tx: Tx, field: FieldRow, type: (typeof FIELD_TYPES)[number], dryRun: boolean) {
  await refuseIfParent(tx, field);
  const stored = await tx
    .select({ id: rowsTable.id, values: rowsTable.values })
    .from(rowsTable)
    .where(eq(rowsTable.tableId, field.tableId))
    .orderBy(asc(rowsTable.createdAt), asc(rowsTable.id))
    // Not `update`, which a write naming two of these rows, holding one, would wait on.
    .for("no key update");
  const from = schemaOf(field);
  const to: FieldSchema = { ...from, type: type, choices: type === "single-select" && field.type === "single-select" ? field.choices : [] };
  const cells = stored.map((r) => r.values[field.id] ?? null);
  const files = from.type === "attachment" && type !== "attachment" ? await filesOf(tx, field.tableId) : [];
  const converted = convertCells(cells, from, to, () => newId("choice"), Object.fromEntries(files.map((f) => [f.id, f.name])));
  // Only a files cell holds a list: a file another field holds too is kept.
  const held = new Set(cells.flat());
  const elsewhere = new Set(stored.flatMap((r) => Object.entries(r.values).flatMap(([id, v]) => (id !== field.id && Array.isArray(v) ? v : []))));
  const counts = {
    converted: cells.filter((c) => !isEmpty(c)).length - converted.cleared,
    cleared: converted.cleared,
    files: files.filter((f) => held.has(f.id) && !elsewhere.has(f.id) && !f.inMessage).length,
  };
  if (dryRun) return { ...counts, field, rowIds: [] as string[] };
  const changes = stored
    .map((r, i) => ({ id: r.id, before: r.values[field.id], v: converted.cells[i]! }))
    .filter((c) => c.before !== undefined && JSON.stringify(c.before) !== JSON.stringify(c.v));
  if (changes.length > 0) {
    // One statement for every changed cell; a JSON null in the record set is SQL NULL, hence the coalesce.
    await tx.execute(sql`
      update ${rowsTable} set "values" = jsonb_set(${rowsTable}."values", array[${field.id}]::text[], coalesce(c.v, 'null'::jsonb)), "updated_at" = now()
      from jsonb_to_recordset(${JSON.stringify(changes.map(({ id, v }) => ({ id, v })))}::jsonb) as c(id text, v jsonb)
      where ${rowsTable}."id" = c.id`);
  }
  const [updated] = await tx
    .update(fieldsTable)
    .set({ type: type, choices: type === "single-select" ? converted.choices : [], referencesTableId: null })
    .where(eq(fieldsTable.id, field.id))
    .returning();
  await touch(tx, field.tableId);
  return { ...counts, field: updated!, rowIds: changes.map((c) => c.id) };
}

/** How many files changing the field's type deletes, as a dry run counts them. */
export const filesLostBy = (db: Db, workspaceId: string, id: string, type: (typeof FIELD_TYPES)[number]) =>
  db.transaction(async (tx) => {
    const field = await lockField(tx, workspaceId, id);
    return field.type === "attachment" ? (await retypeIn(tx, field, type, true)).files : 0;
  });

/** Deletes a field and its cells in every row. A table keeps at least one field. */
/** A table's parent field can't go or change type while it is the parent. */
async function refuseIfParent(tx: Tx, field: FieldRow) {
  const [table] = await tx.select({ parentFieldId: tablesTable.parentFieldId }).from(tablesTable).where(eq(tablesTable.id, field.tableId));
  if (table?.parentFieldId === field.id) throw new ORPCError("CONFLICT", message("data.field.isParent", { field: field.name }));
}

const removeField = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const tableId = await context.db.transaction(async (tx) => {
    const removed = await removeFieldIn(tx, await lockField(tx, context.access.workspaceId, input.id));
    await context.auditCall?.(tx);
    return removed;
  });
  publish(context.dataEvents, tableId);
});

/** `fields.delete`'s change of a field already read under its table's lock, in the caller's transaction. */
export async function removeFieldIn(tx: Tx, field: FieldRow): Promise<string> {
  await refuseIfParent(tx, field);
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
