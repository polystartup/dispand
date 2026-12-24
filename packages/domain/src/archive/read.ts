import { createHash } from "node:crypto";
import { z } from "zod";
import { detectImage } from "../data/files.ts";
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
  fileEntry,
  FORMAT,
  idOfEntry,
  isHistory,
  isData,
  isEntryName,
  type Kind,
  KINDS,
  LATER_KINDS,
  type LaterKind,
  MANIFEST,
  Manifest,
  marksOf,
  MAX_LINE_BYTES,
  MAX_LINE_LISTS,
  MAX_MANIFEST_BYTES,
  MAX_RECORD_VALUES,
  parseRecord,
  recordsEntry,
  refuse,
  SETUP_KINDS,
  type SetupKind,
  type TableOfFile,
  textEntry,
  withHead,
} from "./format.ts";
import { checkChange, checkHeld, checkReferences, NUMBERED, recordChecker, SkillTexts, type TableOfRow } from "./checks.ts";
import { Ids, TableSchema } from "./held.ts";
import type { InstallModel } from "./install.ts";
import { checkIds, type Has, idsInCode, MAX_MARK, SIGNED } from "./ids.ts";
import { JsonReader } from "./json.ts";
import { KEPT_KINDS, Known } from "./known.ts";
import { LONG } from "./long.ts";
import { Digests } from "./numbers.ts";
import { each, joined, type Line, longTexts, mapped } from "./parts.ts";
import { type Repair, turnOnAgain } from "./repairs.ts";
import { type HistoryModel, LATER, type RecordOf, type WorkspaceModel } from "./history.ts";
import { DATA, SETUP, type SetupRecord } from "./setup.ts";
import { upgraded } from "./upgrades.ts";

/** Enough to see what is wrong; an archive with more is not one to repair by hand. */
const MAX_PROBLEMS = 100;

const SCHEMAS = { ...SETUP, ...LATER };
type Entry = { name: string; size: number; sha256: string };
type Stream<T> = AsyncIterable<T>;

/** A valid archive: its model, and what it doesn't have that a person must do again, a stream as every kind is. */
type Read = { ok: true; model: WorkspaceModel; repairs: AsyncIterable<Repair> };

/** What a problem calls a table or a field until its name is looked for, once the reading is over: no text of an archive starts so. */
const UNNAMED = "\0";

/** The tables of the files, as their rows are read, and those of the rows, once they all are. */
function tablesOf(ids: Record<Kind, Ids>): { tableOfFile: TableOfFile; tableOfRow: TableOfRow } {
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

/**
 * Reads an archive someone hands over, which may be damaged or hostile: its model, or what is wrong with it. Everything is
 * checked before this returns: the entries against the manifest, then each record, then what records name. A check runs
 * only once those before it found nothing. The model is read again from the archive, and hashed again: a loop over it throws a
 * `SayError` if it changed meanwhile. So no archive makes it hold more than `MOST_HELD`: of all records, their ids and what
 * others are checked by, and one record at a time.
 */
export async function readArchive(archive: EntryReader): Promise<Read | { ok: false; problems: Message[] }> {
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
  let named = async (found: Message[]) => found;

  /** The model; undefined once problems were found. A problem nothing can go on from is thrown. */
  async function read(): Promise<Read | undefined> {
    const { manifest, format, held } = await openManifest(archive, attempt);
    if (problems.length > 0) return;
    const entries = new Map(manifest.entries.map((e) => [e.name, e]));
    for (const entry of manifest.entries) await hashed(archive, entry).catch(keep);
    if (problems.length > 0) return;

    const { records, again: every } = recordReader(archive, manifest, entries, format);
    const again = <K extends SetupKind>(kind: K) => every(kind, SETUP[kind] as unknown as z.ZodType<SetupRecord<K>>);
    const [tables, fields, files, rows] = [every("tables", DATA.tables), every("fields", DATA.fields), every("files", DATA.files), every("rows", DATA.rows)];
    named = (found) => withNames(found, [tables, fields]);
    /** How many records of a kind there are at most: a line is one, or a part of one. */
    const room = (kind: Kind) => manifest.counts[kind] ?? 0;
    const ids = Object.fromEntries(KINDS.map((kind) => [kind, new Ids(kind, room(kind))])) as Record<Kind, Ids>;
    const has: Has = (kind, id) => ids[kind].has(id);
    /** Reads a kind once, each record by its schema alone, for its ids. */
    async function readIds<T>(kind: Kind, schema: z.ZodType<T>, more?: (record: T) => void): Promise<void> {
      await each(
        records(kind, attempt, (id) => ids[kind].add(id)),
        ({ raw, record }) =>
          attempt(() => {
            const item = parseRecord(schema, raw, record);
            more?.(item);
          }),
      );
      ids[kind].check(attempt);
    }

    await readIds("files", DATA.files);
    await readIds("texts", DATA.texts);
    if (problems.length > 0) return;
    for (const kind of ["files", "texts"] as const)
      for (const id of held[kind].ids()) if (!ids[kind].has(id)) attempt(() => refuse("archive.unused", { entry: `${kind}/${id}` }));
    /** Each file's size, at its place among their ids. */
    const sizes = new Uint32Array(ids.files.size);
    await each(files, async ({ id, entry, size, sha256, mediaType }) => {
      sizes[ids.files.place(id)] = size;
      if (!held.files.has(id)) attempt(() => refuse("archive.missing", { entry }));
      else await hashed(archive, { name: entry, size, sha256 }).then((head) => attempt(() => checkImage(entry, mediaType, detectImage(head))), keep);
    });
    await each(every("texts", DATA.texts), async ({ id, size, sha256 }) => {
      const name = textEntry(id);
      if (!held.texts.has(id)) attempt(() => refuse("archive.missing", { entry: name }));
      else await hashed(archive, { name, size, sha256 }).catch(keep);
    });
    if (problems.length > 0) return;

    await readIds("tables", DATA.tables);
    let choices = 0;
    await readIds("fields", DATA.fields, (field) => (choices += field.choices.length));
    if (choices !== manifest.choices && problems.length === 0) refuse("archive.choices", { listed: manifest.choices, held: choices });
    const numbered = new Set<Kind>(NUMBERED);
    // Items, changes, the history and what is the install's, the many, by their ids alone: they are parsed as they are checked.
    for (const kind of [...SETUP_KINDS, ...LATER_KINDS]) {
      if (!numbered.has(kind)) await readIds(kind, SETUP[kind as SetupKind] as z.ZodType);
      else {
        await each(
          records(kind, attempt, (id) => ids[kind].add(id)),
          () => {},
        );
        ids[kind].check(attempt);
      }
    }
    if (problems.length > 0) return;

    // Read again for what the checks need of them, kept at the places of their ids.
    const known = new Known(ids, (id) => sizes[ids.files.place(id)]!);
    for (const kind of KEPT_KINDS) await each(again(kind), (record) => known.add(kind, record));
    const schema = new TableSchema(ids, choices, (id) => UNNAMED + id);
    await each(again("pluginTables"), (table) => schema.own(table, ids.plugins));
    /** One more than the place of each file's Job, at its own. */
    const jobsOfFiles = new Uint32Array(ids.files.size);
    await each(files, (file) => {
      attempt(() => checkIds("files", file, has));
      jobsOfFiles[ids.files.place(file.id)] = ids.jobs.place(file.jobId ?? "") + 1;
    });
    await schema.check(tables, fields, has, attempt);
    if (problems.length > 0) return;

    const { tableOfFile, tableOfRow } = tablesOf(ids);
    const begin = (id: string, { tableId }: Record<string, unknown>) => ids.rows.add(id, ids.tables.place(String(tableId)) + 1);
    await each(records("rows", attempt, begin), ({ raw, record }) =>
      attempt(() => {
        const row = parseRecord(DATA.rows, raw, record);
        checkIds("rows", row, has);
        checkCells(row, schema);
        checkFiles(row, schema, ids.files, tableOfFile);
        checkParent(row, schema);
      }),
    );
    ids.rows.check(attempt);
    if (problems.length > 0) return;
    // A row may name one further on, so references wait until every id is known: a second pass, rather than a list of them all.
    await each(rows, (row) => attempt(() => checkReferences(row, schema, tableOfRow)));
    if (problems.length > 0) return;

    const { check, checkConversations } = recordChecker(known, has, ids, (id) => jobsOfFiles[ids.files.place(id)]!, room);
    const checkText = textChecker(archive, every("texts", DATA.texts), ids.texts, attempt, has);
    /** Checks a kind after the data against everything else. */
    async function checked<K extends SetupKind | LaterKind>(kind: K, more?: (record: RecordOf<K>) => void): Promise<void> {
      const schema = SCHEMAS[kind] as unknown as z.ZodType<RecordOf<K>>;
      await each(records(kind, attempt), ({ raw, record }) => {
        attempt(() => {
          const item = parseRecord(schema, raw, record);
          check(kind, item);
          more?.(item);
          checkText.keep(kind, item);
        });
        return checkText.run();
      });
    }
    for (const kind of SETUP_KINDS)
      await (kind === "changes" ? checked(kind, (change) => checkChange(change, schema, ids.files, tableOfFile, tableOfRow)) : checked(kind));
    if (problems.length > 0) return;
    for (const kind of LATER_KINDS) {
      await checked(kind);
      if (kind === "jobs") checkConversations(attempt);
    }
    if (problems.length > 0) return;
    await checkSkillTexts(again("skills"), ids.files, archive, attempt);
    if (problems.length > 0) return;

    const model: WorkspaceModel = {
      workspace: manifest.workspace,
      address: manifest.address,
      purpose: manifest.purpose,
      tables,
      fields,
      rows,
      files: mapped(
        () => files,
        ({ entry, sha256, ...file }) => ({ ...file, bytes: bytesOf(archive, { name: entry, size: file.size, sha256 }) }),
      ),
      texts: mapped(
        () => every("texts", DATA.texts),
        ({ id, size, sha256 }) => ({ id, size, bytes: bytesOf(archive, { name: textEntry(id), size, sha256 }) }),
      ),
      ...(Object.fromEntries(SETUP_KINDS.map((kind) => [kind, again(kind)])) as unknown as { [K in SetupKind]: Stream<SetupRecord<K>> }),
      ...(Object.fromEntries(LATER_KINDS.map((kind) => [kind, every(kind, LATER[kind] as z.ZodType)])) as unknown as HistoryModel & InstallModel),
    };
    return { ok: true, model, repairs: manifest.counts.pushKeys ? noRepairs : mapped(() => model.pushSubscriptions, turnOnAgain) };
  }

  try {
    const found = await read();
    if (found) return found;
  } catch (err) {
    if (!(err instanceof SayError)) throw err;
    problems.push(err.say);
  }
  return { ok: false, problems: await named(problems) };
}

/** The problems with the names of the tables and fields they are about, looked for now that they are known to be needed: the reader holds none. */
async function withNames(found: Message[], kinds: Stream<{ id: string; name: string }>[]): Promise<Message[]> {
  const isUnnamed = (value: unknown): value is string => typeof value === "string" && value.startsWith(UNNAMED);
  const names = new Map<string, string | undefined>();
  for (const { values } of found) for (const value of Object.values(values ?? {})) if (isUnnamed(value)) names.set(value, undefined);
  if (names.size > 0) for (const things of kinds) for await (const { id, name } of things) if (names.has(UNNAMED + id)) names.set(UNNAMED + id, name);
  const said = (value: string | number) => (isUnnamed(value) ? (names.get(value) ?? value.slice(UNNAMED.length)) : value);
  return found.map((say) =>
    say.values ? { ...say, values: Object.fromEntries(Object.entries(say.values).map(([key, value]) => [key, said(value as string | number)])) } : say,
  );
}

const noRepairs: Stream<Repair> = {
  async *[Symbol.asyncIterator]() {},
};
const bytesOf = (archive: EntryReader, entry: Entry): Stream<Uint8Array> => ({ [Symbol.asyncIterator]: () => contents(archive, entry) });

/** What the container holds besides the entries of records: its files and long texts, by their numbers. */
class Apart {
  readonly #ids: Ids;
  constructor(kind: "files" | "texts") {
    this.#ids = new Ids(kind);
  }
  add(id: string): void {
    this.#ids.add(id);
  }
  has(id: string): boolean {
    return this.#ids.has(id);
  }
  *ids(): Generator<string> {
    for (let place = 0; place < this.#ids.size; place++) yield this.#ids.at(place);
  }
  /** Refuses an entry listed twice. */
  check(attempt: Attempt): void {
    this.#ids.check((check) =>
      attempt(() => {
        try {
          check();
        } catch (err) {
          if (!(err instanceof SayError)) throw err;
          const id = String(err.say.values?.record);
          refuse("archive.twice", { record: this.#ids.kind === "files" ? fileEntry(id) : textEntry(id) });
        }
      }),
    );
  }
}
type HeldEntries = { records: Map<string, number>; files: Apart; texts: Apart };

/** The manifest, checked against the entries the container holds. */
async function openManifest(archive: EntryReader, attempt: Attempt) {
  const held = await listEntries(archive, attempt);
  const read = await readManifest(archive, held);
  checkEntries(read.manifest, held, attempt);
  return { ...read, held };
}

/** The container's entries by name, those of records with their sizes. */
async function listEntries(archive: EntryReader, attempt: Attempt): Promise<HeldEntries> {
  const held: HeldEntries = { records: new Map(), files: new Apart("files"), texts: new Apart("texts") };
  const listed = { files: 0, texts: 0 };
  for await (const { name, size } of archive.entries()) {
    const apart = idOfEntry(name);
    if (apart) {
      listed[apart.kind]++;
      checkHeld(listed, 0);
      held[apart.kind].add(apart.id);
      continue;
    }
    if (held.records.has(name)) refuse("archive.twice", { record: oneLine(name) });
    // One no archive has is said below, with the others; a few are enough.
    if (held.records.size > 2 * KINDS.length) refuse("archive.entryName", { entry: oneLine(name) });
    held.records.set(name, size);
  }
  held.files.check(attempt);
  held.texts.check(attempt);
  return held;
}

/** The manifest, and the format its records are in. */
async function readManifest(archive: EntryReader, held: HeldEntries): Promise<{ manifest: Manifest; format: number }> {
  if (!held.records.has(MANIFEST)) refuse("archive.missing", { entry: MANIFEST });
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

/** The entries the manifest lists against those the container holds, and its counts against what the reader has room for, before any is read. */
function checkEntries(manifest: Manifest, held: HeldEntries, attempt: Attempt) {
  for (const kind of KINDS) checkCount(kind, manifest.counts[kind] ?? 0);
  checkHeld(manifest.counts, manifest.choices);
  const listed = new Set<string>([MANIFEST]);
  for (const { name, size } of manifest.entries) {
    attempt(() => {
      const entry = oneLine(name);
      if (listed.has(name)) refuse("archive.twice", { record: entry });
      listed.add(name);
      if (!isEntryName(name) || idOfEntry(name)) refuse("archive.entryName", { entry });
      if (!held.records.has(name)) refuse("archive.missing", { entry });
      if (held.records.get(name) !== size) refuse("archive.size", { entry });
    });
  }
  for (const kind of KINDS) {
    const entry = recordsEntry(kind);
    const counted = manifest.counts[kind] !== undefined;
    if (counted && !listed.has(entry)) attempt(() => refuse("archive.missing", { entry }));
    if (!counted && listed.has(entry)) attempt(() => refuse("archive.count", { entry, listed: 0 }));
  }
  for (const name of held.records.keys()) if (!listed.has(name)) attempt(() => refuse("archive.unlisted", { entry: oneLine(name) }));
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

/** Reads an entry to its end, for its size and hash; gives its first bytes, which tell an image. */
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
  async function* linesOf(kind: Kind): AsyncGenerator<Line> {
    const listed = counts[kind];
    if (listed === undefined) return;
    const entry = entries.get(recordsEntry(kind))!;
    let n = 0;
    for await (const line of lines(contents(archive, entry), entry.name)) {
      if (++n > listed) refuse("archive.count", { entry: entry.name, listed });
      const at = `${entry.name}:${n}`;
      const { lists, commas, colons, characters } = marksOf(line);
      const values = lists + commas + colons;
      const read = () => {
        // The setup's records have lists of their own, each with its limit.
        if (isData(kind) && lists > MAX_LINE_LISTS) refuse("archive.tooManyLists", { record: at, max: MAX_LINE_LISTS });
        if (values > MAX_RECORD_VALUES) refuse("archive.tooManyValues", { record: at, max: MAX_RECORD_VALUES });
        return upgraded(kind, parseJson(line, at), format);
      };
      yield { read, characters, values, at };
    }
    if (n < listed) refuse("archive.count", { entry: entry.name, listed });
  }
  return {
    records: (kind: Kind, attempt: Attempt, begin?: Parameters<typeof joined>[3]) => joined(kind, linesOf(kind), attempt, begin),
    /** A kind whose records are checked, to be read again: it throws what is wrong now. */
    again: <T>(kind: Kind, schema: z.ZodType<T>): Stream<T> =>
      mapped(
        () => joined(kind, linesOf(kind), (check) => check()),
        ({ raw, record }) => parseRecord(schema, raw, record),
      ),
  };
}

/** Checks the long texts records name, each in an entry of its own: a piece at a time, against what its place takes (`LONG`). */
function textChecker(archive: EntryReader, texts: Stream<{ id: string; size: number; sha256: string }>, ids: Ids, attempt: Attempt, has: Has) {
  /** The texts named so far, at their places: one is of one record, or a small archive would have one read a million times. */
  const taken = new Uint8Array(ids.size);
  /** Those of the record just read. */
  let waiting: { record: string; at: string; id: string }[] = [];
  /** The records of texts, gone through once: the writer names them in their order. Reading them again for one named out of it took hours. */
  // A well-known symbol, not data.
  // nosemgrep
  const next = texts[Symbol.asyncIterator]();
  /** Undefined for one named after a later one. */
  async function find(id: string): Promise<Entry | undefined> {
    for (;;) {
      const step = await next.next();
      if (step.done) return undefined;
      const { value } = step;
      if (value.id === id) return { name: textEntry(id), size: value.size, sha256: value.sha256 };
    }
  }
  return {
    keep(kind: Kind, record: { id: string }): void {
      for (const { at, of, key } of longTexts(kind, record)) {
        const id = (of[key] as { textId?: string }).textId;
        if (id === undefined) continue;
        const place = ids.place(id);
        if (taken[place] === 1) refuse("archive.textTwice", { record: record.id, at, id });
        taken[place] = 1;
        waiting.push({ record: `${kind} ${record.id}`, at, id });
      }
    },
    async run(): Promise<void> {
      const now = waiting;
      waiting = [];
      for (const { record, at, id } of now) {
        const [kind, of] = record.split(" ") as [Kind, string];
        const { max = Infinity, json } = LONG[kind]![at]!;
        const reader = json && new JsonReader(json === "object");
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        const problem = async () => {
          let length = 0;
          /** The end of the piece before: a mark may be cut in two. */
          let before = "";
          const wrong = () => refuse("archive.record", { record: of, at });
          const read = (chunk?: Uint8Array) => {
            try {
              return decoder.decode(chunk, { stream: chunk !== undefined });
            } catch {
              return wrong();
            }
          };
          const entry = await find(id);
          if (!entry) return wrong();
          for await (const chunk of contents(archive, entry)) {
            const piece = read(chunk);
            length += piece.length;
            if (length > max) refuse("archive.limit", { record: of, at, max });
            if (piece.includes("\0") || reader?.push(piece) === false) wrong();
            if (!isHistory(kind) || at === SIGNED) continue;
            const seen = before + piece;
            for (const named of idsInCode(seen))
              if (!named.kind || !has(named.kind, named.id)) refuse("archive.noRecord", { record: of, at: "texts", id: named.id });
            before = seen.slice(-MAX_MARK);
          }
          read();
          if (reader?.end() === false) wrong();
        };
        const found = await problem().catch((err: unknown) => err);
        attempt(() => {
          if (found !== undefined) throw found as Error;
        });
      }
    },
  };
}

/** Checks what the `SKILL.md` of each skill's folders says, a file's text read once, however many skills name it. */
async function checkSkillTexts(skills: Stream<SetupRecord<"skills">>, files: Ids, archive: EntryReader, attempt: Attempt): Promise<void> {
  /** The folder each file was last read for, at its place. */
  const folders = new Digests(files.size);
  await each(skills, async (skill) => {
    const texts = new SkillTexts();
    attempt(() => texts.add(skill));
    for (const { id, folder } of texts.files()) {
      const place = files.place(id);
      // Read again for another folder, whose name it can't have too: a problem, which are counted.
      if (folders.is(place, folder)) continue;
      folders.set(place, folder);
      const chunks: Uint8Array[] = [];
      // Its bytes were hashed with the others.
      for await (const chunk of archive.open(fileEntry(id))) chunks.push(chunk);
      attempt(() => texts.check(id, Buffer.concat(chunks)));
    }
  });
}
