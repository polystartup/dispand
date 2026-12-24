import { createHash } from "node:crypto";
import { z } from "zod";
import { type Message, SayError } from "../messages/index.ts";
import { oneLine } from "../text.ts";
import type { EntryReader } from "./entries.ts";
import {
  type Attempt,
  checkCells,
  checkCount,
  checkFiles,
  checkImage,
  checkParent,
  FieldRecord,
  FileRecord,
  FORMAT,
  isData,
  isEntryName,
  isHeldSetup,
  type Kind,
  KINDS,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_LINE_BYTES,
  MAX_LINE_LISTS,
  MAX_MANIFEST_BYTES,
  MAX_RECORD_VALUES,
  MAX_SETUP_BYTES,
  MAX_SETUP_VALUES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  recordsEntry,
  refuse,
  RowRecord,
  TableRecord,
  withHead,
} from "./format.ts";
import { checkChange, checkData, checkReferences, checkTableNames, type Held, once, setupChecker } from "./checks.ts";
import { checkIds, type Has } from "./ids.ts";
import { joined, type Line } from "./parts.ts";
import { HELD_KINDS, type HeldSetupKind, SETUP, type SetupRecord, type StreamedKind, type WorkspaceModel } from "./setup.ts";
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

    const { records, again } = recordReader(archive, manifest, entries, format);
    async function readAll<T extends { id: string }>(kind: Kind, schema: z.ZodType<T>): Promise<Map<string, T>> {
      const found = new Map<string, T>();
      for await (const whole of records(kind, attempt, once())) {
        attempt(() => {
          const item = parseRecord(schema, whole.raw, whole.record);
          found.set(item.id, item);
        });
      }
      return found;
    }

    const tables = await readAll("tables", TableRecord);
    const fields = await readAll("fields", FieldRecord);
    const files = await readAll("files", FileRecord);
    const setup = {} as Held;
    for (const kind of HELD_KINDS) Object.assign(setup, { [kind]: await readAll(kind, SETUP[kind] as z.ZodType<{ id: string }>) });
    if (problems.length > 0) return;
    const tableOfRow = new Map<string, string>();
    const found: Partial<Record<Kind, Map<string, unknown>>> = { tables, fields, files, ...setup };
    const has: Has = (kind, id) => (kind === "rows" ? tableOfRow.has(id) : !!found[kind]?.has(id));
    checkData({ tables, fields, files }, has, attempt);
    checkTableNames(tables, setup.plugins, attempt);
    checkFileEntries(files, entries, heads, attempt);
    if (problems.length > 0) return;

    const tableOfFile = new Map<string, string>();
    const begin = (id: string, { tableId }: Record<string, unknown>) => {
      if (tableOfRow.has(id)) refuse("archive.twice", { record: id });
      // The table's own string, so the map keeps one per table.
      tableOfRow.set(id, tables.get(tableId as string)?.id ?? "");
    };
    for await (const { raw, record } of records("rows", attempt, begin)) {
      attempt(() => {
        const row = parseRecord(RowRecord, raw, record);
        checkIds("rows", row, has);
        checkCells(row, fields);
        checkFiles(row, fields, files, tableOfFile);
        checkParent(row, tables.get(row.tableId)!, fields);
      });
    }
    if (problems.length > 0) return;

    const rows = again("rows", RowRecord);
    // A row may name one further on, so references wait until every id is known: a second pass, rather than a list of them all.
    if ([...fields.values()].some((f) => f.type === "reference")) for await (const row of rows) attempt(() => checkReferences(row, fields, tableOfRow));
    if (problems.length > 0) return;

    const check = setupChecker(setup, has);
    for (const kind of HELD_KINDS) for (const record of setup[kind].values()) attempt(() => check(kind, record));
    /** Checks a kind that is read as a stream, only its ids held, and gives it to be read again. */
    async function streamed<K extends StreamedKind>(kind: K, more?: (record: SetupRecord<K>) => void): Promise<AsyncIterable<SetupRecord<K>>> {
      const schema = SETUP[kind] as unknown as z.ZodType<SetupRecord<K>>;
      for await (const { raw, record } of records(kind, attempt, once())) {
        attempt(() => {
          const item = parseRecord(schema, raw, record);
          check(kind, item);
          more?.(item);
        });
      }
      return again(kind, schema);
    }
    const items = await streamed("items");
    const changes = await streamed("changes", (change) => checkChange(change, fields, files, tableOfFile, tableOfRow));
    if (problems.length > 0) return;

    return {
      workspace: manifest.workspace,
      tables: [...tables.values()],
      fields: [...fields.values()],
      rows,
      files: [...files.values()].map(({ id, ownerId, name, mediaType, size, entry }) => ({
        id,
        ownerId,
        name,
        mediaType,
        size,
        bytes: { [Symbol.asyncIterator]: () => contents(archive, entries.get(entry)!) },
      })),
      ...(Object.fromEntries(HELD_KINDS.map((kind) => [kind, [...setup[kind].values()]])) as { [K in HeldSetupKind]: SetupRecord<K>[] }),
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
  const { lists, commas } = marksOf(bytes);
  if (lists + commas > 4 * MAX_ENTRIES + 100) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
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
 * The lists and objects JSON opens, and its commas, those in its strings not counted. Asked before each parse: an empty list
 * or object takes two or three bytes of text and up to sixty of memory, so a ceiling of bytes alone doesn't bound what a parse
 * takes. Every value but the first of its list or object follows a comma, so the two together bound all values and keys.
 */
function marksOf(bytes: Uint8Array): { lists: number; commas: number } {
  let lists = 0;
  let commas = 0;
  let inString = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x22) inString = !inString;
    else if (inString) {
      // The character after a backslash never ends the string.
      if (byte === 0x5c) i++;
    } else if (byte === 0x5b || byte === 0x7b) lists++;
    else if (byte === 0x2c) commas++;
  }
  return { lists, commas };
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
  /** The values of the setup's held entries so far: each is read once. */
  let setup = 0;
  async function* linesOf(kind: Kind): AsyncGenerator<Line> {
    const listed = counts[kind];
    if (listed === undefined) return;
    const entry = entries.get(recordsEntry(kind))!;
    let n = 0;
    for await (const line of lines(contents(archive, entry), entry.name)) {
      if (++n > listed) refuse("archive.count", { entry: entry.name, listed });
      const at = `${entry.name}:${n}`;
      const { lists, commas } = marksOf(line);
      const values = lists + commas;
      if (isHeldSetup(entry.name) && (setup += values) > MAX_SETUP_VALUES) refuse("archive.tooManySetupValues", { max: MAX_SETUP_VALUES });
      const read = () => {
        if (values > MAX_RECORD_VALUES) refuse("archive.tooManyValues", { record: at, max: MAX_RECORD_VALUES });
        // The setup's records have lists of their own, each with its limit.
        if (isData(kind) && lists > MAX_LINE_LISTS) refuse("archive.tooManyLists", { record: at, max: MAX_LINE_LISTS });
        return upgraded(kind, parseJson(line, at), format);
      };
      yield { read, size: line.length, values, at };
    }
    if (n < listed) refuse("archive.count", { entry: entry.name, listed });
  }
  return {
    records: (kind: Kind, attempt: Attempt, begin?: Parameters<typeof joined>[3]) => joined(kind, linesOf(kind), attempt, begin),
    /** A kind whose records are checked, to be read again: it throws what is wrong now. */
    again: <T>(kind: Kind, schema: z.ZodType<T>): AsyncIterable<T> => ({
      async *[Symbol.asyncIterator]() {
        for await (const { raw, record } of joined(kind, linesOf(kind), (check) => check())) yield parseRecord(schema, raw, record);
      },
    }),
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
