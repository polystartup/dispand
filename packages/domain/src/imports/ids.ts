import { createHash, randomBytes } from "node:crypto";
import { FIELD_TYPES } from "../data/fields.ts";
import { type ArchiveField, GONE, isHistory, isObject, type Kind, kindOf } from "../archive/format.ts";
import type { RecordOf } from "../archive/history.ts";
import { IDS, IN_CODE, SIGNED } from "../archive/ids.ts";
import { numberOf, Numbers } from "../archive/numbers.ts";
import type { LaterKind, SetupKind } from "../archive/format.ts";
import { newId } from "../ids.ts";

// What each id of an archive becomes in this install (`docs/architecture/workspace-archive.md`). An archive may have ten million:
// each is a number in a typed array, outside the heap, with its place in the file, and its new id is made from that place.

/** What the new ids of each kind start with, as the product's own do; null for one whose rows have no id: another's columns, or a key of what they name. */
export const NEW_IDS: Record<Kind, string | null> = {
  ...{ tables: "tbl", fields: "fld", rows: "row", files: "att", texts: null },
  ...{ people: "user", invitations: "inv", teams: "team", runners: "runner", harnesses: "harness", marketplaces: "mkt", plugins: "plugin", pluginTables: null },
  ...{ tools: "tool", skills: "skillpkg", agents: "agent", triggers: "trigger", items: "item", changes: "evt", takes: "take", workflows: "wf", pages: "page" },
  ...{ grants: "grant", memories: "mem", settings: null, budgets: "limit", prices: null, decisions: null, secrets: null },
  ...{
    deletedWorkflows: "wf",
    versions: null,
    roots: "root",
    jobs: "run",
    cases: "case",
    steps: "step",
    messages: "msg",
    artifacts: "art",
    reads: null,
    limits: null,
    queued: "msg",
  },
  ...{
    sessions: "ses",
    transcript: null,
    spending: "spend",
    calls: "call",
    toolEffects: "eff",
    endedBudgets: "limit",
    questions: "q",
    proposals: "prop",
    setupSteps: "sts",
  },
  ...{ conflicts: "conflict", releaseNotes: "read", fires: "fire", events: "evt", eventFires: "fire", polls: "poll", notes: "note", audit: "aud" },
  ...{ privateMemories: "mem", revisions: "memrev", ownPages: "page", widgets: "widget", pins: null },
  // An organization is never made: it is the one that receives (`IdMap.of`).
  ...{ accounts: "acct", organizations: null, enrollments: "enr", personalGrants: "grant", planCaps: null, clients: "client", resources: "resource" },
  ...{ clientResources: "clientresource", connections: "cg", refreshTokens: "refresh", accessTokens: "access", consents: "consent" },
  // An assertion's is its digest, and the key pair's the install's own.
  ...{
    assertions: null,
    pushKeys: null,
    pushSubscriptions: "push",
    pushDeliveries: null,
    notificationSettings: null,
    summaries: null,
    emailSends: null,
    emailDeliveries: null,
  },
};

/** Places that name only what is gone, whatever its kind: `IDS` has those that name a kind. */
export const GONE_ONLY: Partial<Record<Kind, string[]>> = {
  endedBudgets: ["triggerId"],
  audit: ["details.workspaceId", "details.waitId", "details.replaces", "details.helperId", "details.stagedPushId", "details.replacedPushId"],
};

/** Where an archive is loaded, all of it from the session that asks and never from the file. */
export type Into = { organizationId: string; workspaceId: string; ownerId: string };

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The characters of a new id that say its place: 2^25 of them, twice what `Numbers` keeps. */
const PLACE = 5;
const placed = (place: number) => Array.from({ length: PLACE }, (_, i) => DIGITS[(place >>> (5 * (PLACE - 1 - i))) & 31]).join("");

/** Each place of a record that holds an id, by its steps. */
const PATHS = Object.fromEntries(
  Object.entries(IDS).map(([kind, places]) => [kind, [...Object.keys(places), ...(GONE_ONLY[kind as Kind] ?? [])].map((at) => at.split("."))]),
) as Record<Kind, string[][]>;

/** Changes each text `value` holds at a place. */
function change(value: unknown, [step, ...rest]: string[], to: (id: string) => string): void {
  if (!isObject(value) || step === undefined) return;
  const list = step.endsWith("[]");
  const key = list ? step.slice(0, -2) : step;
  const held = value[key];
  if (list && Array.isArray(held)) {
    if (rest.length > 0) for (const item of held) change(item, rest, to);
    else value[key] = held.map((item: unknown) => (typeof item === "string" ? to(item) : item));
  } else if (!list && rest.length > 0) change(held, rest, to);
  else if (!list && typeof held === "string") value[key] = to(held);
}

/**
 * The new id of every id of one archive. Every record is added first (`add`), in the file's order, as they name each other in any:
 * the new ids of a kind go up in that order, so rows made in the same microsecond stay in theirs.
 */
export class IdMap {
  /** Of each kind, the numbers of its ids, each with its place. */
  readonly #ids = new Map<Kind, Numbers>();
  /** What the new ids of each kind have before their place: made here, so no archive chooses one. */
  readonly #starts = new Map<Kind, string>();
  /** Each field's type, among `FIELD_TYPES`: only it says whether a cell names something. */
  readonly #types: Numbers;
  readonly #secret = randomBytes(32);
  readonly #counts: Partial<Record<Kind, number>>;
  readonly #into: Into;
  #owner: string | undefined;
  /** The people who have an account here already, by their ids in the archive. */
  readonly #here = new Map<string, string>();

  /** `counts`: how many records of each kind there are at most, so that no array is copied as it grows. */
  constructor(into: Into, counts: Partial<Record<Kind, number>> = {}) {
    this.#into = into;
    this.#counts = counts;
    this.#types = new Numbers(counts.fields);
  }

  add(kind: Kind, record: { id: string }): void {
    if (kind === "people" && (record as RecordOf<"people">).organizationRole === "owner") this.#owner = record.id;
    if (kind === "fields") this.#types.add(numberOf(record.id), FIELD_TYPES.indexOf((record as ArchiveField).type));
    const prefix = NEW_IDS[kind];
    if (prefix === null) return;
    let ids = this.#ids.get(kind);
    if (!ids) {
      ids = new Numbers(this.#counts[kind]);
      this.#ids.set(kind, ids);
      this.#starts.set(kind, newId(prefix).slice(0, -PLACE));
    }
    ids.add(numberOf(record.id), ids.size);
  }

  /** One of the archive's people is this account of the install's. Its owner stays whoever loads it. */
  is(id: string, userId: string): void {
    this.#here.set(id, userId);
  }

  /** A record's place among those of its kind, from 0, once all of them are added; undefined for none. */
  place(id: string): number | undefined {
    const kind = kindOf(id);
    return kind && this.#ids.get(kind)?.get(numberOf(id));
  }

  /** The new id of the record of a kind at a place. */
  at(kind: Kind, place: number): string {
    return this.#starts.get(kind)! + placed(place);
  }

  /** The files that cells of the archive name. */
  *filesIn(cells: Record<string, unknown>): Generator<string> {
    for (const [id, cell] of Object.entries(cells))
      if (Array.isArray(cell) && FIELD_TYPES[this.#types.get(numberOf(id))!] === "attachment") yield* cell as string[];
  }

  /** The new id of one of the archive's. Its owner is whoever loads it, and its organization the one it is loaded into. */
  of(id: string): string {
    const kind = kindOf(id);
    if (kind === "organizations") return this.#into.organizationId;
    if (id === this.#owner) return this.#into.ownerId;
    const here = this.#here.get(id);
    if (here) return here;
    const place = this.place(id);
    // The reader refuses an archive that names what it doesn't have.
    if (place === undefined) throw new Error(`An archive's id has no new one: ${id}`);
    return this.at(kind!, place);
  }

  /** The id all that name one thing that is gone share. None is kept: it is a digest under a key of this map alone. */
  #gone(id: string): string {
    const digest = createHash("sha256").update(this.#secret).update(id).digest();
    return `gone_0${Array.from({ length: 25 }, (_, i) => DIGITS[digest[i]! & 31]).join("")}`;
  }

  /** What a place that may hold an id has: its new one, or what is there where it is a word of the format's (`"all"`), or a long text's own. */
  named = (value: string): string => {
    if (GONE.test(value)) return this.#gone(value);
    const kind = kindOf(value);
    return kind === undefined || kind === "texts" ? value : this.of(value);
  };

  /** A text of the history, a page's code, or a whole piece of either, with the new id in the place of each mark. */
  text(value: string): string {
    return value.replaceAll(IN_CODE, (_, id: string) => this.of(id));
  }
  #texts(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.#texts(item));
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === SIGNED ? item : this.#texts(item)]));
  }

  /** Cells by their fields' new ids. A text that looks like an id is a person's, and stays: only a reference and an attachment name anything. */
  #cells(cells: Record<string, unknown>): Record<string, unknown> {
    const named = (id: unknown) => (typeof id === "string" ? this.of(id) : id);
    return Object.fromEntries(
      Object.entries(cells).map(([id, cell]) => {
        const type = FIELD_TYPES[this.#types.get(numberOf(id))!];
        return [this.of(id), type === "reference" ? named(cell) : type === "attachment" && Array.isArray(cell) ? cell.map(named) : cell];
      }),
    );
  }

  /**
   * A parsed record with this install's ids in every place that holds one of the archive's. A record whose rows have no id keeps
   * the archive's as its own `id`, which nothing stores. `record` is changed.
   */
  record<K extends SetupKind | LaterKind | "tables" | "fields" | "rows" | "files">(kind: K, record: { id: string }): Record<string, unknown> {
    let made = record as Record<string, unknown>;
    // The marks first: what is put in their place is never read again.
    if (isHistory(kind)) made = this.#texts(made) as Record<string, unknown>;
    if (kind === "pages") for (const approval of made.approvals as { code: string }[]) approval.code = this.text(approval.code);
    for (const steps of PATHS[kind]) change(made, steps, this.named);
    for (const at of kind === "rows" ? ["cells"] : kind === "changes" ? ["before", "after"] : []) made[at] = this.#cells(made[at] as Record<string, unknown>);
    if (NEW_IDS[kind] !== null || kind === "organizations") made.id = this.of(record.id);
    return made;
  }
}
