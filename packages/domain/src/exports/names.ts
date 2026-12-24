import { type Kind, KINDS, PREFIX, refuse } from "../archive/format.ts";
import { inCode } from "../archive/ids.ts";

// An export's own ids: each thing of the workspace is a number of its kind, and what names one it doesn't hold any more says
// only that two places name the same (`archive/format.ts`).

/**
 * The most things one export numbers.
 * shortcut: the ids are a map in memory, some 100 bytes each: 200 MB at this ceiling, of the 316 MB the app leaves in a
 * container of 1 GB. Number them in sorted arrays, as `archive/numbers.ts` does, when a workspace is refused for it.
 */
export const MAX_THINGS = 2_000_000;

const DATABASE_ID = /\b([a-z]+)_[0-9A-Z]{26}\b/g;

export class Names {
  readonly #ids = Object.fromEntries(KINDS.map((kind) => [kind, new Map()])) as unknown as Record<Kind, Map<string, number>>;
  /** Which kinds have ids of each prefix of the database's: a text's ids are looked for there. */
  readonly #kinds = new Map<string, Set<Kind>>();
  readonly #gone = new Map<string, number>();
  #things = 0;

  /** Numbers a thing: the next of its kind. */
  add(kind: Kind, id: string): void {
    if (++this.#things > MAX_THINGS) refuse("export.tooManyThings", { max: MAX_THINGS });
    const ids = this.#ids[kind];
    ids.set(id, ids.size + 1);
    const prefix = id.slice(0, id.indexOf("_"));
    const kinds = this.#kinds.get(prefix) ?? new Set();
    this.#kinds.set(prefix, kinds.add(kind));
  }
  has(kind: Kind, id: string): boolean {
    return this.#ids[kind].has(id);
  }
  count(kind: Kind): number {
    return this.#ids[kind].size;
  }
  /** Its id in the archive; undefined for what isn't there. */
  find(kinds: Kind | readonly Kind[], id: string): string | undefined {
    for (const kind of [kinds].flat()) {
      const n = this.#ids[kind].get(id);
      if (n !== undefined) return `${PREFIX[kind]}${n}`;
    }
    return undefined;
  }
  /** Its id in the archive; null for none, and for what is gone. */
  its = (kinds: Kind | readonly Kind[], id: string | null | undefined): string | null => (id ? (this.find(kinds, id) ?? null) : null);
  /** Its id in the archive, or the one all that name what is gone share. */
  named = (kinds: Kind | readonly Kind[], id: string): string => {
    const found = this.find(kinds, id);
    if (found) return found;
    if (!this.#gone.has(id)) this.#gone.set(id, this.#gone.size + 1);
    return `x${this.#gone.get(id)!}`;
  };
  nameOrNull = (kinds: Kind | readonly Kind[], id: string | null | undefined): string | null => (id ? this.named(kinds, id) : null);
  /** Those of a list that are there. */
  those = (kind: Kind, ids: Iterable<string>): string[] => [...ids].flatMap((id) => this.find(kind, id) ?? []);
  /** The id no field has, for a field that is gone: the writer leaves it out. */
  field = (id: string): string => this.find("fields", id) ?? `f${this.count("fields") + 1}`;
  /** A text, or JSON as its text, with each id of what is there as its mark. */
  text = (value: string): string =>
    value.replaceAll(DATABASE_ID, (id, prefix: string) => {
      const found = this.find([...(this.#kinds.get(prefix) ?? [])], id);
      return found ? inCode(found) : id;
    });
}
