import { createHash } from "node:crypto";
import { z } from "zod";
import { type Message, SayError } from "../messages/index.ts";
import { oneLine } from "../text.ts";
import type { EntryReader } from "./entries.ts";
import {
  type ArchiveRow,
  type Attempt,
  checkCells,
  checkCount,
  checkFiles,
  checkImage,
  checkParent,
  checkTimes,
  FieldRecord,
  FileRecord,
  FORMAT,
  isData,
  isEntryName,
  isHeldSetup,
  type Kind,
  KINDS,
  kindOf,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_LINE_BYTES,
  MAX_LINE_LISTS,
  MAX_MANIFEST_BYTES,
  MAX_SETUP_BYTES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  recordsEntry,
  refuse,
  type RowPart,
  RowRecord,
  SETUP_KINDS,
  TableRecord,
  withHead,
} from "./format.ts";
import { checkChange, checkReferences, checkTables, setupChecker } from "./checks.ts";
import { checkIds, type Has } from "./ids.ts";
import { type HeldSetupKind, SETUP, type SetupRecord, type StreamedKind, type WorkspaceModel } from "./setup.ts";
import { upgraded } from "./upgrades.ts";

/** Enough to see what is wrong; an archive with more is not one to repair by hand. */
const MAX_PROBLEMS = 100;

type Entry = Manifest["entries"][number];

/**
 * Reads an archive someone hands over, which may be damaged or hostile: its model, or what is wrong with it. Everything is
 * checked before this returns: the entries against the manifest, then each record, then what records name. A check runs
 * only once those before it found nothing. The model's rows, items, changes and files' bytes are read again from the
 * archive, and hashed again: a loop over them throws a `SayError` if they changed meanwhile.
 */
export async function readArchive(archive: EntryReader): Promise<{ ok: true; model: WorkspaceModel } | { ok: false; problems: Message[] }> {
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
  async function read(): Promise<WorkspaceModel | undefined> {
    const held = await listEntries(archive);
    const { manifest, format } = await readManifest(archive, held);
    checkEntries(manifest, held, attempt);
    if (problems.length > 0) return;
    const entries = new Map(manifest.entries.map((e) => [e.name, e]));
    const heads = new Map<string, Uint8Array>();
    for (const entry of manifest.entries) await hashed(archive, entry).then((head) => heads.set(entry.name, head), keep);
    if (problems.length > 0) return;

    const { records, parse } = recordReader(archive, manifest, entries, format);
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
    const setup = {} as { [K in HeldSetupKind]: Map<string, SetupRecord<K>> };
    for (const kind of HELD) Object.assign(setup, { [kind]: await readAll(kind, SETUP[kind] as z.ZodType<{ id: string }>) });
    if (problems.length > 0) return;
    const tableOfRow = new Map<string, string>();
    const found: Partial<Record<Kind, Map<string, unknown>>> = { tables, fields, files, ...setup };
    const has: Has = (kind, id) => (kind === "rows" ? tableOfRow.has(id) : !!found[kind]?.has(id));
    checkTables(tables, fields, has, attempt);
    checkFileEntries(files, entries, heads, attempt);
    if (problems.length > 0) return;

    const tableOfFile = new Map<string, string>();
    /** The row whose last part said another follows: its cells so far, and whether a part of it was wrong. */
    let open = undefined as (Pick<RowPart, "id" | "tableId" | "cells"> & { wrong: boolean }) | undefined;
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
        checkIds("rows", row, has);
        if (!table) return;
        if (part.tableId !== row.tableId) refuse("archive.partOfOther", { record: row.id, id: part.tableId });
        checkTimes(part, first);
        checkCells(part, fields);
        const ids = Object.keys(part.cells);
        if ((more || !first) && ids.length === 0) refuse("archive.partEmpty", { record: row.id });
        for (const id of ids) {
          if (Object.hasOwn(row.cells, id)) refuse("archive.cellTwice", { record: row.id, field: fields.get(id)!.name });
        }
        checkFiles(part, fields, files, tableOfFile);
        Object.assign(row.cells, part.cells);
        row.wrong = wrong;
        if (!more && !wrong) checkParent(row, table, fields);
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
          // The first part gives the times: `checkTimes`.
          else row = part as ArchiveRow;
          if (more) continue;
          yield row;
          row = undefined;
        }
      },
    };
    // A row may name one further on, so references wait until every id is known: a second pass, rather than a list of them all.
    if ([...fields.values()].some((f) => f.type === "reference")) for await (const row of rows) attempt(() => checkReferences(row, fields, tableOfRow));
    if (problems.length > 0) return;

    const check = setupChecker(setup, has);
    for (const kind of HELD) for (const record of setup[kind].values()) attempt(() => check(kind, record));
    /** Checks a kind that is read as a stream, only its ids held, and gives it to be read again. */
    async function streamed<K extends StreamedKind>(kind: K, more?: (record: SetupRecord<K>) => void): Promise<AsyncIterable<SetupRecord<K>>> {
      const schema = SETUP[kind] as unknown as z.ZodType<SetupRecord<K>>;
      const found = new Set<string>();
      for await (const record of records(kind)) {
        attempt(() => {
          const item = parse(kind, schema, record);
          if (found.has(item.id)) refuse("archive.twice", { record: item.id });
          found.add(item.id);
          check(kind, item);
          more?.(item);
        });
      }
      return {
        async *[Symbol.asyncIterator]() {
          for await (const record of records(kind)) yield parse(kind, schema, record);
        },
      };
    }
    const items = await streamed("items");
    const changes = await streamed("changes", (change) => checkChange(change, fields, files, tableOfFile, tableOfRow));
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
      ...(Object.fromEntries(HELD.map((kind) => [kind, [...setup[kind].values()]])) as { [K in HeldSetupKind]: SetupRecord<K>[] }),
      items,
      changes,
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

/** The setup's kinds read whole. */
const HELD = SETUP_KINDS.filter((kind) => kind !== "items" && kind !== "changes");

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
  const bytes = Buffer.concat(chunks);
  // Each entry is an object of three members, with a comma after it: four. And a few of its own, with room for what a newer format may add.
  if (marksPass(bytes, 4 * MAX_ENTRIES + 100, true)) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
  const raw = parseJson(bytes, MANIFEST);
  // Its format first: a newer one may differ in everything else.
  const { format } = parseRecord(z.object({ format: z.int().min(1) }), raw, MANIFEST);
  if (format > FORMAT) refuse("archive.newer", { format, known: FORMAT });
  return { manifest: parseRecord(Manifest, upgraded("manifest", raw, format), MANIFEST), format };
}

/** The entries the manifest lists against the ceilings and against those the container holds, before any is read. */
function checkEntries(manifest: Manifest, held: Map<string, number>, attempt: Attempt) {
  if (manifest.entries.reduce((n, e) => n + e.size, 0) > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
  if (manifest.entries.reduce((n, e) => n + (isHeldSetup(e.name) ? e.size : 0), 0) > MAX_SETUP_BYTES) refuse("archive.tooLargeSetup", { max: MAX_SETUP_BYTES });
  for (const kind of KINDS) checkCount(kind, manifest.counts[kind] ?? 0);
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
  for (const kind of KINDS) {
    const entry = recordsEntry(kind);
    const counted = manifest.counts[kind] !== undefined;
    if (counted && !listed.has(entry)) attempt(() => refuse("archive.missing", { entry }));
    if (!counted && listed.has(entry)) attempt(() => refuse("archive.count", { entry, listed: 0 }));
  }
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

/** Reads an entry to its end, for its size and hash; gives its first bytes, for `checkImage`. */
async function hashed(archive: EntryReader, entry: Entry): Promise<Uint8Array> {
  const [bytes, tap] = withHead(contents(archive, entry));
  for await (const _ of bytes);
  return tap.head;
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

/**
 * Whether JSON opens more than `max` lists and objects, those in its strings not counted. Asked before each parse: an empty
 * one takes two or three bytes of text and up to sixty of memory, so a ceiling of bytes alone doesn't bound what a parse takes.
 * With `commas`, they count too: every value but the first of its list or object follows one, so this bounds all values and keys.
 */
function marksPass(bytes: Uint8Array, max: number, commas = false): boolean {
  if (bytes.length <= max) return false;
  let marks = 0;
  let inString = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x22) inString = !inString;
    else if (inString) {
      // The character after a backslash never ends the string.
      if (byte === 0x5c) i++;
    } else if ((byte === 0x5b || byte === 0x7b || (commas && byte === 0x2c)) && ++marks > max) return true;
  }
  return false;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseJson(bytes: Uint8Array, record: string): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    return refuse("archive.notJson", { record });
  }
}

/** Reads the records of an archive whose entries are checked. */
function recordReader(archive: EntryReader, { counts }: Manifest, entries: Map<string, Entry>, format: number) {
  return {
    /** A kind's records in order, each unchecked with the name its problems give it. */
    async *records(kind: Kind) {
      const listed = counts[kind];
      if (listed === undefined) return;
      const entry = entries.get(recordsEntry(kind))!;
      let n = 0;
      for await (const line of lines(contents(archive, entry), entry.name)) {
        if (++n > listed) refuse("archive.count", { entry: entry.name, listed });
        yield { line, at: `${entry.name}:${n}` };
      }
      if (n < listed) refuse("archive.count", { entry: entry.name, listed });
    },
    parse<T>(kind: Kind, schema: z.ZodType<T>, { line, at }: { line: Uint8Array; at: string }): T {
      // The setup's records have lists of their own, each with its limit.
      if (isData(kind) && marksPass(line, MAX_LINE_LISTS)) refuse("archive.tooManyLists", { record: at, max: MAX_LINE_LISTS });
      const raw = upgraded(kind, parseJson(line, at), format);
      const id = (raw as { id?: unknown } | null)?.id;
      return parseRecord(schema, raw, kindOf(id) ? (id as string) : at);
    },
  };
}

/** Checks that each file's record names an entry of its size, and each file's entry has a record. */
function checkFileEntries(files: Map<string, z.infer<typeof FileRecord>>, entries: Map<string, Entry>, heads: Map<string, Uint8Array>, attempt: Attempt) {
  for (const { entry, size, mediaType } of files.values()) {
    attempt(() => {
      const listed = entries.get(entry);
      if (!listed) return refuse("archive.missing", { entry });
      if (listed.size !== size) refuse("archive.size", { entry });
      checkImage(entry, mediaType, heads.get(entry)!);
    });
  }
  for (const name of entries.keys()) {
    if (name.startsWith("files/") && !files.has(name.slice("files/".length))) attempt(() => refuse("archive.unused", { entry: name }));
  }
}
