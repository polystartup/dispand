import { z } from "zod";
import {
  type Cell,
  CELL_LIMITS,
  cellSchema,
  Choices,
  FIELD_TYPES,
  type FieldType,
  IMAGE_TYPES,
  MAX_CHOICES,
  MAX_FIELDS,
  MAX_FILE_NAME,
  Name,
} from "../data/fields.ts";
import { isMessageKey, type MessageKey, type MessageValues, SayError } from "../messages/index.ts";
import { MAX_RUNNER_BYTES } from "../plugins/fs.ts";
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
/** The largest file the product keeps: one of a plugin's native files, all of which may take this. An upload has 10 MiB. */
const MAX_FILE_BYTES = MAX_RUNNER_BYTES;
/** The tables and fields entries, which the reader holds whole: 500 tables of `MAX_FIELDS` take 17 MB, with room for some 300,000 choices. */
export const MAX_HELD_BYTES = 32 * MIB;
/** Any entry of the setup but the large ones: the reader holds none of it, so this bounds its time alone. */
export const MAX_SETUP_BYTES = 64 * MIB;
/** The files entry: a record takes at most 1,684 bytes, with a name of 255 characters each escaped in six. */
export const MAX_FILES_BYTES = MAX_ENTRIES * 2048;
/** The default files quota (10 GiB), a full rows entry (4 GiB), and room for the rest. */
export const MAX_TOTAL_BYTES = 16 * GIB;
/** The largest cell, a long text of 100,000 characters each escaped in six bytes, is 600,002. A row past this is several lines. */
export const MAX_LINE_BYTES = MIB;
/** The lists and objects of one line at most: a row's own, its cells, and a list of files in each. A field has fewer, for its choices. */
export const MAX_LINE_LISTS = 2 + MAX_FIELDS;
/**
 * The characters of one record's texts, its parts together, each two bytes of memory at most. The largest is a change, whose
 * cells before and after are twice `MAX_FIELDS` of the largest.
 */
export const MAX_RECORD_CHARACTERS = 2 * MAX_FIELDS * CELL_LIMITS["long-text"] + MIB;
/**
 * The values of one record, its parts together, counted as its lists, objects, commas and keys. An object of one key takes
 * eight bytes of text and 160 of memory, so a ceiling on text alone doesn't bound what a record takes. The product's largest
 * is a tool's actions, about 200,000 where one message of its server holds them (`MAX_MESSAGE_VALUES`, without their keys);
 * then a change that waits for `MAX_RECORDS` triggers, 110,000.
 */
export const MAX_RECORD_VALUES = 400_000;
/**
 * The values of what the reader holds whole, counted alike: the tables, fields and files. `MAX_ALL_FIELDS` fields have 1.7
 * million and as many files 1.2: all of both, or some 250,000 choices with either.
 */
export const MAX_HELD_VALUES = 3_000_000;
/** The manifest is one line, of about 15 MB for `MAX_ENTRIES`. */
export const MAX_MANIFEST_BYTES = 32 * MIB;
/** The reader keeps every row's id and table, to check what names it: about 50 MB of memory for this many. */
export const MAX_ROWS = 2_000_000;
/** The product sets no limit. Its Data page lists every table at once, and stops being of use long before this many. */
export const MAX_TABLES = 10_000;
/** Of all tables together, the reader holding every one: ten a table for `MAX_TABLES`, or 500 tables of `MAX_FIELDS`. */
export const MAX_ALL_FIELDS = 100_000;

/** Of each kind of the setup but those below. The product sets no limit, and lists each of them at once. */
export const MAX_RECORDS = 100_000;
/** 500 agents, each with a decision on 1,000 actions. */
const MAX_DECISIONS = 500_000;
/** A poll's items stay for good, so none is taken for new. The reader keeps each one's id and a hash: about 50 MB of memory for this many. */
const MAX_ITEMS = 1_000_000;

/** What `workspace/` held first. */
const DATA_KINDS = ["tables", "fields", "rows", "files"] as const;
/** The setup, each kind after those most of its records name. An archive may have none of them. */
export const SETUP_KINDS = [
  "people",
  "invitations",
  "runners",
  "harnesses",
  "marketplaces",
  "plugins",
  "tools",
  "skills",
  "agents",
  "triggers",
  "items",
  "changes",
  "workflows",
  "pages",
  "memories",
  "settings",
  "budgets",
  "prices",
  "decisions",
  "secrets",
] as const;
export const KINDS = [...DATA_KINDS, ...SETUP_KINDS] as const;
export type Kind = (typeof KINDS)[number];
export type SetupKind = (typeof SETUP_KINDS)[number];

export const MANIFEST = "manifest.json";
export const README = "README.txt";
/** The secrets are apart from the rest, so that whoever opens the archive sees where they are. */
export const recordsEntry = (kind: Kind) => (kind === "secrets" ? "secrets/secrets.jsonl" : `workspace/${kind}.jsonl`);
export const fileEntry = (id: string) => `files/${id}`;

/** The entries as large as the rows': the workspace's own pages may take 600 MB in Chinese, `MAX_PAGES` of `KEPT_VERSIONS` versions. */
const LARGE = new Set<string>((["rows", "items", "changes", "pages"] as const).map(recordsEntry));
const DATA = new Set<string>(DATA_KINDS.map(recordsEntry));

/** What an id of each kind looks like: its prefix says which. */
export const ID = Object.fromEntries(
  Object.entries({
    tables: "t",
    fields: "f",
    rows: "r",
    files: "a",
    people: "p",
    invitations: "in",
    runners: "rn",
    harnesses: "h",
    marketplaces: "mk",
    plugins: "pl",
    tools: "tl",
    skills: "sk",
    agents: "ag",
    triggers: "tr",
    items: "it",
    changes: "ch",
    workflows: "w",
    pages: "pg",
    memories: "me",
    settings: "st",
    budgets: "b",
    prices: "pr",
    decisions: "d",
    secrets: "s",
  } satisfies Record<Kind, string>).map(([kind, prefix]) => [kind, new RegExp(`^${prefix}[1-9]\\d{0,14}$`)]),
) as Record<Kind, RegExp>;
/** The kind an id is of, by its prefix; undefined for what isn't an id as the format writes it. */
export const kindOf = (id: unknown): Kind | undefined => (typeof id === "string" ? KINDS.find((kind) => ID[kind].test(id)) : undefined);
/** An id of a record of `kind`. Each place that holds one is in `IDS` (`ids.ts`), which the reader checks. */
export const Id = (kind: Kind) => z.string().regex(ID[kind]);

/** Whether the format writes an entry of this name: a name is matched whole, and never used as a path. */
export const isEntryName = (name: string) =>
  name === README || KINDS.some((kind) => name === recordsEntry(kind)) || (name.startsWith("files/") && ID.files.test(name.slice("files/".length)));

/** The most bytes an entry of this name may have. */
export function maxBytes(name: string): number {
  if (name.startsWith("files/")) return MAX_FILE_BYTES;
  if (name === recordsEntry("files")) return MAX_FILES_BYTES;
  if (LARGE.has(name)) return MAX_ENTRY_BYTES;
  return name === README || DATA.has(name) ? MAX_HELD_BYTES : MAX_SETUP_BYTES;
}

/** The most records of each kind, and what says so. Each file has an entry too. */
const MOST: Record<(typeof DATA_KINDS)[number], [MessageKey, number]> = {
  tables: ["archive.tooManyTables", MAX_TABLES],
  fields: ["archive.tooManyFields", MAX_ALL_FIELDS],
  rows: ["archive.tooManyRows", MAX_ROWS],
  files: ["archive.tooManyEntries", MAX_ENTRIES],
};
const MOST_SETUP: Partial<Record<SetupKind, number>> = { items: MAX_ITEMS, changes: MAX_ITEMS, decisions: MAX_DECISIONS, settings: 1 };
/** Whether the kind is of the workspace's data, not of its setup. */
export const isData = (kind: Kind): kind is (typeof DATA_KINDS)[number] => kind in MOST;
export function checkCount(kind: Kind, count: number): void {
  if (isData(kind)) {
    const [key, max] = MOST[kind];
    if (count > max) refuse(key, { max });
    return;
  }
  const max = MOST_SETUP[kind] ?? MAX_RECORDS;
  if (count > max) refuse("archive.tooManyRecords", { max, entry: recordsEntry(kind) });
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The form of a discriminated union that `value` says it has. */
const formOf = (union: z.core.$ZodDiscriminatedUnion, value: Record<string, unknown>) => {
  const { options, discriminator } = union._zod.def;
  return options.find((option) => option._zod.propValues?.[discriminator]?.has(value[discriminator] as string));
};

/** The keys `value` may have under `schema`; undefined when it is of no form there, which the schema says itself. */
function shapeOf(schema: z.core.$ZodType | undefined, value: Record<string, unknown>): z.core.$ZodShape | undefined {
  if (schema instanceof z.core.$ZodDiscriminatedUnion) return shapeOf(formOf(schema, value), value);
  return schema instanceof z.core.$ZodObject ? schema._zod.def.shape : undefined;
}

/** `schema`, its value refused at its first key the schema doesn't have: Zod lists them all, however many, and drops a `__proto__` without a word. */
const known = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value, ctx) => {
    if (!isObject(value)) return value;
    const shape = shapeOf(schema, value);
    for (const key in value) {
      if (!shape || Object.hasOwn(shape, key)) continue;
      ctx.addIssue({ code: "unrecognized_keys", keys: [key], input: value });
      // Zod goes on to the schema below after this issue: with nothing to read, it lists no key.
      return undefined;
    }
    return value;
  }, schema);
/** An object with these keys only. */
export const only = <S extends z.ZodRawShape>(shape: S) => known(z.strictObject(shape));
/** An object of one of these forms, told apart by `key`, with that form's keys only. */
export const oneOf = <const O extends readonly [z.core.$ZodTypeDiscriminable, ...z.core.$ZodTypeDiscriminable[]]>(key: string, forms: O) =>
  known(z.discriminatedUnion(key, forms));

/** Every key a record of `schema` may have at its top, of any of its forms: which form it is may be said in a later part. */
export function topKeys(schema: z.core.$ZodType): string[] {
  if (schema instanceof z.core.$ZodPipe) return topKeys(schema._zod.def.out);
  if (schema instanceof z.core.$ZodUnion) return schema._zod.def.options.flatMap(topKeys);
  return schema instanceof z.core.$ZodObject ? Object.keys(schema._zod.def.shape) : [];
}

/** `value` made of the keys `schema` has, at every depth, so nothing else an object carries is written. Not checked. */
export function pick(schema: z.core.$ZodType, value: unknown): unknown {
  if (schema instanceof z.core.$ZodPipe) return pick(schema._zod.def.in instanceof z.core.$ZodTransform ? schema._zod.def.out : schema._zod.def.in, value);
  if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodNullable || schema instanceof z.core.$ZodDefault)
    return pick(schema._zod.def.innerType, value);
  if (schema instanceof z.core.$ZodArray) return Array.isArray(value) ? value.map((item) => pick(schema._zod.def.element, item)) : value;
  if (schema instanceof z.core.$ZodDiscriminatedUnion) {
    const form = isObject(value) ? formOf(schema, value) : undefined;
    return form ? pick(form, value) : value;
  }
  // The first form that takes it.
  if (schema instanceof z.core.$ZodUnion) {
    const picked = schema._zod.def.options.map((option) => [option, pick(option, value)] as const);
    return picked.find(([option, made]) => z.core.safeParse(option, made).success)?.[1] ?? value;
  }
  if (!(schema instanceof z.core.$ZodObject) || !isObject(value)) return value;
  const { shape } = schema._zod.def;
  return Object.fromEntries(
    Object.keys(shape)
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, pick(shape[key]!, value[key])]),
  );
}

/** Whose it is, by the id of their record; null once they are gone. */
export const Person = Id("people").nullable();

export const TableRecord = only({
  id: Id("tables"),
  ownerId: Person,
  name: Name,
  /** Each write of its rows is recorded as an event; only such a table is nested. */
  primitive: z.boolean(),
  /** For a nested table, its reference field that names the parent table's rows, and whether every row must name one. */
  parentFieldId: Id("fields").nullable(),
  parentRequired: z.boolean(),
});
export const FieldRecord = only({
  id: Id("fields"),
  ownerId: Person,
  tableId: Id("tables"),
  name: Name,
  type: z.enum(FIELD_TYPES),
  choices: z
    .array(only({ id: z.string(), label: z.string() }))
    .max(MAX_CHOICES)
    .pipe(Choices),
  // As the database stores it, a 32-bit integer.
  position: z.int32().min(0),
  referencesTableId: Id("tables").nullable(),
})
  .refine((f) => f.type === "single-select" || f.choices.length === 0, { path: ["choices"] })
  .refine((f) => (f.type === "reference") === (f.referencesTableId !== null), { path: ["referencesTableId"] });
/** A time as the database stores it, to the microsecond, from year 1000 on: the product shows no earlier year right. */
export const Time = z.iso.datetime().regex(/^(?!0).{19}(\.\d{1,6})?Z$/);
/** By field id. Checked by `checkCells`, against its table's fields. */
export const Cells = z.custom<Record<string, Cell>>(isObject);
export const RowRecord = only({
  id: Id("rows"),
  tableId: Id("tables"),
  /** Whose the row is, and when it was made and last changed, in its first part only: `checkFirst`. */
  ownerId: Person,
  createdAt: Time,
  updatedAt: Time,
  cells: Cells,
});
export const FileRecord = only({
  id: Id("files"),
  /** Who uploaded it; null too for a skill's or a plugin's, which nobody did. */
  ownerId: Person,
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
  counts: only({
    ...({ tables: Count, fields: Count, rows: Count, files: Count } satisfies Record<(typeof DATA_KINDS)[number], typeof Count>),
    // Absent with its entry.
    ...(Object.fromEntries(SETUP_KINDS.map((kind) => [kind, Count.optional()])) as Record<SetupKind, z.ZodOptional<typeof Count>>),
  }),
  entries: z
    .array(only({ name: z.string(), size: Count, sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .max(MAX_ENTRIES, "archive.tooManyEntries" satisfies MessageKey),
});
export type Manifest = z.infer<typeof Manifest>;

export type ArchiveTable = z.infer<typeof TableRecord>;
export type ArchiveField = z.infer<typeof FieldRecord>;
export type ArchiveRow = z.infer<typeof RowRecord>;
/** What a row's checks read of it, or of a change of one. */
export type RowCells = Pick<ArchiveRow, "id" | "tableId" | "cells">;
export type ArchiveFile = Omit<z.infer<typeof FileRecord>, "entry"> & { bytes: AsyncIterable<Uint8Array> };
/** The data an archive holds; its setup is `SetupModel` (`setup.ts`). Rows and files' bytes are streams, so a large workspace is never held whole. */
export type ArchiveModel = { workspace: string; tables: ArchiveTable[]; fields: ArchiveField[]; rows: AsyncIterable<ArchiveRow>; files: ArchiveFile[] };

/** Stops on a problem. A name or key an archive gives goes through `oneLine` first, so it stays short. */
export function refuse(key: MessageKey, values?: MessageValues): never {
  throw new SayError(key, values);
}

/** The record as its schema reads it; `record` names it in the problem. */
export function parseRecord<T>(schema: z.ZodType<T>, raw: unknown, record: string): T {
  let parsed;
  try {
    parsed = schema.safeParse(raw);
  } catch (err) {
    // JSON nested too deep to be measured.
    if (err instanceof RangeError) return refuse("archive.notJson", { record });
    throw err;
  }
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const at = oneLine(issue.path.join("."));
  if (issue.code === "unrecognized_keys") return refuse("archive.unknownKey", { record, key: oneLine(issue.keys[0]!) });
  if (at === "") return refuse("archive.notJson", { record });
  // Another key is a procedure's own, whose sentence has other values.
  if (issue.code === "too_big" && issue.message.startsWith("archive.") && isMessageKey(issue.message))
    return refuse(issue.message, { max: Number(issue.maximum) });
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
  reference: Id("rows").nullable(),
  attachment: z.array(Id("files")).max(CELL_LIMITS.attachments).nullable(),
} satisfies Record<FieldType, z.ZodType<Cell>>;

/** How many of a file's first bytes tell its image type (`detectImage`). */
const HEAD_BYTES = 12;

/** The bytes as they come, and once read, their first ones, which tell an image. */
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

/** Checks that a file given as an image is the one its first bytes gave (`detectImage`): only a sniffed image is ever shown inline. */
export function checkImage(entry: string, mediaType: string, detected: string | null | undefined): void {
  if (mediaType !== "application/octet-stream" && detected !== mediaType) refuse("archive.notImage", { entry });
}

/** What a row's first part gives, and no other. */
export const FIRST = ["ownerId", "createdAt", "updatedAt"] as const;
/** Checks that the first part of a row in several gives whose it is and both its times, and that a later one gives none. */
export function checkFirst(part: Record<string, unknown>, record: string, first: boolean): void {
  for (const at of FIRST) if ((part[at] !== undefined) !== first) refuse("archive.record", { record, at });
}

/** What is wrong with a cell for its field: over a limit, or of another form; undefined when the field takes it. */
export function cellIssue(field: ArchiveField, value: unknown): { max?: number } | undefined {
  const issue = CELLS[field.type].safeParse(value).error?.issues[0];
  if (issue?.code === "too_big") return { max: Number(issue.maximum) };
  const chosen = field.type !== "single-select" || value === null || field.choices.some((c) => c.id === value);
  return issue || !chosen ? {} : undefined;
}

/** Checks that each cell is of a field of the row's table, and holds a value that field takes. */
export function checkCells(row: RowCells, fields: Map<string, ArchiveField>): void {
  // Key by key, never a list of them all: the first that is no field ends it.
  for (const id in row.cells) {
    const field = fields.get(id);
    if (field?.tableId !== row.tableId) return refuse("archive.noField", { record: row.id, id: oneLine(id) });
    const issue = cellIssue(field, row.cells[id]);
    if (issue?.max !== undefined) refuse("archive.limit", { record: row.id, at: field.name, max: issue.max });
    if (issue) refuse("archive.cell", { record: row.id, field: field.name });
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
