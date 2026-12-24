import { createHash } from "node:crypto";
import type { EntryWriter } from "./entries.ts";
import {
  type ArchiveModel,
  type ArchiveRow,
  checkCells,
  checkCount,
  checkFiles,
  checkImage,
  checkParent,
  checkTimes,
  FieldRecord,
  fileEntry,
  FileRecord,
  FORMAT,
  isHeldSetup,
  type Kind,
  KINDS,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_LINE_BYTES,
  MAX_SETUP_BYTES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  pick,
  README,
  recordsEntry,
  refuse,
  type RowPart,
  RowRecord,
  SETUP_KINDS,
  TableRecord,
  withHead,
} from "./format.ts";
import { checkTables } from "./checks.ts";
import type { Has } from "./ids.ts";
import { SETUP, type SetupModel } from "./setup.ts";

const README_TEXT = `This is an archive of a Dispand workspace. Load it into an empty workspace of another Dispand install.

IT HOLDS THE WORKSPACE'S SECRETS, readable: model keys, tools' credentials and sign-ins, mailbox passwords. Whoever reads
secrets/secrets.jsonl can use them. Keep the archive encrypted, and never pass on what was taken out of it.

manifest.json               what the archive holds: its format, how many records of each kind, and each entry's size and SHA-256
workspace/tables.jsonl      the tables, one JSON record per line
workspace/fields.jsonl      the tables' fields
workspace/rows.jsonl        the tables' rows, with when each was made and last changed, and their cells by field id; a large row is several records, all but its last with "more"
workspace/files.jsonl       the files in cells, skills and plugins: name, media type and size
files/                      each file's bytes, under its id in the archive
workspace/people.jsonl      who made what the records say: a name and an e-mail address
workspace/runners.jsonl     the machines to pair again, by name
workspace/harnesses.jsonl   the models and CLIs agents work with
workspace/marketplaces.jsonl, plugins.jsonl, skills.jsonl, tools.jsonl
workspace/agents.jsonl      the agents, with their settings
workspace/triggers.jsonl    what starts them, with when each is due
workspace/items.jsonl       what polls and webhooks have seen
workspace/changes.jsonl     the changes of rows that triggers still have to see
workspace/workflows.jsonl   the workflows, with their schedules
workspace/pages.jsonl       the shared pages, with what each approval allowed
workspace/memories.jsonl    the shared memory
workspace/settings.jsonl, budgets.jsonl, prices.jsonl, decisions.jsonl
secrets/secrets.jsonl       the secrets, each with the record it is of

The ids are the archive's own. It holds no one's account, password to Dispand or session, and no runner's or Job's token.
`;

/**
 * Writes the model as an archive, its manifest last. Each record is made of the keys the format has, one by one, and
 * checked as the reader will check it, so nothing else an object carries is written. Tables and fields are checked against
 * each other before anything is written. That a row's id is its own, that a row a reference names is there, and what the
 * setup's records name, is the caller's to ensure. A secret is written as the caller opened it: the archive is only ever
 * written inside an encrypted container. Throws a `SayError` on what the reader would refuse; what was added by then is no
 * archive.
 */
export async function writeArchive(out: EntryWriter, model: ArchiveModel & Partial<SetupModel>, writtenBy: string): Promise<void> {
  const entries = new Map<string, Manifest["entries"][number]>();
  const counts: Manifest["counts"] = { tables: 0, fields: 0, rows: 0, files: 0 };
  let total = 0;
  let setup = 0;

  async function add(name: string, source: AsyncIterable<Uint8Array>) {
    if (entries.has(name)) refuse("archive.twice", { record: name });
    if (entries.size >= MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
    const hash = createHash("sha256");
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        total += chunk.length;
        if (isHeldSetup(name)) setup += chunk.length;
        if (size > maxBytes(name)) refuse("archive.tooLarge", { entry: name, max: maxBytes(name) });
        if (total > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
        if (setup > MAX_SETUP_BYTES) refuse("archive.tooLargeSetup", { max: MAX_SETUP_BYTES });
        hash.update(chunk);
        yield chunk;
      }
    }
    await out.add(name, measured());
    entries.set(name, { name, size, sha256: hash.digest("hex") });
    return size;
  }

  /** One kind's entry, a line per record, each already as its schema reads it. */
  async function addRecords(kind: Kind, records: Iterable<{ id: string }> | AsyncIterable<{ id: string }>) {
    async function* lines() {
      for await (const record of records) {
        const line = encode(`${JSON.stringify(record)}\n`);
        if (line.length > MAX_LINE_BYTES) refuse("archive.lineTooLong", { record: record.id, max: MAX_LINE_BYTES });
        checkCount(kind, (counts[kind] = (counts[kind] ?? 0) + 1));
        yield line;
      }
    }
    counts[kind] ??= 0;
    await add(recordsEntry(kind), lines());
  }

  // What is held whole is checked first: a name to change is said before anything is written.
  for (const kind of ["tables", "fields"] as const) checkCount(kind, model[kind].length);
  // The README and each kind's records have an entry too.
  if (1 + KINDS.length + model.files.length > MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
  const tables = byId(
    model.tables.map(({ id, name, primitive, parentFieldId, parentRequired }) =>
      parseRecord(TableRecord, { id, name, primitive, parentFieldId, parentRequired }, id),
    ),
  );
  const fields = byId(
    model.fields.map(({ id, tableId, name, type, choices, position, referencesTableId }) =>
      parseRecord(FieldRecord, { id, tableId, name, type, choices: choices.map((c) => ({ id: c.id, label: c.label })), position, referencesTableId }, id),
    ),
  );
  const files = byId(model.files.map(({ id, name, mediaType, size }) => parseRecord(FileRecord, { id, name, mediaType, size, entry: fileEntry(id) }, id)));
  const found: Partial<Record<Kind, Map<string, unknown>>> = { tables, fields, files };
  const has: Has = (kind, id) => !!found[kind]?.has(id);
  checkTables(tables, fields, has, (check) => check());

  await add(README, once(encode(README_TEXT)));
  await addRecords("tables", tables.values());
  await addRecords("fields", fields.values());
  const tableOfFile = new Map<string, string>();
  async function* rowParts() {
    for await (const row of model.rows) {
      const table = tables.get(row.tableId) ?? refuse("archive.noTable", { record: row.id, id: row.tableId });
      checkTimes(row, true);
      checkCells(row, fields);
      checkFiles(row, fields, files, tableOfFile);
      checkParent(row, table, fields);
      for (const part of partsOf(row)) yield parseRecord(RowRecord, part, row.id);
    }
  }
  await addRecords("rows", rowParts());
  await addRecords("files", files.values());
  for (const file of model.files) {
    const entry = fileEntry(file.id);
    const [bytes, tap] = withHead(file.bytes);
    if ((await add(entry, bytes)) !== file.size) refuse("archive.size", { entry });
    checkImage(entry, file.mediaType, tap.head);
  }
  for (const kind of SETUP_KINDS) {
    async function* records() {
      for await (const item of model[kind] ?? []) yield parseRecord<{ id: string }>(SETUP[kind], pick(SETUP[kind], item), item.id);
    }
    await addRecords(kind, records());
  }

  const manifest = { format: FORMAT, writtenBy, createdAt: new Date().toISOString(), workspace: model.workspace, counts, entries: [...entries.values()] };
  await out.add(MANIFEST, encode(`${JSON.stringify(parseRecord(Manifest, manifest, MANIFEST))}\n`));
}

function byId<T extends { id: string }>(items: T[]): Map<string, T> {
  const found = new Map<string, T>();
  for (const item of items) {
    if (found.has(item.id)) refuse("archive.twice", { record: item.id });
    found.set(item.id, item);
  }
  return found;
}

/** The records of a row whose cells are checked: one, or as few as hold it in order when it would pass the ceiling of a line. */
function* partsOf({ id, tableId, createdAt, updatedAt, cells }: ArchiveRow): Generator<RowPart> {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  // Each cell with its colon, and its comma or the line feed.
  const sized = Object.entries(cells).map(([field, cell]) => ({ field, cell, size: bytes(field) + bytes(cell) + 2 }));
  // The first part gives the row's times.
  let head: Omit<RowPart, "cells"> = { id, tableId, createdAt, updatedAt };
  if (bytes({ ...head, cells: {} }) + sized.reduce((n, c) => n + c.size, 0) <= MAX_LINE_BYTES) {
    yield { ...head, cells };
    return;
  }
  let empty = bytes({ ...head, cells: {}, more: true });
  let part: ArchiveRow["cells"] = {};
  let size = empty;
  for (const c of sized) {
    if (size > empty && size + c.size > MAX_LINE_BYTES) {
      yield { ...head, cells: part, more: true };
      head = { id, tableId };
      empty = bytes({ ...head, cells: {}, more: true });
      part = {};
      size = empty;
    }
    part[c.field] = c.cell;
    size += c.size;
  }
  yield { ...head, cells: part };
}

const encode = (text: string) => new TextEncoder().encode(text);
async function* once(bytes: Uint8Array) {
  yield bytes;
}
