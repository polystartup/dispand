import { oneLine } from "../text.ts";
import { type Attempt, checkFirst, FIRST, isObject, type Kind, kindOf, MAX_LINE_BYTES, MAX_RECORD_CHARACTERS, MAX_RECORD_VALUES, refuse } from "./format.ts";
import { LONG } from "./long.ts";
import { unknownKey } from "./history.ts";

// A record too large for a line is several, its parts, one after the other. Each repeats the id and adds
// at least one key or list item; all but the last have `more`. A list goes on where the part before left it, and so
// does its last item where that one has `more` too. A text too large for a line is a list of its pieces.

/** Kept of each line for what a part repeats: the ids, the keys it is under, each `more`. */
const REPEATED_BYTES = 2048;
/** Of a text, in one piece: at most six bytes each. */
const PIECE_CHARACTERS = 100_000;
/** No record nests what is split deeper: a plugin's table's `definition.fields[].choices[]`. */
const MAX_DEPTH = 10;

/** What each part of a record repeats. */
const headOf = (kind: Kind, record: Record<string, unknown>) => (kind === "rows" ? { id: record.id, tableId: record.tableId } : { id: record.id });

/** The bytes of a value as JSON, never made as one string: a change may take 240 MB. */
export function bytesOf(value: unknown): number {
  // Past a line already: how far doesn't matter, and the text escaped would be another as long.
  if (typeof value === "string" && value.length > MAX_LINE_BYTES) return value.length + 2;
  if (typeof value !== "object" || value === null) return Buffer.byteLength(JSON.stringify(value));
  let size = 0;
  if (Array.isArray(value)) for (const item of value) size += bytesOf(item) + 1;
  else for (const [key, item] of Object.entries(value)) size += bytesOf(key) + bytesOf(item) + 2;
  // Its brackets, less the comma its last one doesn't have.
  return size === 0 ? 2 : size + 1;
}

/** The lists, objects, commas and keys of a value as JSON, which bound how many values it holds: as the reader counts them in a line. */
export function valuesOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const list = Array.isArray(value);
  const items: unknown[] = list ? value : Object.values(value);
  let count = Math.max(list ? items.length : 2 * items.length, 1);
  for (const item of items) count += valuesOf(item);
  return count;
}

/** The characters of the texts and keys of a value, as the reader counts them in a line. */
function charactersOf(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  let count = 0;
  if (Array.isArray(value)) for (const item of value) count += charactersOf(item);
  else for (const [key, item] of Object.entries(value)) count += key.length + charactersOf(item);
  return count;
}

/** Each object of a record that holds one of its long texts, as a text, a list of its pieces or the id of its own entry, with the key it is under. */
export function* longTexts(kind: Kind, record: unknown): Generator<{ at: string; of: Record<string, unknown>; key: string }> {
  function* under(value: unknown, [step, ...rest]: string[]): Generator<{ of: Record<string, unknown>; key: string }> {
    if (!isObject(value) || step === undefined) return;
    const key = step.replace("[]", "");
    const next = value[key];
    if (rest.length === 0) {
      if (next !== undefined && next !== null) yield { of: value, key };
    } else for (const item of step === key ? [next] : Array.isArray(next) ? next : []) yield* under(item, rest);
  }
  for (const at of Object.keys(LONG[kind] ?? {})) for (const found of under(record, at.split("."))) yield { at, ...found };
}

const lengthOf = (pieces: string[]) => pieces.reduce((length, piece) => length + piece.length, 0);
const isPieces = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((piece) => typeof piece === "string");

/** Refuses a long text past its limit, by its place. */
function checkLong(kind: Kind, at: string, length: number, record: string): void {
  const max = LONG[kind]?.[at]?.max;
  if (max !== undefined && length > max) refuse("archive.limit", { record, at, max });
}

/** Joins the pieces of a record's long texts, one text at a time, each in its place. `characters`: the record's, which with those of the text must stay under its ceiling. */
function glue(kind: Kind, whole: unknown, record: string, characters: number): void {
  for (const { at, of, key } of longTexts(kind, whole)) {
    const pieces = of[key];
    if (!isPieces(pieces)) continue;
    const length = lengthOf(pieces);
    checkLong(kind, at, length, record);
    if (characters + length > MAX_RECORD_CHARACTERS) refuse("archive.recordTooLarge", { record, max: MAX_RECORD_CHARACTERS });
    of[key] = pieces.join("");
  }
}

/** What a value and its key take of a line, and whether that is more than a part has room for, which cuts it. */
const sizeOf = (key: string, value: unknown) => bytesOf(key) + bytesOf(value) + 2;
const isCut = (size: number) => size > MAX_LINE_BYTES - REPEATED_BYTES;

/** The characters the reader holds of a record at most (`MAX_RECORD_CHARACTERS`): those of each of its parts, what they repeat included, and of its longest text in pieces again. */
export function heldCharacters(kind: Kind, record: { id: string }): number {
  let count = 0;
  for (const part of partsOf(kind, record)) count += charactersOf(part);
  let longest = 0;
  for (const { of, key } of longTexts(kind, record)) {
    const text = of[key];
    if (typeof text === "string" && isCut(sizeOf(key, text))) longest = Math.max(longest, text.length);
  }
  return count + longest;
}

/** A text in pieces, none ending within a character. */
export function* pieces(text: string) {
  for (let from = 0, to = 0; from < text.length; from = to) {
    to = from + PIECE_CHARACTERS;
    // Never between the two halves of a character.
    if (/[\uD800-\uDBFF]/.test(text.charAt(to - 1))) to--;
    yield text.slice(from, to);
  }
}

/** The records a checked one is written as: itself, or as few parts as hold it in order when it would pass the ceiling of a line. */
export function* partsOf(kind: Kind, record: { id: string }): Generator<object> {
  // With its line feed.
  if (bytesOf(record) < MAX_LINE_BYTES) {
    yield record;
    return;
  }
  const head = headOf(kind, record);
  type Node = Record<string, unknown> | unknown[];
  /** What the current part is being added to: the record, then each object or list open in it. */
  let open: { key: string; node: Node }[] = [];
  let left = 0;
  let added = false;
  const put = (key: string, value: unknown, size: number) => {
    const { node } = open.at(-1)!;
    if (Array.isArray(node)) node.push(value);
    else node[key] = value;
    left -= size;
  };
  const enter = (key: string, node: Node) => {
    put(key, node, bytesOf(key) + bytesOf({ more: true }) + 2);
    open.push({ key, node });
  };
  const start = () => {
    const under = open.slice(1);
    open = [{ key: "", node: { ...head } }];
    left = MAX_LINE_BYTES - bytesOf({ ...head, more: true }) - 1;
    added = false;
    for (const { key, node } of under) enter(key, Array.isArray(node) ? [] : {});
  };
  /** Ends the current part, and opens in the next one what is open in it. */
  const next = () => {
    const part = open[0]!.node;
    for (const [i, { node }] of open.entries()) if (!Array.isArray(node) && (i === 0 || Array.isArray(open[i - 1]!.node))) node.more = true;
    start();
    return part;
  };
  function* add(key: string, value: unknown): Generator<object> {
    const size = sizeOf(key, value);
    // What a line has room for is never cut.
    const whole = !isCut(size);
    if (added && left < (whole ? size : REPEATED_BYTES)) yield next();
    if (whole) {
      put(key, value, size);
      added = true;
      return;
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      enter(key, {});
      for (const [k, v] of Object.entries(value!)) yield* add(k, v);
    } else {
      enter(key, []);
      for (const item of Array.isArray(value) ? value : pieces(value as string)) yield* add("", item);
    }
    open.pop();
  }
  start();
  for (const [key, value] of Object.entries(record)) if (!Object.hasOwn(head, key)) yield* add(key, value);
  yield open[0]!.node;
}

/**
 * Gives each item of a stream to `use`, dropped before the next is read: a loop's variable keeps the last item until the next is
 * there, and an ended loop's for as long as its function runs, each of them a record of the largest size. Neither the reader nor the writer has another loop over records.
 */
export async function each<T>(items: AsyncIterable<T> | Iterable<T>, use: (item: T) => void | Promise<void>): Promise<void> {
  // Well-known symbols, not data.
  // nosemgrep
  const from = Symbol.asyncIterator in items ? items[Symbol.asyncIterator]() : items[Symbol.iterator]();
  for (;;) {
    let next: IteratorResult<T, unknown> | undefined = await from.next();
    if (next.done) return;
    await use(next.value);
    next = undefined;
  }
}
/** A stream of what `make` makes of each item of another, of which it holds none meanwhile. */
export const mapped = <T, U>(items: () => AsyncIterable<T> | Iterable<T>, make: (item: T) => U): AsyncIterable<U> => ({
  async *[Symbol.asyncIterator]() {
    const given = items();
    // Well-known symbols, not data.
    // nosemgrep
    const from = Symbol.asyncIterator in given ? given[Symbol.asyncIterator]() : given[Symbol.iterator]();
    for (;;) {
      let next: IteratorResult<T, unknown> | undefined = await from.next();
      if (next.done) return;
      let made: U | undefined = make(next.value);
      next = undefined;
      yield made;
      made = undefined;
    }
  },
});

type Json = Record<string, unknown>;

/** Of each list of a long text's pieces, how many characters it has so far. */
type Lengths = WeakMap<unknown[], number>;
/** The record whose parts are joined. */
type Joining = { kind: Kind; record: string; lengths: Lengths };

/** Adds what a part has to the record so far, and says how many keys and list items that is. A cell is in one part only. */
function join(of: Joining, whole: Json, part: Json, path = "", depth = 0): number {
  const { kind, record, lengths } = of;
  let added = 0;
  for (const [key, value] of Object.entries(part)) {
    const at = path + key;
    const twice = () => refuse("archive.partTwice", { record, at: oneLine(at) });
    if (!Object.hasOwn(whole, key)) {
      // Never `whole[key] =`, which would lose a `__proto__` that the schema refuses.
      Object.defineProperty(whole, key, { value, configurable: true, enumerable: true, writable: true });
      added++;
      continue;
    }
    const had = whole[key];
    if (depth >= MAX_DEPTH || ["cells.", "before.", "after."].includes(path)) return twice();
    if (isObject(had) && isObject(value)) added += join(of, had, value, `${at}.`, depth + 1);
    else if (Array.isArray(had) && Array.isArray(value)) {
      const last: unknown = had.at(-1);
      let from = 0;
      if (isObject(last) && last.more === true && value.length > 0) {
        if (!isObject(value[0])) return twice();
        const { more, ...rest } = value[0];
        delete last.more;
        if (join(of, last, rest, `${at}[].`, depth + 1) === 0) refuse("archive.partEmpty", { record });
        if (more !== undefined) last.more = more;
        from = 1;
        added++;
      }
      if (LONG[kind]?.[at] && isPieces(had) && isPieces(value)) {
        // As its pieces come: a text past its limit is never held whole, nor joined.
        const length = (lengths.get(had) ?? lengthOf(had)) + lengthOf(value);
        checkLong(kind, at, length, record);
        lengths.set(had, length);
      }
      for (; from < value.length; from++, added++) had.push(value[from]);
    } else return twice();
  }
  return added;
}

/** A line of an entry: what reads its JSON, its characters (`charactersOf`), its values (`valuesOf`), and its place, which names it in a problem when its id can't. */
export type Line = { read: () => unknown; characters: number; values: number; at: string };
/** A record in one piece, unchecked but for its parts, with the name its problems give it. */
export type Whole = { raw: unknown; record: string };

/**
 * A kind's records in order, each joined from its parts. Every kind is read through this. `begin` is called at a record's
 * first part, with its id. A record with a wrong part is one problem, and isn't given.
 */
export async function* joined(
  kind: Kind,
  lines: AsyncIterable<Line>,
  attempt: Attempt,
  begin: (id: string, raw: Json) => void = () => {},
): AsyncGenerator<Whole> {
  type Open = { id: unknown; record: string; whole: Json; characters: number; values: number; wrong: boolean };
  let open = undefined as Open | undefined;
  const lengths: Lengths = new WeakMap();
  for await (const { read, characters, values, at } of lines) {
    let done = undefined as Whole | undefined;
    attempt(() => {
      const raw = read();
      const json: Json = isObject(raw) ? raw : {};
      if (open && open.id !== json.id) {
        const { record } = open;
        open = undefined;
        attempt(() => refuse("archive.partsApart", { record }));
      }
      const { more, ...part } = json;
      const first = !open;
      const known = kindOf(json.id) !== undefined;
      const head = headOf(kind, json);
      const now = open ?? { id: json.id, record: known ? (json.id as string) : at, whole: { ...head }, characters: 0, values: 0, wrong: false };
      open = more === true ? now : undefined;
      const { record, whole, wrong } = now;
      if (wrong) return;
      now.wrong = true;
      if (more !== undefined && more !== true) refuse("archive.record", { record, at: "more" });
      if (first && known) begin(json.id as string, json);
      const unknown = unknownKey(kind, part);
      if (unknown !== undefined) refuse("archive.unknownKey", { record, key: oneLine(unknown) });
      now.values += values;
      if (now.values > MAX_RECORD_VALUES) refuse("archive.tooManyValues", { record, max: MAX_RECORD_VALUES });
      now.characters += characters;
      if (first && !more) {
        glue(kind, raw, record, now.characters);
        done = { raw, record };
        return;
      }
      if (now.characters > MAX_RECORD_CHARACTERS) refuse("archive.recordTooLarge", { record, max: MAX_RECORD_CHARACTERS });
      for (const [key, value] of Object.entries(head)) {
        if (typeof value !== "string") refuse("archive.record", { record, at: key });
        if (value !== whole[key]) refuse("archive.partOfOther", { record, id: oneLine(value) });
        delete part[key];
      }
      if (kind === "rows") checkFirst(json, record, first);
      // A row without a cell is whole, so a part without one adds nothing, whatever else it gives.
      if (kind === "rows" && first) {
        for (const at of FIRST) {
          whole[at] = part[at];
          delete part[at];
        }
        whole.cells = {};
      }
      if (join({ kind, record, lengths }, whole, part) === 0) refuse("archive.partEmpty", { record });
      now.wrong = false;
      if (more) return;
      glue(kind, whole, record, now.characters);
      done = { raw: whole, record };
    });
    if (done) yield done;
    // Dropped before the next is read, or two would be held (`each`).
    done = undefined;
  }
  const left = open?.record;
  if (left !== undefined) attempt(() => refuse("archive.partMissing", { record: left }));
}
