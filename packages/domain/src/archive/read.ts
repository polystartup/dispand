import { createHash } from "node:crypto";
import { z } from "zod";
import { databaseLower, MAX_FIELDS } from "../data/fields.ts";
import { type Message, SayError } from "../messages/index.ts";
import { oneLine } from "../text.ts";
import type { EntryReader } from "./entries.ts";
import {
  type ArchiveField,
  type ArchiveModel,
  type ArchiveRow,
  type ArchiveTable,
  checkCells,
  checkCount,
  FieldRecord,
  FileRecord,
  FORMAT,
  isArchiveId,
  isEntryName,
  type Kind,
  KINDS,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_LINE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  recordsEntry,
  refuse,
  RowRecord,
  TableRecord,
} from "./format.ts";
import { upgraded } from "./upgrades.ts";

/** Enough to see what is wrong; an archive with more is not one to repair by hand. */
const MAX_PROBLEMS = 100;

type Entry = Manifest["entries"][number];

/**
 * Reads an archive someone hands over, which may be damaged or hostile: its model, or what is wrong with it. Everything is
 * checked before this returns: the entries against the manifest, then each record, then what records name. A check runs
 * only once those before it found nothing. The model's rows and files' bytes are read again from the archive, and hashed
 * again: a loop over them throws a `SayError` if they changed meanwhile.
 */
export async function readArchive(archive: EntryReader): Promise<{ ok: true; model: ArchiveModel } | { ok: false; problems: Message[] }> {
  const problems: Message[] = [];
  const keep = (err: unknown) => {
    if (!(err instanceof SayError)) throw err;
    if (problems.length >= MAX_PROBLEMS) refuse("archive.tooManyProblems", { max: MAX_PROBLEMS });
    problems.push(err.say);
  };
  /** Runs one check, keeping its problem to go on to the next. */
  const attempt: Attempt = (check) => {
    try {
      check();
    } catch (err) {
      keep(err);
    }
  };

  /** The model; undefined once problems were found. A problem nothing can go on from is thrown. */
  async function read(): Promise<ArchiveModel | undefined> {
    const held = await listEntries(archive);
    const { manifest, format } = await readManifest(archive, held);
    checkEntries(manifest, held, attempt);
    if (problems.length > 0) return;
    const entries = new Map(manifest.entries.map((e) => [e.name, e]));
    for (const entry of manifest.entries) {
      try {
        for await (const _ of contents(archive, entry));
      } catch (err) {
        keep(err);
      }
    }
    if (problems.length > 0) return;

    /** A kind's records in order, each unchecked with the name its problems give it. */
    async function* records(kind: Kind) {
      const entry = entries.get(recordsEntry(kind))!;
      const listed = manifest.counts[kind];
      let n = 0;
      for await (const line of lines(contents(archive, entry), entry.name)) {
        if (++n > listed) refuse("archive.count", { entry: entry.name, listed });
        yield { line, at: `${entry.name}:${n}` };
      }
      if (n < listed) refuse("archive.count", { entry: entry.name, listed });
    }
    const parse = <T>(kind: Kind, schema: z.ZodType<T>, { line, at }: { line: Uint8Array; at: string }): T => {
      const raw = upgraded(kind, parseJson(line, at), format);
      const id = (raw as { id?: unknown } | null)?.id;
      return parseRecord(schema, raw, isArchiveId(id) ? id : at);
    };
    async function readAll<T extends { id: string }>(kind: Kind, schema: z.ZodType<T>): Promise<Map<string, T>> {
      const found = new Map<string, T>();
      for await (const record of records(kind)) {
        attempt(() => {
          const item = parse(kind, schema, record);
          if (found.has(item.id)) refuse("archive.twice", { record: item.id });
          found.set(item.id, item);
        });
      }
      return found;
    }

    const tables = await readAll("tables", TableRecord);
    const fields = await readAll("fields", FieldRecord);
    const files = await readAll("files", FileRecord);
    if (problems.length > 0) return;
    checkTables(tables, fields, attempt);
    for (const { entry, size } of files.values()) {
      attempt(() => {
        const listed = entries.get(entry);
        if (!listed) return refuse("archive.missing", { entry });
        if (listed.size !== size) refuse("archive.size", { entry });
      });
    }
    for (const name of entries.keys()) {
      if (name.startsWith("files/") && !files.has(name.slice("files/".length))) attempt(() => refuse("archive.unused", { entry: name }));
    }
    if (problems.length > 0) return;

    const tableOfRow = new Map<string, string>();
    /** The table whose rows first named each file: a file is of one table. */
    const tableOfFile = new Map<string, string>();
    /** The row whose last part said another follows: its cells so far, and whether a part of it was wrong. */
    let open = undefined as (ArchiveRow & { wrong: boolean }) | undefined;
    for await (const record of records("rows")) {
      attempt(() => {
        const { more, ...part } = parse("rows", RowRecord, record);
        if (open && open.id !== part.id) {
          const { id } = open;
          open = undefined;
          attempt(() => refuse("archive.partsApart", { record: id }));
        }
        const first = !open;
        const row = open ?? { id: part.id, tableId: part.tableId, cells: {}, wrong: false };
        open = more ? row : undefined;
        const { wrong } = row;
        row.wrong = true;
        if (first && tableOfRow.has(row.id)) refuse("archive.twice", { record: row.id });
        const table = tables.get(row.tableId);
        // The table's own string, so the map keeps one per table.
        tableOfRow.set(row.id, table?.id ?? "");
        if (!table) return refuse("archive.noTable", { record: row.id, id: row.tableId });
        if (part.tableId !== row.tableId) refuse("archive.partOfOther", { record: row.id, id: part.tableId });
        checkCells(part, fields);
        const cells = Object.entries(part.cells);
        if ((more || !first) && cells.length === 0) refuse("archive.partEmpty", { record: row.id });
        for (const [id, cell] of cells) {
          const field = fields.get(id)!.name;
          if (Object.hasOwn(row.cells, id)) refuse("archive.cellTwice", { record: row.id, field });
          if (!Array.isArray(cell)) continue;
          for (const file of cell) {
            if (!files.has(file)) refuse("archive.noFile", { record: row.id, field, id: file });
            if ((tableOfFile.get(file) ?? table.id) !== table.id) refuse("archive.fileOfOther", { record: row.id, field, id: file });
            tableOfFile.set(file, table.id);
          }
        }
        Object.assign(row.cells, part.cells);
        row.wrong = wrong;
        if (more || wrong) return;
        const parent = table.parentRequired && table.parentFieldId !== null ? fields.get(table.parentFieldId) : undefined;
        if (parent && (row.cells[parent.id] ?? null) === null) refuse("archive.parentRequired", { record: row.id, field: parent.name });
      });
    }
    const left = open?.id;
    if (left !== undefined) attempt(() => refuse("archive.partMissing", { record: left }));
    if (problems.length > 0) return;

    const rows = {
      async *[Symbol.asyncIterator]() {
        let row: ArchiveRow | undefined;
        for await (const record of records("rows")) {
          const { more, ...part } = parse("rows", RowRecord, record);
          if (row) Object.assign(row.cells, part.cells);
          else row = part;
          if (more) continue;
          yield row;
          row = undefined;
        }
      },
    };
    // A row may name one further on, so references wait until every id is known: a second pass, rather than a list of them all.
    if ([...fields.values()].some((f) => f.type === "reference")) for await (const row of rows) attempt(() => checkReferences(row, fields, tableOfRow));
    if (problems.length > 0) return;

    return {
      workspace: manifest.workspace,
      tables: [...tables.values()],
      fields: [...fields.values()],
      rows,
      files: [...files.values()].map(({ id, name, mediaType, size, entry }) => ({
        id,
        name,
        mediaType,
        size,
        bytes: { [Symbol.asyncIterator]: () => contents(archive, entries.get(entry)!) },
      })),
    };
  }

  try {
    const model = await read();
    if (model) return { ok: true, model };
  } catch (err) {
    if (!(err instanceof SayError)) throw err;
    problems.push(err.say);
  }
  return { ok: false, problems };
}

type Attempt = (check: () => void) => void;

/** The container's entries by name, with their sizes. */
async function listEntries(archive: EntryReader): Promise<Map<string, number>> {
  const held = new Map<string, number>();
  for await (const { name, size } of archive.entries()) {
    if (held.has(name)) refuse("archive.twice", { record: oneLine(name) });
    // The manifest isn't one of those it lists.
    if (held.size > MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
    held.set(name, size);
  }
  return held;
}

/** The manifest, and the format its records are in. */
async function readManifest(archive: EntryReader, held: Map<string, number>): Promise<{ manifest: Manifest; format: number }> {
  if (!held.has(MANIFEST)) refuse("archive.missing", { entry: MANIFEST });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of archive.open(MANIFEST)) {
    size += chunk.length;
    if (size > MAX_MANIFEST_BYTES) refuse("archive.tooLarge", { entry: MANIFEST, max: MAX_MANIFEST_BYTES });
    chunks.push(chunk);
  }
  const raw = parseJson(Buffer.concat(chunks), MANIFEST);
  // Its format first: a newer one may differ in everything else.
  const { format } = parseRecord(z.object({ format: z.int().min(1) }), raw, MANIFEST);
  if (format > FORMAT) refuse("archive.newer", { format, known: FORMAT });
  return { manifest: parseRecord(Manifest, upgraded("manifest", raw, format), MANIFEST), format };
}

/** The entries the manifest lists against the ceilings and against those the container holds, before any is read. */
function checkEntries(manifest: Manifest, held: Map<string, number>, attempt: Attempt) {
  if (manifest.entries.reduce((n, e) => n + e.size, 0) > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
  for (const kind of KINDS) checkCount(kind, manifest.counts[kind]);
  const listed = new Set<string>([MANIFEST]);
  for (const { name, size } of manifest.entries) {
    attempt(() => {
      const entry = oneLine(name);
      if (listed.has(name)) refuse("archive.twice", { record: entry });
      listed.add(name);
      if (!isEntryName(name)) refuse("archive.entryName", { entry });
      if (size > maxBytes(name)) refuse("archive.tooLarge", { entry, max: maxBytes(name) });
      if (!held.has(name)) refuse("archive.missing", { entry });
      if (held.get(name) !== size) refuse("archive.size", { entry });
    });
  }
  for (const kind of KINDS) if (!listed.has(recordsEntry(kind))) attempt(() => refuse("archive.missing", { entry: recordsEntry(kind) }));
  for (const name of held.keys()) if (!listed.has(name)) attempt(() => refuse("archive.unlisted", { entry: oneLine(name) }));
}

/** An entry's bytes, never past the size the manifest gives, refused at the end unless their size and hash are the manifest's. */
async function* contents(archive: EntryReader, entry: Entry): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of archive.open(entry.name)) {
    size += chunk.length;
    if (size > entry.size) refuse("archive.size", { entry: entry.name });
    hash.update(chunk);
    yield chunk;
  }
  if (size !== entry.size) refuse("archive.size", { entry: entry.name });
  if (hash.digest("hex") !== entry.sha256) refuse("archive.changed", { entry: entry.name });
}

/** The lines of a stream, without their line feeds, none held past the ceiling. */
async function* lines(bytes: AsyncIterable<Uint8Array>, name: string): AsyncGenerator<Uint8Array> {
  let parts: Uint8Array[] = [];
  let length = 0;
  let n = 1;
  const keep = (part: Uint8Array) => {
    length += part.length;
    if (length > MAX_LINE_BYTES) refuse("archive.lineTooLong", { record: `${name}:${n}`, max: MAX_LINE_BYTES });
    parts.push(part);
  };
  for await (const chunk of bytes) {
    let from = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
      keep(chunk.subarray(from, end));
      yield Buffer.concat(parts);
      parts = [];
      length = 0;
      n++;
      from = end + 1;
    }
    keep(chunk.subarray(from));
  }
  if (length > 0) yield Buffer.concat(parts);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseJson(bytes: Uint8Array, record: string): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    return refuse("archive.notJson", { record });
  }
}

/** What tables and fields name, and the limits of a table's fields. */
function checkTables(tables: Map<string, ArchiveTable>, fields: Map<string, ArchiveField>, attempt: Attempt) {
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
    if (taken.names.has(name)) attempt(() => refuse("archive.nameTwice", { record, name: field.name }));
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

/** Checks that each reference cell names a row of the table its field refers to. */
function checkReferences(row: ArchiveRow, fields: Map<string, ArchiveField>, tableOfRow: Map<string, string>) {
  for (const [fieldId, cell] of Object.entries(row.cells)) {
    const field = fields.get(fieldId)!;
    if (field.type !== "reference" || typeof cell !== "string") continue;
    const table = tableOfRow.get(cell);
    if (table === undefined) refuse("archive.noRow", { record: row.id, field: field.name, id: cell });
    if (table !== field.referencesTableId) refuse("archive.otherTable", { record: row.id, field: field.name, id: cell });
  }
}
