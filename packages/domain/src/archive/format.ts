import { MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { z } from "zod";
import { type Cell, CELL_LIMITS, cellSchema, Choices, FIELD_TYPES, IMAGE_TYPES, MAX_FILE_NAME, Name } from "../data/fields.ts";
import { type MessageKey, type MessageValues, SayError } from "../messages/index.ts";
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
/** The tables, fields and files entries, which the reader holds whole: 100,000 file records take about 20 MiB. */
export const MAX_HELD_BYTES = 64 * MIB;
/** The default files quota (10 GiB), a full rows entry (4 GiB), and room for the rest. */
export const MAX_TOTAL_BYTES = 16 * GIB;
/** A row with every one of its 200 fields a full long text (100,000 characters) is about 20 MB. The manifest, one line too, takes about 15 MB for `MAX_ENTRIES`. */
export const MAX_LINE_BYTES = 32 * MIB;
/** The reader holds every row's id, to check what names it: about 200 MB of memory for this many. */
export const MAX_ROWS = 2_000_000;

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
  return name === recordsEntry("rows") ? MAX_ENTRY_BYTES : MAX_HELD_BYTES;
}

/** An object with these keys only. Zod drops a `__proto__` key without a word: it is refused here like any other. */
const only = <S extends z.ZodRawShape>(shape: S) =>
  z.preprocess((value, ctx) => {
    if (typeof value === "object" && value !== null && Object.hasOwn(value, "__proto__"))
      ctx.addIssue({ code: "unrecognized_keys", keys: ["__proto__"], input: value as Record<string, unknown> });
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
  choices: z.array(only({ id: z.string(), label: z.string() })).pipe(Choices),
  position: z.int().min(0),
  referencesTableId: z.string().regex(ID.table).nullable(),
})
  .refine((f) => f.type === "single-select" || f.choices.length === 0, { path: ["choices"] })
  .refine((f) => (f.type === "reference") === (f.referencesTableId !== null), { path: ["referencesTableId"] });
/** Its cells are checked by `checkCells`, against its table's fields. */
export const RowRecord = only({
  id: z.string().regex(ID.row),
  tableId: z.string().regex(ID.table),
  cells: z.custom<Record<string, Cell>>((cells) => typeof cells === "object" && cells !== null && !Array.isArray(cells)),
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
  entries: z.array(only({ name: z.string(), size: Count, sha256: z.string().regex(/^[0-9a-f]{64}$/) })),
});
export type Manifest = z.infer<typeof Manifest>;

export type ArchiveTable = z.infer<typeof TableRecord>;
export type ArchiveField = z.infer<typeof FieldRecord>;
export type ArchiveRow = z.infer<typeof RowRecord>;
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
  if (issue.code === "too_big") return refuse("archive.limit", { record, at, max: Number(issue.maximum) });
  return refuse("archive.record", { record, at });
}

/** What a field's cell holds in an archive: ids of the archive where the product has its own, any other value as the product stores it. */
function archiveCell(field: ArchiveField): z.ZodType<Cell> {
  if (field.type === "reference") return z.string().regex(ID.row).nullable();
  if (field.type === "attachment") return z.array(z.string().regex(ID.file)).max(CELL_LIMITS.attachments).nullable();
  return cellSchema(field);
}

export type Fields = Map<string, { field: ArchiveField; cell: z.ZodType<Cell> }>;
export const fieldsById = (fields: ArchiveField[]): Fields => new Map(fields.map((field) => [field.id, { field, cell: archiveCell(field) }]));

/** Checks that each cell is of a field of the row's table, and holds a value that field takes. */
export function checkCells(row: ArchiveRow, fields: Fields): void {
  for (const [id, value] of Object.entries(row.cells)) {
    const known = fields.get(id);
    if (known?.field.tableId !== row.tableId) return refuse("archive.noField", { record: row.id, id: oneLine(id) });
    const issue = known.cell.safeParse(value).error?.issues[0];
    if (issue?.code === "too_big") refuse("archive.limit", { record: row.id, at: known.field.name, max: Number(issue.maximum) });
    if (issue) refuse("archive.cell", { record: row.id, field: known.field.name });
  }
}
