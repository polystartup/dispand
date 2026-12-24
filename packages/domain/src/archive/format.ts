import { MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { z } from "zod";
import {
  type Cell,
  CELL_LIMITS,
  cellSchema,
  Choices,
  databaseLower,
  FIELD_TYPES,
  type FieldType,
  IMAGE_TYPES,
  MAX_CHOICES,
  MAX_FIELDS,
  MAX_FILE_NAME,
  Name,
} from "../data/fields.ts";
import { detectImage } from "../data/files.ts";
import { isMessageKey, type MessageKey, type MessageValues, SayError } from "../messages/index.ts";
import { DisplayName, oneLine, StorableText } from "../text.ts";

// The workspace archive's layout, records and ceilings (`docs/architecture/workspace-archive.md`).
// Pure: the writer and the reader check every record with the same schemas, which take the limits
// of the procedures that make those things by hand.

/** The archive format's own version: up by one only when what a record means changes, with a step in `upgrades.ts`. */
export const FORMAT = 1;

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** An organization's default files quota (10 GiB) in files of 100 KiB on average is about 100,000 of them. */
export const MAX_ENTRIES = 100_000;
/** The rows entry, the only large one: `MAX_ROWS` rows of 2 KiB each. A file has its own limit, `MAX_FILE_BYTES`. */
export const MAX_ENTRY_BYTES = 4 * GIB;
/** The tables and fields entries, which the reader holds whole. */
export const MAX_HELD_BYTES = 64 * MIB;
/** The files entry: a record takes at most 1,654 bytes, with a name of 255 characters each escaped in six. */
export const MAX_FILES_BYTES = MAX_ENTRIES * 2048;
/** The default files quota (10 GiB), a full rows entry (4 GiB), and room for the rest. */
export const MAX_TOTAL_BYTES = 16 * GIB;
/** The largest cell, a long text of 100,000 characters each escaped in six bytes, is 600,002. A row past this is several lines. */
export const MAX_LINE_BYTES = MIB;
/** The lists and objects of one line at most: a row's own, its cells, and a list of files in each. A field has fewer, for its choices. */
export const MAX_LINE_LISTS = 2 + MAX_FIELDS;
/** The manifest is one line, of about 15 MB for `MAX_ENTRIES`. */
export const MAX_MANIFEST_BYTES = 32 * MIB;
/** The reader holds every row's id, to check what names it: about 200 MB of memory for this many. */
export const MAX_ROWS = 2_000_000;
/** The product sets no limit. Its Data page lists every table at once, and stops being of use long before this many. */
export const MAX_TABLES = 10_000;
/** Of all tables together, the reader holding every one: ten a table for `MAX_TABLES`, or 500 tables of `MAX_FIELDS`. */
export const MAX_ALL_FIELDS = 100_000;

export const KINDS = ["tables", "fields", "rows", "files"] as const;
export type Kind = (typeof KINDS)[number];

export const MANIFEST = "manifest.json";
export const README = "README.txt";
export const recordsEntry = (kind: Kind) => `workspace/${kind}.jsonl`;
export const fileEntry = (id: string) => `files/${id}`;

const ID = { table: /^t[1-9]\d{0,14}$/, field: /^f[1-9]\d{0,14}$/, row: /^r[1-9]\d{0,14}$/, file: /^a[1-9]\d{0,14}$/ };
/** An id as the format writes it, of any kind. */
export const isArchiveId = (id: unknown): id is string => typeof id === "string" && Object.values(ID).some((form) => form.test(id));

/** Whether the format writes an entry of this name: a name is matched whole, and never used as a path. */
export const isEntryName = (name: string) =>
  name === README || KINDS.some((kind) => name === recordsEntry(kind)) || (name.startsWith("files/") && ID.file.test(name.slice("files/".length)));

/** The most bytes an entry of this name may have. */
export function maxBytes(name: string): number {
  if (name.startsWith("files/")) return MAX_FILE_BYTES;
  if (name === recordsEntry("files")) return MAX_FILES_BYTES;
  return name === recordsEntry("rows") ? MAX_ENTRY_BYTES : MAX_HELD_BYTES;
}

/** The most records of each kind, and what says so. Each file has an entry too. */
const MOST: Record<Kind, [MessageKey, number]> = {
  tables: ["archive.tooManyTables", MAX_TABLES],
  fields: ["archive.tooManyFields", MAX_ALL_FIELDS],
  rows: ["archive.tooManyRows", MAX_ROWS],
  files: ["archive.tooManyEntries", MAX_ENTRIES],
};
export function checkCount(kind: Kind, count: number): void {
  const [key, max] = MOST[kind];
  if (count > max) refuse(key, { max });
}

/** An object with these keys only, refused at its first other key: Zod lists them all, however many, and drops a `__proto__` without a word. */
const only = <S extends z.ZodRawShape>(shape: S) =>
  z.preprocess((value, ctx) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    for (const key in value) {
      if (Object.hasOwn(shape, key)) continue;
      ctx.addIssue({ code: "unrecognized_keys", keys: [key], input: value as Record<string, unknown> });
      // Zod goes on to the schema below after this issue: with nothing to read, it lists no key.
      return undefined;
    }
    return value;
  }, z.strictObject(shape));

export const TableRecord = only({
  id: z.string().regex(ID.table),
  name: Name,
  /** Each write of its rows is recorded as an event; only such a table is nested. */
  primitive: z.boolean(),
  /** For a nested table, its reference field that names the parent table's rows, and whether every row must name one. */
  parentFieldId: z.string().regex(ID.field).nullable(),
  parentRequired: z.boolean(),
});
export const FieldRecord = only({
  id: z.string().regex(ID.field),
  tableId: z.string().regex(ID.table),
  name: Name,
  type: z.enum(FIELD_TYPES),
  choices: z
    .array(only({ id: z.string(), label: z.string() }))
    .max(MAX_CHOICES)
    .pipe(Choices),
  // As the database stores it, a 32-bit integer.
  position: z.int32().min(0),
  referencesTableId: z.string().regex(ID.table).nullable(),
})
  .refine((f) => f.type === "single-select" || f.choices.length === 0, { path: ["choices"] })
  .refine((f) => (f.type === "reference") === (f.referencesTableId !== null), { path: ["referencesTableId"] });
/** A time as the database stores it, to the microsecond, from year 1000 on: the product shows no earlier year right. */
const Time = z.iso.datetime().regex(/^(?!0).{19}(\.\d{1,6})?Z$/);
/** A row, or a part of one too large for a line. Its cells are checked by `checkCells`, against its table's fields. */
export const RowRecord = only({
  id: z.string().regex(ID.row),
  tableId: z.string().regex(ID.table),
  /** When the row was made and last changed, on its first record only: `checkTimes`. */
  createdAt: Time.optional(),
  updatedAt: Time.optional(),
  cells: z.custom<Record<string, Cell>>((cells) => typeof cells === "object" && cells !== null && !Array.isArray(cells)),
  /** The next record is the row's too, with others of its cells. */
  more: z.literal(true).optional(),
});
export const FileRecord = only({
  id: z.string().regex(ID.file),
  name: StorableText(MAX_FILE_NAME).min(1),
  mediaType: z.enum([...IMAGE_TYPES, "application/octet-stream"]),
  size: z.int().min(0).max(MAX_FILE_BYTES),
  entry: z.string(),
}).refine((f) => f.entry === fileEntry(f.id), { path: ["entry"] });

const Count = z.int().min(0);
export const Manifest = only({
  format: z.literal(FORMAT),
  writtenBy: StorableText(200).min(1),
  createdAt: z.iso.datetime(),
  workspace: DisplayName,
  counts: only({ tables: Count, fields: Count, rows: Count, files: Count } satisfies Record<Kind, typeof Count>),
  entries: z
    .array(only({ name: z.string(), size: Count, sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .max(MAX_ENTRIES, "archive.tooManyEntries" satisfies MessageKey),
});
export type Manifest = z.infer<typeof Manifest>;

export type ArchiveTable = z.infer<typeof TableRecord>;
export type ArchiveField = z.infer<typeof FieldRecord>;
export type RowPart = z.infer<typeof RowRecord>;
export type ArchiveRow = Required<Omit<RowPart, "more">>;
/** What a row and each part of one have. */
type RowCells = Pick<RowPart, "id" | "tableId" | "cells">;
export type ArchiveFile = Omit<z.infer<typeof FileRecord>, "entry"> & { bytes: AsyncIterable<Uint8Array> };
/** What an archive holds. Rows and files' bytes are streams, so a large workspace is never held whole. */
export type ArchiveModel = { workspace: string; tables: ArchiveTable[]; fields: ArchiveField[]; rows: AsyncIterable<ArchiveRow>; files: ArchiveFile[] };

/** Stops on a problem. A name or key an archive gives goes through `oneLine` first, so it stays short. */
export function refuse(key: MessageKey, values?: MessageValues): never {
  throw new SayError(key, values);
}

/** The record as its schema reads it; `record` names it in the problem. */
export function parseRecord<T>(schema: z.ZodType<T>, raw: unknown, record: string): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const at = issue.path.join(".");
  if (issue.code === "unrecognized_keys") return refuse("archive.unknownKey", { record, key: oneLine(issue.keys[0]!) });
  if (at === "") return refuse("archive.notJson", { record });
  if (issue.code === "too_big" && isMessageKey(issue.message)) return refuse(issue.message, { max: Number(issue.maximum) });
  if (issue.code === "too_big") return refuse("archive.limit", { record, at, max: Number(issue.maximum) });
  return refuse("archive.record", { record, at });
}

/**
 * What a cell of each type holds in an archive: ids of the archive where the product has its own, any other value as the
 * product stores it. One schema per type, not per field: an archive may have `MAX_ALL_FIELDS` of them.
 */
const CELLS = {
  ...(Object.fromEntries(FIELD_TYPES.map((type) => [type, cellSchema({ id: "", name: "", type, choices: [] })])) as Record<FieldType, z.ZodType<Cell>>),
  // Which choices it has is the field's own: `checkCells` looks among them.
  "single-select": z.string().nullable(),
  reference: z.string().regex(ID.row).nullable(),
  attachment: z.array(z.string().regex(ID.file)).max(CELL_LIMITS.attachments).nullable(),
} satisfies Record<FieldType, z.ZodType<Cell>>;

/** How many of a file's first bytes tell its image type (`detectImage`). */
const HEAD_BYTES = 12;

/** The bytes as they come, and once read, their first ones for `checkImage`. */
export function withHead(bytes: AsyncIterable<Uint8Array>): [AsyncGenerator<Uint8Array>, { head: Uint8Array }] {
  const tap = { head: new Uint8Array() };
  async function* read() {
    for await (const chunk of bytes) {
      if (tap.head.length < HEAD_BYTES) tap.head = Buffer.concat([tap.head, chunk.subarray(0, HEAD_BYTES - tap.head.length)]);
      yield chunk;
    }
  }
  return [read(), tap];
}

/** Checks that a file given as an image starts as that image does: only a sniffed image is ever shown inline. */
export function checkImage(entry: string, mediaType: string, head: Uint8Array): void {
  if (mediaType !== "application/octet-stream" && detectImage(head) !== mediaType) refuse("archive.notImage", { entry });
}

/** Checks that a row's first record gives both its times, and that a later part gives none. */
export function checkTimes(row: RowPart, first: boolean): void {
  for (const at of ["createdAt", "updatedAt"] as const) if ((row[at] !== undefined) !== first) refuse("archive.record", { record: row.id, at });
}

/** Checks that each cell is of a field of the row's table, and holds a value that field takes. */
export function checkCells(row: RowCells, fields: Map<string, ArchiveField>): void {
  // Key by key, never a list of them all: the first that is no field ends it.
  for (const id in row.cells) {
    const field = fields.get(id);
    if (field?.tableId !== row.tableId) return refuse("archive.noField", { record: row.id, id: oneLine(id) });
    const value = row.cells[id];
    const issue = CELLS[field.type].safeParse(value).error?.issues[0];
    if (issue?.code === "too_big") refuse("archive.limit", { record: row.id, at: field.name, max: Number(issue.maximum) });
    const chosen = field.type !== "single-select" || value === null || field.choices.some((c) => c.id === value);
    if (issue || !chosen) refuse("archive.cell", { record: row.id, field: field.name });
  }
}

/**
 * Checks that each file the cells name is there, and in the rows of one table only. `tableOfFile` keeps the table whose
 * rows first named each. The cells are checked.
 */
export function checkFiles(row: RowCells, fields: Map<string, ArchiveField>, files: Map<string, unknown>, tableOfFile: Map<string, string>): void {
  for (const [id, cell] of Object.entries(row.cells)) {
    if (!Array.isArray(cell)) continue;
    const { name: field, tableId } = fields.get(id)!;
    for (const file of cell) {
      if (!files.has(file)) refuse("archive.noFile", { record: row.id, field, id: file });
      if ((tableOfFile.get(file) ?? tableId) !== tableId) refuse("archive.fileOfOther", { record: row.id, field, id: file });
      tableOfFile.set(file, tableId);
    }
  }
}

/** Checks that a whole row names its parent, where its table asks for one. */
export function checkParent(row: RowCells, table: ArchiveTable, fields: Map<string, ArchiveField>): void {
  const parent = table.parentRequired && table.parentFieldId !== null ? fields.get(table.parentFieldId) : undefined;
  if (parent && (row.cells[parent.id] ?? null) === null) refuse("archive.parentRequired", { record: row.id, field: parent.name });
}

/** Runs one check, and says what to do with its problem: stop there, or keep it and go on. */
export type Attempt = (check: () => void) => void;

/** What tables and fields name, and the limits of a table's fields. The writer checks them too: an archive no install reads is of no use. */
export function checkTables(tables: Map<string, ArchiveTable>, fields: Map<string, ArchiveField>, attempt: Attempt) {
  const ofTable = new Map([...tables.keys()].map((id) => [id, { names: new Set<string>(), positions: new Set<number>(), count: 0 }]));
  for (const field of fields.values()) {
    const record = field.id;
    const taken = ofTable.get(field.tableId);
    if (!taken) {
      attempt(() => refuse("archive.noTable", { record, id: field.tableId }));
      continue;
    }
    // Said once per table, at the first field past the limit.
    if (++taken.count > MAX_FIELDS) {
      if (taken.count === MAX_FIELDS + 1) attempt(() => refuse("archive.fieldLimit", { record: field.tableId, max: MAX_FIELDS }));
      continue;
    }
    const name = databaseLower(field.name);
    if (taken.names.has(name)) attempt(() => refuse("archive.nameTwice", { record, table: tables.get(field.tableId)!.name, name: field.name }));
    if (taken.positions.has(field.position)) attempt(() => refuse("archive.positionTwice", { record, position: field.position }));
    taken.names.add(name);
    taken.positions.add(field.position);
    const named = field.referencesTableId;
    if (named !== null && !tables.has(named)) attempt(() => refuse("archive.noTable", { record, id: named }));
  }
  // Different positions, each under the count: every one from 0 on, so a table has a first field.
  for (const { id: record, tableId, position } of fields.values()) {
    const last = (ofTable.get(tableId)?.count ?? Infinity) - 1;
    if (position > last) attempt(() => refuse("archive.position", { record, position, last }));
  }
  for (const table of tables.values()) {
    if (ofTable.get(table.id)!.count === 0) attempt(() => refuse("archive.noFields", { record: table.id }));
    if (table.parentFieldId === null) continue;
    const parent = fields.get(table.parentFieldId);
    const nests = table.primitive && parent?.tableId === table.id && parent.type === "reference" && parent.referencesTableId !== table.id;
    if (!nests) attempt(() => refuse("archive.parent", { record: table.id }));
  }
}
