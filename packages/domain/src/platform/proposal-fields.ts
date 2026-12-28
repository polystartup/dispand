import type { Choice, FieldType } from "../data/fields.ts";
import type { ProposalItem } from "../db/schema.ts";
import { canonical } from "./approvals.ts";

// What a field's name stands for at an item of a proposal is what the items before it leave: an earlier item may make a
// field (a table starts with Name), rename it, retype it, change its choices or delete it. One walk reads every item's
// effect on fields, item by item in the order the card shows them (`FIELD_EFFECTS`): a proposal's names are resolved
// through it, an item is taken with what it reads of it, and the card reads each value's field from it.

/** What stands for a field in a stored item: its id, or the item that makes it; a new table's Name, `$field` of that table's item. */
export type FieldRef = string | { $item: number; $field?: "Name" };

/** What a value of a field means. `choices` null: known once the item that retypes it to a choice field is made. */
export type Shape = { name: string; type: FieldType; choices: Choice[] | null };

/** A field as the items before one leave it. */
export type FieldAt = Shape & { ref: FieldRef };

/** One item's change of a field, `n` its index. */
type Change = { n: number; name?: string; type?: FieldType; choices?: Choice[]; gone?: true };

type Input = Record<string, unknown>;
type Effect = (walk: FieldWalk, input: Input, n: number) => void;

/**
 * For each tool a proposal may list, what an item of it does to fields: null when it makes, renames, retypes, deletes and
 * adds none. A tool missing here can't be listed (`proposals.test.ts`): what a later item's names stand for would be unknown.
 */
export const FIELD_EFFECTS: Record<string, Effect | null> = {
  // Every table starts with one text field, Name (`tables.create`).
  tables_create: (walk, _input, n) => walk.make({ $item: n }, { $item: n, $field: "Name" }, { name: "Name", type: "text", choices: [] }, n),
  fields_create: (walk, input, n) =>
    walk.make(
      input.tableId,
      { $item: n },
      { name: input.name as string, type: input.type as FieldType, choices: (input.choices as Choice[] | undefined) ?? [] },
      n,
    ),
  fields_update: (walk, input, n) =>
    walk.change(input.id, {
      n,
      ...(input.name === undefined ? {} : { name: input.name as string }),
      ...(input.choices === undefined ? {} : { choices: input.choices as Choice[] }),
    }),
  fields_retype: (walk, input, n) => walk.change(input.id, { n, type: input.type as FieldType }),
  fields_delete: (walk, input, n) => walk.change(input.id, { n, gone: true }),
  tables_delete: (walk, input, n) => walk.drop(input.id, n),
  // With a parent, it adds a reference field named after the parent table, unless the table has one: named once it is made.
  tables_set_primitive: (walk, input, n) => (input.parent ? walk.open(input.id, n) : undefined),
  // Its fields' order, not their names or what they hold.
  fields_reorder: null,
  tables_rename: null,
  rows_create: null,
  rows_update: null,
  rows_delete: null,
  rows_import_file: null,
  // A plugin's tables are new ones of its own, which no later item can name.
  plugins_install: null,
  agents_create: null,
  agents_update: null,
  agents_set_tool_permission: null,
  agents_delete: null,
  agents_create_from_template: null,
  agents_duplicate: null,
  agents_unlink: null,
  agents_draft: null,
  harnesses_set_limit: null,
  workspace_set_checkpoint: null,
  workspace_create_team: null,
  workspace_update_team: null,
  workspace_delete_team: null,
  triggers_create: null,
  triggers_update: null,
  triggers_hold: null,
  triggers_release: null,
  triggers_delete: null,
  tools_add: null,
  tools_add_from_catalog: null,
  tools_delete: null,
  marketplaces_add: null,
  memory_add: null,
  memory_update: null,
  memory_remove: null,
  pages_build: null,
  skills_write: null,
  workflows_save: null,
  spending_set_budget: null,
  spending_set_job_limit: null,
  spending_set_price: null,
  spending_set_time_zone: null,
  spending_set_runner_plan_limit: null,
  spending_set_plan_limit: null,
};

const EFFECTS = new Map(Object.entries(FIELD_EFFECTS));

/** A table's or a field's key in the walk: its id, or the reference to what makes it, as text. */
const keyOf = (ref: unknown): string => canonical(ref);

/** A field's shape once `changes` are made to `base`; null once one deletes it. */
function changed(base: Shape, changes: Change[]): Shape | null {
  let at: Shape = { ...base };
  for (const change of changes) {
    if (change.gone) return null;
    if (change.name !== undefined) at = { ...at, name: change.name };
    // As `fields.retype` keeps them: a choice field's choices stay one, any other type's are made from its values.
    if (change.type !== undefined)
      at = { ...at, type: change.type, choices: change.type !== "single-select" ? [] : at.type === "single-select" ? at.choices : null };
    if (change.choices !== undefined) at = { ...at, choices: change.choices };
  }
  return at;
}

/** The fields of a proposal's items, as each item leaves them: `apply` each item in turn, reading what an item needs before its own. */
export class FieldWalk {
  /** The fields the items make, by key. */
  private readonly made = new Map<string, { table: string; ref: FieldRef; shape: Shape; n: number }>();
  /** Each field's changes, in item order, by key. */
  private readonly changes = new Map<string, Change[]>();
  /** Tables an item deletes, and those an item may add a field to that is named only once made: by key, the item. */
  private readonly dropped = new Map<string, number>();
  private readonly opened = new Map<string, number>();

  /** Item `n`'s effect on fields, read from its input as stored. */
  apply(item: Pick<ProposalItem, "tool" | "input">, n: number): void {
    EFFECTS.get(item.tool)?.(this, (item.input ?? {}) as Input, n);
  }

  make(table: unknown, ref: FieldRef, shape: Shape, n: number): void {
    this.made.set(keyOf(ref), { table: keyOf(table), ref, shape, n });
  }

  change(field: unknown, change: Change): void {
    const key = keyOf(field);
    this.changes.set(key, [...(this.changes.get(key) ?? []), change]);
  }

  drop(table: unknown, n: number): void {
    this.dropped.set(keyOf(table), n);
  }

  open(table: unknown, n: number): void {
    this.opened.set(keyOf(table), n);
  }

  /** The item that may add a field to the table, named only once it is made. */
  openedBy(table: unknown): number | undefined {
    return this.opened.get(keyOf(table));
  }

  /** Whether an item makes the table (or makes a field of it). */
  makes(table: unknown): boolean {
    const key = keyOf(table);
    return [...this.made.values()].some((m) => m.table === key);
  }

  /**
   * A field as the items so far leave it, from `base`: what it is now, when it exists. One an item makes starts as that item
   * makes it. `counts`: the items whose changes count, all by default. Null once deleted, or when nothing is known of it.
   */
  fieldOf(ref: FieldRef, base?: Shape, counts: (n: number) => boolean = () => true): FieldAt | null {
    const key = keyOf(ref);
    const start = base ?? this.made.get(key)?.shape;
    const shape = start
      ? changed(
          start,
          (this.changes.get(key) ?? []).filter((c) => counts(c.n)),
        )
      : null;
    return shape && { name: shape.name, type: shape.type, choices: shape.choices, ref };
  }

  /** A table's fields as the items so far leave it: `now`, those it has now, then those the items make, in order. None once deleted. */
  fieldsOf(table: unknown, now: (Shape & { id: string })[] = []): FieldAt[] {
    const key = keyOf(table);
    if (this.dropped.has(key)) return [];
    const made = [...this.made.values()].filter((m) => m.table === key);
    return [...now.map((f) => this.fieldOf(f.id, f)), ...made.map((m) => this.fieldOf(m.ref))].filter((f): f is FieldAt => f !== null);
  }

  /** The items that made or changed the field, in order. */
  madeBy(ref: FieldRef): number[] {
    const key = keyOf(ref);
    const made = this.made.get(key);
    return [...(made ? [made.n] : []), ...(this.changes.get(key) ?? []).map((c) => c.n)];
  }

  /**
   * The fields an item names, as stored: a row's by its values' keys (in a table the proposal makes, its fields' names then),
   * an order's and a trigger's by their lists (a trigger's conditions too), a field's change by its id.
   */
  namedBy(item: Pick<ProposalItem, "tool" | "input">): FieldRef[] {
    const input = (item.input ?? {}) as {
      tableId?: unknown;
      values?: Input;
      fieldIds?: FieldRef[];
      id?: FieldRef;
      config?: { fields?: FieldRef[]; conditions?: { fieldId: FieldRef }[] };
      doneWhen?: { rowMeets?: { fieldId: FieldRef }[] } | null;
    };
    if (item.tool === "rows_create" || item.tool === "rows_update") {
      const keys = Object.keys(input.values ?? {});
      if (item.tool === "rows_update" || typeof input.tableId === "string") return keys;
      const fields = this.fieldsOf(input.tableId);
      return keys.flatMap((name) => fields.filter((f) => f.name === name).map((f) => f.ref));
    }
    if (item.tool === "fields_reorder") return input.fieldIds ?? [];
    if (item.tool.startsWith("triggers_"))
      return [...(input.config?.fields ?? []), ...[...(input.config?.conditions ?? []), ...(input.doneWhen?.rowMeets ?? [])].map((c) => c.fieldId)];
    if (item.tool === "fields_update" || item.tool === "fields_retype" || item.tool === "fields_delete") return input.id === undefined ? [] : [input.id];
    return [];
  }
}

/** What a reference to a field the items make stands for once made: the id its item recorded; undefined until then. */
export function madeId(items: ProposalItem[], ref: FieldRef): string | undefined {
  if (typeof ref === "string") return ref;
  const item = items[ref.$item];
  return ref.$field ? item?.nameFieldId : item?.createdId;
}
