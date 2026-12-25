import { type SQL, sql } from "drizzle-orm";
import { type Kind, KINDS, PREFIX } from "../archive/format.ts";
import { inCode } from "../archive/ids.ts";
import type { Tx } from "../db/client.ts";

// An export's own ids: each thing of the workspace is a number of its kind, and what names one it doesn't hold any more says
// only that two places name the same (`archive/format.ts`). A workspace may have millions: their numbers are in a temporary
// table of the export's transaction, which goes with it, and are read for the records being made. The few kinds
// an export holds whole have theirs in memory too.

const DATABASE_ID = /\b([a-z]+)_[0-9A-Z]{26}\b/g;

const PLACE = new Map(KINDS.map((kind, i) => [kind, i]));

/** Each thing's number, by its id: `kind` is its place among `KINDS`, or one of the two below. */
export const NUMBERS = sql.identifier("export_numbers");
/** What is gone, and is still named. */
const GONE = -1;
/** Not a number: a conversation's answer to one question, kept for the next pass (`noted`): 1 for yes. */
const NOTED = -2;

export class Names {
  readonly #held = new Map<Kind, Map<string, number>>();
  readonly #counts = new Map<Kind, number>();
  #gone = 0;
  /** What the table has of the ids looked for in the records being made, and those not read yet. */
  readonly #read = new Map<string, Map<number, number>>();
  readonly #unread = new Set<string>();
  /** Ids that are gone, and have no number yet. */
  readonly #unnamed = new Set<string>();
  #making = false;

  private constructor(readonly tx: Tx) {}
  /** Makes the table, in a transaction that may still write: a read-only one makes none, but writes to it. */
  static async in(tx: Tx): Promise<Names> {
    await tx.execute(
      sql`create temporary table ${NUMBERS} (id text not null, kind smallint not null, n integer not null, primary key (id, kind)) on commit drop`,
    );
    return new Names(tx);
  }

  /** Numbers a thing of a kind held whole: the next of its kind. */
  add(kind: Kind, id: string): void {
    const ids = this.#held.get(kind) ?? new Map<string, number>();
    this.#held.set(kind, ids.set(id, ids.size + 1));
    this.#counts.set(kind, ids.size);
  }
  /** Numbers every thing `query` gives the `id` and the place (`n`, from 1) of. */
  async number(kind: Kind, query: SQL): Promise<void> {
    await this.tx.execute(sql`insert into ${NUMBERS} (id, kind, n) select id, ${PLACE.get(kind)}::smallint, n from (${query}) as given`);
    const { rows } = (await this.tx.execute(sql`select count(*)::int as n from ${NUMBERS} where kind = ${PLACE.get(kind)}::smallint`)) as unknown as {
      rows: { n: number }[];
    };
    this.#counts.set(kind, rows[0]!.n);
  }
  /** Numbers more things of a kind that another connection read. */
  async put(kind: Kind, ids: string[]): Promise<void> {
    const before = this.count(kind);
    await this.#insert(
      PLACE.get(kind)!,
      ids.map((id, i) => [id, before + i + 1]),
    );
    this.#counts.set(kind, before + ids.length);
  }
  async #insert(kind: number, numbers: [id: string, n: number][]): Promise<void> {
    if (numbers.length === 0) return;
    const given = JSON.stringify(numbers);
    await this.tx.execute(
      sql`insert into ${NUMBERS} (id, kind, n) select v ->> 0, ${kind}::smallint, (v ->> 1)::int from jsonb_array_elements(${given}::jsonb) as v`,
    );
  }
  async #load(ids: Iterable<string>): Promise<void> {
    const wanted = [...ids];
    for (const id of wanted) this.#read.set(id, new Map());
    const { rows } = (await this.tx.execute(
      // An array, so that the index finds them: joined with the list, the whole table was read for each page.
      sql`select id, kind, n from ${NUMBERS} where id = any(array(select jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb)))`,
    )) as unknown as { rows: { id: string; kind: number; n: number }[] };
    for (const { id, kind, n } of rows) this.#read.get(id)!.set(kind, n);
  }

  /**
   * What `make` makes with these names, run again once the numbers it looked for are read: it changes nothing outside. All a page's
   * records are made in one, for one reading. The numbers read are let go of at the next.
   */
  async resolved<T>(make: () => T): Promise<T> {
    if (this.#making) throw new Error("An export makes one page of records at a time");
    this.#making = true;
    this.#read.clear();
    try {
      for (;;) {
        this.#unread.clear();
        this.#unnamed.clear();
        const made = make();
        if (this.#unread.size > 0) await this.#load(this.#unread);
        else if (this.#unnamed.size > 0) {
          const numbers = [...this.#unnamed].map((id): [string, number] => [id, ++this.#gone]);
          await this.#insert(GONE, numbers);
          for (const [id, n] of numbers) this.#read.get(id)!.set(GONE, n);
        } else return made;
      }
    } finally {
      this.#making = false;
    }
  }
  /** What `ask` says of each thing, asked once however often the export goes through them. */
  async noted(ids: string[], ask: (id: string) => Promise<boolean>): Promise<Map<string, boolean>> {
    this.#read.clear();
    await this.#load(ids);
    const said = new Map<string, boolean>();
    const fresh: [string, number][] = [];
    for (const id of ids) {
      const known = this.#read.get(id)!.get(NOTED);
      said.set(id, known === undefined ? await ask(id) : known === 1);
      if (known === undefined) fresh.push([id, said.get(id) ? 1 : 0]);
    }
    await this.#insert(NOTED, fresh);
    return said;
  }

  #stored(id: string): Map<number, number> | undefined {
    if (!this.#making) throw new Error("A thing of an export is named where its number can't be read");
    const found = this.#read.get(id);
    if (!found) this.#unread.add(id);
    return found;
  }
  has(kind: Kind, id: string): boolean {
    return this.find(kind, id) !== undefined;
  }
  count(kind: Kind): number {
    return this.#counts.get(kind) ?? 0;
  }
  /** Its id in the archive; undefined for what isn't there. */
  find(kinds: Kind | readonly Kind[], id: string): string | undefined {
    for (const kind of [kinds].flat()) {
      const held = this.#held.get(kind);
      const n = held || !this.#counts.has(kind) ? held?.get(id) : this.#stored(id)?.get(PLACE.get(kind)!);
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
    const n = this.#stored(id)?.get(GONE);
    if (n === undefined) this.#unnamed.add(id);
    return `x${n ?? 0}`;
  };
  nameOrNull = (kinds: Kind | readonly Kind[], id: string | null | undefined): string | null => (id ? this.named(kinds, id) : null);
  /** Those of a list that are there. */
  those = (kind: Kind, ids: Iterable<string>): string[] => [...ids].flatMap((id) => this.find(kind, id) ?? []);
  /** The id no field has, for a field that is gone: the writer leaves it out. */
  field = (id: string): string => this.find("fields", id) ?? `f${this.count("fields") + 1}`;
  /** A text, or JSON as its text, with each id of what is there as its mark. */
  text = (value: string): string =>
    value.replaceAll(DATABASE_ID, (id) => {
      for (const [kind, ids] of this.#held) if (ids.has(id)) return inCode(`${PREFIX[kind]}${ids.get(id)!}`);
      const [[kind, n] = []] = [...(this.#stored(id) ?? [])].filter(([kind]) => kind >= 0).sort(([a], [b]) => a - b);
      return kind === undefined ? id : inCode(`${PREFIX[KINDS[kind]!]}${n!}`);
    });
}
