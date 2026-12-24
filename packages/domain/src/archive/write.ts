import { createHash } from "node:crypto";
import type { z } from "zod";
import type { EntryWriter } from "./entries.ts";
import {
  type ArchiveModel,
  type ArchiveRow,
  checkCells,
  checkCount,
  FieldRecord,
  fileEntry,
  FileRecord,
  FORMAT,
  type Kind,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_LINE_BYTES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  README,
  recordsEntry,
  refuse,
  type RowPart,
  RowRecord,
  TableRecord,
} from "./format.ts";

const README_TEXT = `This is an archive of a Dispand workspace. Load it into an empty workspace of another Dispand install.

manifest.json           what the archive holds: its format, how many records of each kind, and each entry's size and SHA-256
workspace/tables.jsonl  the tables, one JSON record per line
workspace/fields.jsonl  the tables' fields
workspace/rows.jsonl    the tables' rows, with their cells by field id; a large row is several records, all but its last with "more"
workspace/files.jsonl   the files in cells: name, media type and size
files/                  each file's bytes, under its id in the archive

The ids are the archive's own. It holds no password, key or token, and no one's account.
`;

/**
 * Writes the model as an archive, its manifest last. Each record is made of the keys the format has, one by one, and
 * checked as the reader will check it, so nothing else an object carries is written. What records name (a row, a file) is
 * the caller's to keep whole. Throws a `SayError` on what the reader would refuse; what was added by then is no archive.
 */
export async function writeArchive(out: EntryWriter, model: ArchiveModel, writtenBy: string): Promise<void> {
  const entries = new Map<string, Manifest["entries"][number]>();
  const counts: Manifest["counts"] = { tables: 0, fields: 0, rows: 0, files: 0 };
  let total = 0;

  async function add(name: string, source: AsyncIterable<Uint8Array>) {
    if (entries.has(name)) refuse("archive.twice", { record: name });
    if (entries.size >= MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
    const hash = createHash("sha256");
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        total += chunk.length;
        if (size > maxBytes(name)) refuse("archive.tooLarge", { entry: name, max: maxBytes(name) });
        if (total > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
        hash.update(chunk);
        yield chunk;
      }
    }
    await out.add(name, measured());
    entries.set(name, { name, size, sha256: hash.digest("hex") });
    return size;
  }

  /** One kind's entry, a line per item. `pick` names each key the record has. */
  async function addRecords<T extends { id: string }, R>(kind: Kind, items: Iterable<T> | AsyncIterable<T>, schema: z.ZodType<R>, pick: (item: T) => R) {
    async function* lines() {
      for await (const item of items) {
        const line = encode(`${JSON.stringify(parseRecord(schema, pick(item), item.id))}\n`);
        if (line.length > MAX_LINE_BYTES) refuse("archive.lineTooLong", { record: item.id, max: MAX_LINE_BYTES });
        checkCount(kind, ++counts[kind]);
        yield line;
      }
    }
    await add(recordsEntry(kind), lines());
  }

  await add(README, once(encode(README_TEXT)));
  await addRecords("tables", model.tables, TableRecord, ({ id, name, primitive, parentFieldId, parentRequired }) => ({
    id,
    name,
    primitive,
    parentFieldId,
    parentRequired,
  }));
  await addRecords("fields", model.fields, FieldRecord, ({ id, tableId, name, type, choices, position, referencesTableId }) => ({
    id,
    tableId,
    name,
    type,
    choices: choices.map((c) => ({ id: c.id, label: c.label })),
    position,
    referencesTableId,
  }));
  const fields = new Map(model.fields.map((f) => [f.id, f]));
  async function* rowParts() {
    for await (const row of model.rows) {
      checkCells(row, fields);
      yield* partsOf(row);
    }
  }
  await addRecords("rows", rowParts(), RowRecord, (part) => part);
  await addRecords("files", model.files, FileRecord, ({ id, name, mediaType, size }) => ({ id, name, mediaType, size, entry: fileEntry(id) }));
  for (const file of model.files) {
    const entry = fileEntry(file.id);
    if ((await add(entry, file.bytes)) !== file.size) refuse("archive.size", { entry });
  }

  const manifest = { format: FORMAT, writtenBy, createdAt: new Date().toISOString(), workspace: model.workspace, counts, entries: [...entries.values()] };
  await out.add(MANIFEST, encode(`${JSON.stringify(parseRecord(Manifest, manifest, MANIFEST))}\n`));
}

/** The records of a row whose cells are checked: one, or as few as hold it in order when it would pass the ceiling of a line. */
function* partsOf({ id, tableId, cells }: ArchiveRow): Generator<RowPart> {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  // Each cell with its colon, and its comma or the line feed.
  const sized = Object.entries(cells).map(([field, cell]) => ({ field, cell, size: bytes(field) + bytes(cell) + 2 }));
  if (bytes({ id, tableId, cells: {} }) + sized.reduce((n, c) => n + c.size, 0) <= MAX_LINE_BYTES) {
    yield { id, tableId, cells };
    return;
  }
  const empty = bytes({ id, tableId, cells: {}, more: true });
  let part: ArchiveRow["cells"] = {};
  let size = empty;
  for (const c of sized) {
    if (size > empty && size + c.size > MAX_LINE_BYTES) {
      yield { id, tableId, cells: part, more: true };
      part = {};
      size = empty;
    }
    part[c.field] = c.cell;
    size += c.size;
  }
  yield { id, tableId, cells: part };
}

const encode = (text: string) => new TextEncoder().encode(text);
async function* once(bytes: Uint8Array) {
  yield bytes;
}
