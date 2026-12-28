import { databaseLower, FIELD_TYPES, MAX_FIELDS } from "../data/fields.ts";
import type { ArchiveField, ArchiveTable, Attempt, CellField, Kind, Schema, TableOfFile, TableOfRow } from "./format.ts";
import { kindOf, PREFIX, refuse } from "./format.ts";
import { checkIds, type Has } from "./ids.ts";
import { numberOf, Numbers, Seen } from "./numbers.ts";
import { each } from "./parts.ts";
import type { SetupRecord } from "./setup.ts";

// What the reader holds of the records, all in typed arrays outside the heap: their ids, and of the tables and fields what a
// row's checks read. How many bytes each record takes is in `heldBytes` (`checks.ts`), whose sum has a ceiling.

/** The ids of one kind's records, as numbers. `room`: how many there will be at most, when that is known. */
export class Ids {
  readonly #numbers: Numbers;
  constructor(
    readonly kind: Kind,
    room = 0,
  ) {
    this.#numbers = new Numbers(room);
  }
  /** `value` is kept with it. One of another kind is the schema's to refuse. */
  add(id: string, value = 0): void {
    if (kindOf(id) === this.kind) this.#numbers.add(numberOf(id), value);
  }
  /** Refuses each id given twice, once all are there. */
  check(attempt: Attempt): void {
    for (const number of this.#numbers.repeated()) attempt(() => refuse("archive.twice", { record: PREFIX[this.kind] + number }));
  }
  get(id: string): number | undefined {
    return kindOf(id) === this.kind ? this.#numbers.get(numberOf(id)) : undefined;
  }
  has(id: string): boolean {
    return this.place(id) !== -1;
  }
  /** An id's place among them all, from 0: what is kept of each record is in an array, at its place. -1 for one that isn't there, or is of no such kind. */
  place(id: string): number {
    return kindOf(id) === this.kind ? this.#numbers.place(numberOf(id)) : -1;
  }
  /** The id at a place. */
  at(place: number): string {
    return PREFIX[this.kind] + this.#numbers.at(place);
  }
  get size(): number {
    return this.#numbers.size;
  }
}

/** The bytes `TableSchema` holds of each table and of each field, and what each choice takes there too. */
export const TABLE_BYTES = 4 + 1 + 2 + 4;
export const FIELD_BYTES = 4 + 1 + 4;

/** The tables and fields as the cells' checks need them, each at the place of its id. A place kept in an array is one more than it is: 0 for none. */
export class TableSchema implements Schema {
  readonly #tables: Ids;
  readonly #fields: Ids;
  /** The reference field each table nests under, and whether its every row must name a parent. */
  readonly #parents: Uint32Array;
  readonly #required: Uint8Array;
  /** How many fields each has, up to one more than it may. */
  readonly #counts: Uint16Array;
  /** The plugin each is of. */
  readonly #plugins: Uint32Array;
  readonly #tableOf: Uint32Array;
  readonly #types: Uint8Array;
  readonly #refers: Uint32Array;
  readonly #choices: Seen;
  readonly #nameOf: (id: string) => string;

  /** `choices`: how many there are. `nameOf`: what a problem calls a table or a field. */
  constructor(ids: { tables: Ids; fields: Ids }, choices: number, nameOf: (id: string) => string) {
    this.#tables = ids.tables;
    this.#fields = ids.fields;
    this.#parents = new Uint32Array(ids.tables.size);
    this.#required = new Uint8Array(ids.tables.size);
    this.#counts = new Uint16Array(ids.tables.size);
    this.#plugins = new Uint32Array(ids.tables.size);
    this.#tableOf = new Uint32Array(ids.fields.size);
    this.#types = new Uint8Array(ids.fields.size);
    this.#refers = new Uint32Array(ids.fields.size);
    this.#choices = new Seen(choices);
    this.#nameOf = nameOf;
  }

  field(id: string): CellField | undefined {
    const place = this.#fields.place(id);
    if (place === -1) return undefined;
    const table = this.#tableOf[place]!;
    const refers = this.#refers[place]!;
    return {
      tableId: table === 0 ? "" : this.#tables.at(table - 1),
      type: FIELD_TYPES[this.#types[place]!]!,
      name: this.#nameOf(id),
      referencesTableId: refers === 0 ? null : this.#tables.at(refers - 1),
      hasChoice: (choice) => this.#choices.has([place, choice]),
    };
  }
  requiredParent(tableId: string): string | undefined {
    const place = this.#tables.place(tableId);
    const parent = place === -1 || this.#required[place] === 0 ? 0 : this.#parents[place]!;
    return parent === 0 ? undefined : this.#fields.at(parent - 1);
  }

  /** Keeps which plugin a table is of: its name is its own among that one's. A table of two is refused with the records (`ONE`). */
  own({ pluginId, tableId }: SetupRecord<"pluginTables">, plugins: Ids): void {
    const place = this.#tables.place(tableId);
    if (place !== -1) this.#plugins[place] = plugins.place(pluginId) + 1;
  }

  /**
   * Checks what tables and fields name, and the limits of a table's fields, each read twice, and keeps what the cells' checks
   * need of them. The writer checks them too: an archive no install reads is of no use.
   */
  async check(
    tables: AsyncIterable<ArchiveTable> | Iterable<ArchiveTable>,
    fields: AsyncIterable<ArchiveField> | Iterable<ArchiveField>,
    has: Has,
    attempt: Attempt,
  ) {
    // A parent that isn't there is said below, with every other way a table can't be nested.
    await each(tables, (table) => attempt(() => checkIds("tables", { ...table, parentFieldId: null } as ArchiveTable, has)));
    await this.#checkFields(fields, has, attempt);
    /** The names of the tables of a plugin, and of those of none: the database's unique key. */
    const taken = new Seen(this.#tables.size);
    await each(tables, ({ id, name, primitive, parentFieldId, parentRequired }) => {
      const place = this.#tables.place(id);
      if (this.#counts[place] === 0) attempt(() => refuse("archive.noFields", { record: id }));
      if (parentFieldId !== null) {
        const parent = this.field(parentFieldId);
        const nests = primitive && parent?.tableId === id && parent.type === "reference" && parent.referencesTableId !== id;
        if (!nests) attempt(() => refuse("archive.parent", { record: id }));
        else {
          this.#parents[place] = this.#fields.place(parentFieldId) + 1;
          this.#required[place] = parentRequired ? 1 : 0;
        }
      }
      if (!taken.add([this.#plugins[place], databaseLower(name)])) attempt(() => refuse("archive.oneOnly", { record: id, at: "name" }));
    });
  }

  async #checkFields(fields: AsyncIterable<ArchiveField> | Iterable<ArchiveField>, has: Has, attempt: Attempt) {
    const names = new Seen(this.#fields.size);
    const positions = new Seen(this.#fields.size);
    await each(fields, (field) => {
      const { id: record, tableId, name, position } = field;
      const table = this.#tables.place(tableId);
      const place = this.#fields.place(record);
      attempt(() => checkIds("fields", field, has));
      this.#tableOf[place] = table + 1;
      this.#types[place] = FIELD_TYPES.indexOf(field.type);
      if (field.referencesTableId !== null) this.#refers[place] = this.#tables.place(field.referencesTableId) + 1;
      for (const choice of field.choices) this.#choices.add([place, choice.id]);
      if (table === -1 || this.#counts[table]! > MAX_FIELDS) return;
      // Said once per table, at the first field past the limit.
      if (++this.#counts[table]! > MAX_FIELDS) {
        attempt(() => refuse("archive.fieldLimit", { record: tableId, max: MAX_FIELDS }));
        return;
      }
      if (!names.add([table, databaseLower(name)])) attempt(() => refuse("archive.nameTwice", { record, table: this.#nameOf(tableId), name }));
      if (!positions.add([table, position])) attempt(() => refuse("archive.positionTwice", { record, position }));
    });
    // Different positions, each under the count: every one from 0 on, so a table has a first field.
    await each(fields, ({ id: record, tableId, position }) => {
      const table = this.#tables.place(tableId);
      const last = this.#counts[table]! - 1;
      if (table !== -1 && position > last) attempt(() => refuse("archive.position", { record, position, last }));
    });
  }
}

/** The tables of the files, as their rows are read, and those of the rows, once they all are. */
export function tablesOf(ids: Record<Kind, Ids>): { tableOfFile: TableOfFile; tableOfRow: TableOfRow } {
  /** One more than a table's place, as 0 is none. */
  const table = (place: number) => (place === 0 ? undefined : ids.tables.at(place - 1));
  const tablesOfFiles = new Uint32Array(ids.files.size);
  return {
    tableOfFile: {
      get: (id) => table(tablesOfFiles[ids.files.place(id)]!),
      set: (id, name) => (tablesOfFiles[ids.files.place(id)] = ids.tables.place(name) + 1),
    },
    tableOfRow: { get: (id) => table(ids.rows.get(id) ?? 0) },
  };
}
