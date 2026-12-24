import { createHash, randomInt } from "node:crypto";

/** The bits of an id's number (`ID`: below 10^12) and of the value kept with it, which fill 64. */
const VALUE_BITS = 24n;
/** The most a number's value may be. */
export const MAX_VALUE = 2 ** Number(VALUE_BITS) - 1;

/**
 * Whole numbers from 1 to 10^12, each with a value up to `MAX_VALUE`, in one typed array: 8 bytes each, outside the heap, where
 * a `Map` of strings takes a hundred in it. An archive may have ten million ids. They are sorted once, as the first is
 * looked for, then found by halves. `room`: how many there will be, when that is known, so that none is copied to a larger array.
 */
export class Numbers {
  #all: BigUint64Array;
  #size = 0;
  #sorted = true;
  constructor(room = 0) {
    this.#all = new BigUint64Array(room);
  }

  add(number: number, value = 0): void {
    if (this.#size === this.#all.length) {
      const more = new BigUint64Array(Math.max(16, Math.ceil(this.#size * 1.5)));
      more.set(this.#all);
      this.#all = more;
    }
    this.#all[this.#size++] = (BigInt(number) << VALUE_BITS) | BigInt(value);
    this.#sorted = false;
  }

  #sort(): void {
    if (this.#sorted) return;
    this.#all.subarray(0, this.#size).sort();
    this.#sorted = true;
  }

  get size(): number {
    return this.#size;
  }

  /** A number's place among them all in order, from 0; -1 when it isn't there. */
  place(number: number): number {
    this.#sort();
    const all = this.#all;
    const least = BigInt(number) << VALUE_BITS;
    let from = 0;
    let to = this.#size;
    while (from < to) {
      const middle = (from + to) >>> 1;
      if (all[middle]! < least) from = middle + 1;
      else to = middle;
    }
    return from < this.#size && all[from]! >> VALUE_BITS === BigInt(number) ? from : -1;
  }

  /** The value a number was added with; undefined when it wasn't. */
  get(number: number): number | undefined {
    const place = this.place(number);
    return place === -1 ? undefined : Number(this.#all[place]! & BigInt(MAX_VALUE));
  }

  /** The number at a place. */
  at(place: number): number {
    this.#sort();
    return Number(this.#all[place]! >> VALUE_BITS);
  }

  /** Each number added more than once, as often as it was again. */
  *repeated(): Generator<number> {
    this.#sort();
    for (let i = 1; i < this.#size; i++) if (this.#all[i]! >> VALUE_BITS === this.#all[i - 1]! >> VALUE_BITS) yield Number(this.#all[i]! >> VALUE_BITS);
  }
}

const odd = () => randomInt(2 ** 31) * 2 + 1;

/**
 * Pairs of a hash of up to 53 bits, never 0, and a 32-bit number, in typed arrays: 15 bytes each when `room` says how many
 * there will be. Seeded, so that no archive chooses what all goes to one place.
 */
class Pairs {
  #keys: Float64Array;
  #values: Int32Array;
  #size = 0;
  readonly #seeds = [odd(), odd(), odd()] as const;
  constructor(room: number) {
    // Four in five taken at most.
    this.#keys = new Float64Array(Math.ceil(room * 1.25) + 16);
    this.#values = new Int32Array(this.#keys.length);
  }

  /** The place of a key's pair, with this value if one is asked for, or the empty one it would take. */
  #at(key: number, value?: number): number {
    let hash = Math.imul(key >>> 0, this.#seeds[0]) ^ Math.imul(Math.floor(key / 2 ** 32), this.#seeds[1]);
    hash = Math.imul(hash ^ (hash >>> 15), this.#seeds[2]);
    let at = Math.floor((((hash ^ (hash >>> 13)) >>> 0) / 2 ** 32) * this.#keys.length);
    while (this.#keys[at] !== 0 && !(this.#keys[at] === key && (value === undefined || this.#values[at] === value)))
      at = at + 1 === this.#keys.length ? 0 : at + 1;
    return at;
  }

  #put(at: number, key: number, value: number): void {
    this.#keys[at] = key;
    this.#values[at] = value;
    if (++this.#size * 1.25 <= this.#keys.length) return;
    const [keys, values] = [this.#keys, this.#values];
    this.#keys = new Float64Array(keys.length * 2);
    this.#values = new Int32Array(keys.length * 2);
    for (const [i, held] of keys.entries()) {
      if (held === 0) continue;
      const to = this.#at(held, values[i]);
      this.#keys[to] = held;
      this.#values[to] = values[i]!;
    }
  }

  /** Adds a pair, and says whether it wasn't there. */
  add(key: number, value: number): boolean {
    const at = this.#at(key, value);
    if (this.#keys[at] !== 0) return false;
    this.#put(at, key, value);
    return true;
  }
  has(key: number, value: number): boolean {
    return this.#keys[this.#at(key, value)] !== 0;
  }
  /** A key's number; undefined when it isn't there. */
  get(key: number): number | undefined {
    const at = this.#at(key);
    return this.#keys[at] === 0 ? undefined : this.#values[at];
  }
  /** The number a key was first added with: this one, if it wasn't there. */
  first(key: number, value: number): number {
    const at = this.#at(key);
    if (this.#keys[at] !== 0) return this.#values[at]!;
    this.#put(at, key, value);
    return value;
  }
  /** Adds one to a key's number, and gives it. */
  up(key: number): number {
    const at = this.#at(key);
    if (this.#keys[at] !== 0) return ++this.#values[at]!;
    this.#put(at, key, 1);
    return 1;
  }
}

/** The number of an id as the format writes it (`ID`): its prefix is its kind's. */
export const numberOf = (id: string): number => Number(/\d+$/.exec(id)![0]);

const sha256 = (value: string) => createHash("sha256").update(value).digest();
/** Half the bytes of a text's hash: what is told by them is told from any other. */
const DIGEST = 16;
/** What `Digests` holds at a place, and `Seen` or `Tally` of each thing: an eight-byte hash and a number, four in five places taken. */
export const DIGEST_BYTES = DIGEST + 1;
export const SEEN_BYTES = 12 * 1.25;
/** A hash of a text at each of some places, instead of the text, which a sender makes as long as they like. */
export class Digests {
  readonly #bytes: Uint8Array;
  readonly #there: Uint8Array;
  constructor(room: number) {
    this.#bytes = new Uint8Array(room * DIGEST);
    this.#there = new Uint8Array(room);
  }
  set(place: number, text: string): void {
    this.#bytes.set(sha256(text).subarray(0, DIGEST), place * DIGEST);
    this.#there[place] = 1;
  }
  has(place: number): boolean {
    return this.#there[place] === 1;
  }
  /** Whether the text there is this one. */
  is(place: number, text: string): boolean {
    return (
      this.has(place) &&
      sha256(text)
        .subarray(0, DIGEST)
        .equals(this.#bytes.subarray(place * DIGEST, (place + 1) * DIGEST))
    );
  }
}

const hashOf = (value: unknown) => {
  const hash = sha256(JSON.stringify(value));
  return [hash.readUIntBE(0, 6) + 1, hash.readInt32BE(6)] as const;
};

/** What was seen, by 80 bits of its hash: two of a million different ones are alike once in a trillion archives. */
export class Seen {
  #pairs: Pairs;
  constructor(room = 0) {
    this.#pairs = new Pairs(room);
  }
  /** Whether it is new. */
  add(value: unknown): boolean {
    return this.#pairs.add(...hashOf(value));
  }
  has(value: unknown): boolean {
    return this.#pairs.has(...hashOf(value));
  }
}

/** Whose each thing is, by the numbers of both: the first that has it. */
export class Owners {
  #pairs: Pairs;
  constructor(room = 0) {
    this.#pairs = new Pairs(room);
  }
  /** Who has it, which is `owner` if nobody had. */
  first(thing: number, owner: number): number {
    return this.#pairs.first(thing, owner);
  }
  /** Who has it; undefined when nobody does. */
  of(thing: number): number | undefined {
    return this.#pairs.get(thing);
  }
}

/** How often each thing was counted, by 48 bits of its hash: two alike would be counted together, which matters only to one near a limit. */
export class Tally {
  #pairs: Pairs;
  constructor(room = 0) {
    this.#pairs = new Pairs(room);
  }
  /** Counts it once more, and gives how often it was. */
  up(value: unknown): number {
    return this.#pairs.up(hashOf(value)[0]);
  }
}
