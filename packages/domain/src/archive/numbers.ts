import { createHash, randomInt } from "node:crypto";

const odd = () => randomInt(2 ** 31) * 2 + 1;

/**
 * Pairs of a whole number from 1 to 2^53 and a 32-bit one, in typed arrays: some 24 bytes each, outside the heap, where a
 * `Map` of strings takes a hundred in it. An archive may have millions of ids. Seeded, so that no archive chooses ids that
 * all go to one place.
 */
export class Pairs {
  #keys = new Float64Array(16);
  #values = new Int32Array(16);
  #size = 0;
  readonly #seeds = [odd(), odd(), odd()] as const;

  #start(key: number): number {
    let hash = Math.imul(key >>> 0, this.#seeds[0]) ^ Math.imul(Math.floor(key / 2 ** 32), this.#seeds[1]);
    hash = Math.imul(hash ^ (hash >>> 15), this.#seeds[2]);
    return (hash ^ (hash >>> 13)) & (this.#keys.length - 1);
  }

  /** Adds a pair, and says whether it wasn't there. */
  add(key: number, value = 0): boolean {
    if (this.#size * 2 >= this.#keys.length) this.#grow();
    let at = this.#start(key);
    for (; this.#keys[at] !== 0; at = (at + 1) & (this.#keys.length - 1)) if (this.#keys[at] === key && this.#values[at] === value) return false;
    this.#keys[at] = key;
    this.#values[at] = value;
    this.#size++;
    return true;
  }

  /** A value the number was added with; undefined when it wasn't. */
  get(key: number): number | undefined {
    for (let at = this.#start(key); this.#keys[at] !== 0; at = (at + 1) & (this.#keys.length - 1)) if (this.#keys[at] === key) return this.#values[at];
    return undefined;
  }

  #grow() {
    const [keys, values] = [this.#keys, this.#values];
    this.#keys = new Float64Array(keys.length * 2);
    this.#values = new Int32Array(keys.length * 2);
    this.#size = 0;
    for (const [i, key] of keys.entries()) if (key !== 0) this.add(key, values[i]);
  }
}

/** The number of an id as the format writes it (`ID`): its prefix is its kind's. */
export const numberOf = (id: string): number => Number(/\d+$/.exec(id)![0]);

const sha256 = (value: string) => createHash("sha256").update(value).digest();
/** A text's hash, kept in its place: a sender makes a text as long as they like. */
export const digest = (text: string): string => sha256(text).toString("base64");

/** What was seen, by 80 bits of its hash: two of a million different ones are alike once in a trillion archives. */
export class Seen {
  #pairs = new Pairs();
  /** Whether it is new. */
  add(value: unknown): boolean {
    const hash = sha256(JSON.stringify(value));
    return this.#pairs.add(hash.readUIntBE(0, 6) + 1, hash.readInt32BE(6));
  }
}
