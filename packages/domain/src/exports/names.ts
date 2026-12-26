import { createHash } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { checkHeld } from "../archive/checks.ts";
import { ID_BYTES, type Kind, KINDS, MAX_HELD_BYTES, PREFIX, refuse } from "../archive/format.ts";
import { inCode } from "../archive/ids.ts";
import type { Tx } from "../db/client.ts";
import { opened } from "./cursor.ts";

// An export's own ids: each thing of the workspace is a number of its kind, and what names one it doesn't hold any more says
// only that two places name the same (`archive/format.ts`). A workspace may have millions: their ids are in typed arrays,
// outside the heap, 21 bytes each (`Ids`), where a `Map` of texts takes a hundred in it.

const DATABASE_ID = /\b([a-z]+)_[0-9A-Z]{26}\b/g;

/** What each character of a ULID says, by its code; -1 for any other. */
const DIGITS = new Int8Array(128).fill(-1);
[..."0123456789ABCDEFGHJKMNPQRSTVWXYZ"].forEach((c, i) => (DIGITS[c.charCodeAt(0)] = i));
const ULID_LENGTH = 26;

/** The key looked for or added, one at a time: four numbers of 32 bits. */
const KEY = new Uint32Array(4);
/** Writes an id's key: its ULID's 16 bytes, its prefix in the first four; of an id of another form, 16 bytes of its digest. */
function keyed(id: string): void {
  const from = id.length - ULID_LENGTH;
  if (ulidOf(id, from)) return;
  const digest = createHash("sha256").update(id).digest();
  for (let i = 0; i < 4; i++) KEY[i] = digest.readUInt32LE(i * 4);
}
function ulidOf(id: string, from: number): boolean {
  // A prefix of up to six letters is one number below 2^32.
  if (from < 2 || from > 7 || id[from - 1] !== "_") return false;
  let prefix = 0;
  for (let i = 0; i < from - 1; i++) {
    const letter = id.charCodeAt(i) - 96;
    if (letter < 1 || letter > 26) return false;
    prefix = prefix * 27 + letter;
  }
  // 128 bits: three of the first character, five of each other.
  let word = 0;
  let room = 32;
  let at = 0;
  for (let i = 0; i < ULID_LENGTH; i++) {
    const bits = i === 0 ? 3 : 5;
    const digit = DIGITS[id.charCodeAt(from + i)] ?? -1;
    if (digit < 0 || digit >= 1 << bits) return false;
    if (bits <= room) {
      word = (word << bits) | digit;
      room -= bits;
    } else {
      const left = bits - room;
      KEY[at++] = (word << room) | (digit >>> left);
      word = digit & ((1 << left) - 1);
      room = 32 - left;
    }
  }
  KEY[at] = word;
  KEY[0] = KEY[0]! ^ prefix;
  return true;
}

const CHUNK_BITS = 12;
const CHUNK = 2 ** CHUNK_BITS;
/** How much of the places is taken at most: past it, a search goes through too many. */
const FULL = 0.8;

/**
 * Ids, each a number from 1 in the order they were added: 16 bytes for its key, and 5 to find it by, or up to 7.5 where they are
 * looked for while more are added. The keys are in pieces, so that none is copied as they grow.
 */
class Ids {
  size = 0;
  readonly #keys: Uint32Array[] = [];
  /** The number of the id each place has, or 0: an id is at the first place free from its own. */
  #places = new Uint32Array(0);
  /** How many of the ids have their place. */
  #placed = 0;

  add(id: string): number {
    keyed(id);
    if (this.size % CHUNK === 0) this.#keys.push(new Uint32Array(CHUNK * 4));
    this.#keys.at(-1)!.set(KEY, (this.size % CHUNK) * 4);
    return ++this.size;
  }

  /** An id's number; 0 when it isn't there. */
  find(id: string): number {
    this.#place();
    if (this.size === 0) return 0;
    keyed(id);
    const places = this.#places;
    for (let place = this.#first(KEY, 0); places[place] !== 0; place = (place + 1) % places.length) {
      const n = places[place]!;
      const keys = this.#keys[(n - 1) >>> CHUNK_BITS]!;
      const at = ((n - 1) % CHUNK) * 4;
      if (keys[at] === KEY[0] && keys[at + 1] === KEY[1] && keys[at + 2] === KEY[2] && keys[at + 3] === KEY[3]) return n;
    }
    return 0;
  }

  #first(keys: Uint32Array, at: number): number {
    const mixed = Math.imul(keys[at]! ^ Math.imul(keys[at + 1]!, 0x9e3779b1) ^ Math.imul(keys[at + 2]!, 0x85ebca77) ^ keys[at + 3]!, 0xc2b2ae3d);
    return ((mixed ^ (mixed >>> 15)) >>> 0) % this.#places.length;
  }

  /** Gives each id added since the last search its place. */
  #place(): void {
    if (this.#placed === this.size) return;
    if (this.size > this.#places.length * FULL) {
      const room = Math.ceil((this.size / FULL) * (this.#placed === 0 ? 1 : 1.5)) + 1;
      // The old ones go first: all are placed again from their keys.
      this.#places = new Uint32Array(0);
      this.#places = new Uint32Array(room);
      this.#placed = 0;
    }
    for (; this.#placed < this.size; this.#placed++) {
      const keys = this.#keys[this.#placed >>> CHUNK_BITS]!;
      let place = this.#first(keys, (this.#placed % CHUNK) * 4);
      while (this.#places[place] !== 0) place = (place + 1) % this.#places.length;
      this.#places[place] = this.#placed + 1;
    }
  }
}

/** How many ids are read at a time. */
const PAGE = 10_000;

export class Names {
  readonly #ids = new Map<Kind, Ids>();
  /** What is gone, and is still named. */
  readonly #gone = new Ids();
  /** Who has an account, by the id that stood for them until they accepted their invitation (`held.ts`). */
  readonly #same = new Map<string, string>();

  /** One id names whom another does. */
  same(id: string, as: string): void {
    this.#same.set(id, as);
  }
  /** Numbers a thing: the next of its kind. */
  add(kind: Kind, id: string): void {
    const ids = this.#ids.get(kind) ?? new Ids();
    this.#ids.set(kind, ids);
    ids.add(id);
  }
  /** Numbers every thing `query` gives the `id` of, in its order. More than the reader has room for are refused as they are read. */
  async number(tx: Tx, kind: Kind, query: SQL): Promise<void> {
    const cursor = await opened(tx, query);
    for (let full = true; full;) {
      const rows = await cursor.next(PAGE);
      for (const { id } of rows) this.add(kind, id as string);
      checkHeld(Object.fromEntries([...this.#ids].map(([of, ids]) => [of, ids.size])), 0);
      full = rows.length === PAGE;
    }
    await cursor.close();
  }

  /** Its number among those of its kind, from 1; 0 for what isn't there. */
  place(kind: Kind, id: string): number {
    return this.#ids.get(kind)?.find(id) ?? 0;
  }
  has(kind: Kind, id: string): boolean {
    return this.place(kind, id) > 0;
  }
  count(kind: Kind): number {
    return this.#ids.get(kind)?.size ?? 0;
  }
  /** Its id in the archive; undefined for what isn't there. */
  find = (kinds: Kind | readonly Kind[], id: string): string | undefined => {
    const of = this.#same.get(id) ?? id;
    for (const kind of [kinds].flat()) {
      const n = this.place(kind, of);
      if (n > 0) return `${PREFIX[kind]}${n}`;
    }
    return undefined;
  };
  /** Its id in the archive; null for none, and for what is gone. */
  its = (kinds: Kind | readonly Kind[], id: string | null | undefined): string | null => (id ? (this.find(kinds, id) ?? null) : null);
  /** Its id in the archive, or the one all that name what is gone share. */
  named = (kinds: Kind | readonly Kind[], id: string): string => {
    const found = this.find(kinds, id);
    if (found) return found;
    const n = this.#gone.find(id) || this.#gone.add(id);
    const held = n * ID_BYTES;
    if (held > MAX_HELD_BYTES) refuse("archive.tooManyHeld", { held: Math.ceil(held / 2 ** 20), max: MAX_HELD_BYTES / 2 ** 20 });
    return `x${n}`;
  };
  nameOrNull = (kinds: Kind | readonly Kind[], id: string | null | undefined): string | null => (id ? this.named(kinds, id) : null);
  /** Those of a list that are there. */
  those = (kind: Kind, ids: Iterable<string>): string[] => [...ids].flatMap((id) => this.find(kind, id) ?? []);
  /** The id no field has, for a field that is gone: the writer leaves it out. */
  field = (id: string): string => this.find("fields", id) ?? `f${this.count("fields") + 1}`;
  /** A text, or JSON as its text, with each id of what is there as its mark. */
  text = (value: string): string =>
    value.replaceAll(DATABASE_ID, (id) => {
      const found = this.find(KINDS, id);
      return found ? inCode(found) : id;
    });
}
