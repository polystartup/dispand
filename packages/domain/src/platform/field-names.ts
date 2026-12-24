import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { fields, rows, tables, triggers } from "../db/schema.ts";

// An agent may name a field of a table by its name wherever a tool takes the field's id: the values
// of a row, the filters and sorts of a query, the measure and the groups of a summary, the order of a table's fields, the fields a
// table-change trigger watches, its conditions and its check on the row. The name becomes the id here, once, before a call is compared with
// an approved item, stored as one or run: what is stored, approved and run holds ids, so a field
// renamed meanwhile changes nothing of it.

/** A field a name may stand for; `id` is what the name becomes, which for a field a proposal will make only stands for it. */
type Named = { id: string; name: string };
/** What a table with no name yet is called. */
export const NEW_TABLE = "the table this proposal creates";
export type ById = { input: unknown } | { error: string };

type Query = { filters?: { fieldId: string }[]; sort?: { fieldId: string }[] };
type Input = {
  id?: string;
  tableId?: string;
  values?: Record<string, unknown>;
  query?: Query;
  measure?: { fieldId?: string };
  groupBy?: { fieldId?: string };
  fieldIds?: string[];
  config?: { kind?: string; tableId?: string; fields?: string[]; conditions?: { fieldId: string }[] };
  doneWhen?: { rowMeets?: { fieldId: string }[] } | null;
};

/** The table whose fields the input names, when the tool takes any: its id, or in a proposal a reference to the item that makes it. */
export async function tableOf(db: Db, tool: string, input: unknown): Promise<unknown> {
  const { tableId, config, id } = (input ?? {}) as Input;
  if (tool === "rows_create" || tool === "rows_list" || tool === "rows_summary" || tool === "fields_reorder") return tableId;
  // An update that keeps the config names the fields of the table the trigger already watches.
  if (tool === "triggers_update" && !config && typeof id === "string") {
    const [trigger] = await db.select({ config: triggers.config }).from(triggers).where(eq(triggers.id, id));
    const kept = trigger?.config as Input["config"];
    return kept?.kind === "primitive" ? kept.tableId : undefined;
  }
  if (tool === "triggers_create" || tool === "triggers_update") return config?.kind === "primitive" ? config.tableId : undefined;
  if (tool !== "rows_update" || typeof id !== "string") return undefined;
  const [row] = await db.select({ tableId: rows.tableId }).from(rows).where(eq(rows.id, id));
  return row?.tableId;
}

/**
 * `input` as `tool` parsed it, with each field it names by name given by its id, or why not, in words for the agent.
 * Call it once the table is known to be within the Job's: its words list the table's fields. A proposal's items read
 * their names against the fields as the items before them leave them (`proposals.ts`, `itemFieldIds`).
 */
export async function withFieldIds(db: Db, workspaceId: string, tool: string, input: unknown): Promise<ById> {
  const tableId = await tableOf(db, tool, input);
  if (typeof tableId !== "string") return { input };
  const [table] = await db
    .select({ name: tables.name })
    .from(tables)
    .where(and(eq(tables.id, tableId), eq(tables.workspaceId, workspaceId)));
  // No such table, or the built-in Job one: the call itself says so.
  if (!table) return { input };
  const known = await db.select({ id: fields.id, name: fields.name }).from(fields).where(eq(fields.tableId, tableId)).orderBy(asc(fields.position));
  return toFieldIds(input, known, `“${table.name}”`);
}

/** The same with the fields given. `table`: how the agent reads the table's name. */
export function toFieldIds(input: unknown, known: Named[], table: string): ById {
  let error: string | undefined;
  const names = () => known.map((f) => f.name).join(", ") || "none";
  /** An id first, so ids go on working; then the exact name; then one that differs only by case, when there is only one. */
  const idOf = (key: string): string => {
    if (known.some((f) => f.id === key)) return key;
    const exact = known.filter((f) => f.name === key);
    const found = exact.length ? exact : known.filter((f) => f.name.toLowerCase() === key.toLowerCase());
    if (found.length === 1) return found[0]!.id;
    error ??= found.length
      ? `“${key}” may be any of these fields of ${table}: ${found.map((f) => f.name).join(", ")}. Give the exact name`
      : `${table} has no field “${key}”. Its fields: ${names()}`;
    return key;
  };
  const given = (input ?? {}) as Input;
  const out: Input = { ...given };
  if (given.values) {
    const keys = new Map<string, string>();
    out.values = Object.fromEntries(
      Object.entries(given.values).map(([key, value]) => {
        const id = idOf(key);
        const other = keys.get(id);
        if (other !== undefined) error ??= `“${other}” and “${key}” are the same field of ${table}: give it once`;
        keys.set(id, key);
        return [id, value];
      }),
    );
  }
  const refs = <T extends { fieldId: string }>(list: T[]) => list.map((r) => ({ ...r, fieldId: idOf(r.fieldId) }));
  if (given.query) {
    const { filters, sort } = given.query;
    out.query = { ...given.query, ...(filters ? { filters: refs(filters) } : {}), ...(sort ? { sort: refs(sort) } : {}) };
  }
  if (given.measure?.fieldId) out.measure = { ...given.measure, fieldId: idOf(given.measure.fieldId) };
  if (given.groupBy?.fieldId) out.groupBy = { ...given.groupBy, fieldId: idOf(given.groupBy.fieldId) };
  if (given.fieldIds) out.fieldIds = given.fieldIds.map(idOf);
  if (given.config?.fields) out.config = { ...given.config, fields: given.config.fields.map(idOf) };
  if (given.config?.conditions) out.config = { ...(out.config ?? given.config), conditions: refs(given.config.conditions) };
  if (given.doneWhen?.rowMeets) out.doneWhen = { ...given.doneWhen, rowMeets: refs(given.doneWhen.rowMeets) };
  return error ? { error } : { input: out };
}
