import { z } from "zod";
import {
  type Cell,
  CELL_LIMITS,
  cellSchema,
  Choices,
  FIELD_TYPES,
  type FieldType,
  IMAGE_TYPES,
  MAX_CHOICES,
  MAX_FIELDS,
  MAX_FILE_NAME,
  Name,
} from "../data/fields.ts";
import type { AccessKind } from "../db/schema.ts";
import { type MessageKey, type MessageValues, SayError } from "../messages/index.ts";
import { MAX_JSON_BYTES, MAX_RUNNER_BYTES } from "../plugins/fs.ts";
import { DisplayName, oneLine, StorableText } from "../text.ts";

// The workspace archive's layout, records and ceilings (`docs/architecture/workspace-archive.md`).
// Pure: the writer and the reader check every record with the same schemas, which take the limits
// of the procedures that make those things by hand.

/** The archive format's own version: up by one only when what a record means changes, with a step in `upgrades.ts`. */
export const FORMAT = 10;

const MIB = 1024 * 1024;

// The ceilings. Each bounds what is in memory at once, never how large a workspace may be: their sum is what the reader
// holds at most (`MOST_HELD`), and no entry, nor the archive, has a size of its own.

/** The largest file the product keeps: one of a plugin's native files, all of which may take this. An upload has 10 MiB. */
const MAX_FILE_BYTES = MAX_RUNNER_BYTES;
/** The largest cell, a long text of 100,000 characters each escaped in six bytes, is 600,002. A record past this is several lines. */
export const MAX_LINE_BYTES = MIB;
/** The lists and objects of one line at most: a row's own, its cells, and a list of files in each. A field has fewer, for its choices. */
export const MAX_LINE_LISTS = 2 + MAX_FIELDS;
/**
 * The characters of one record's texts, its parts together, each two bytes of memory at most; a text in pieces counts twice, as
 * it is there twice while they are joined. The largest is a change, whose cells before and after are twice `MAX_FIELDS` of the largest.
 */
export const MAX_RECORD_CHARACTERS = 2 * MAX_FIELDS * CELL_LIMITS["long-text"] + MIB;
/**
 * The values of one record, its parts together, counted as its lists, objects, commas and keys: a ceiling on text alone doesn't
 * bound what a record takes. JSON someone else defines is a text, and counts none. The product's largest is a table's
 * definition as an update keeps it, of twice `MAX_FIELDS` fields with 100 choices each: 204,000.
 */
export const MAX_RECORD_VALUES = 210_000;
/** What a value takes once parsed, at most: an object under a key of its own, two of them, takes 176 bytes. */
const VALUE_BYTES = 90;
/** A longer text of a place that takes one so (`LONG`) is an entry of its own, read a piece at a time and never held. */
export const MAX_INLINE = 1_000_000;
/** The manifest lists the entries of records alone, some hundred bytes each: a file's and a long text's are in their records. */
export const MAX_MANIFEST_BYTES = 64 * 1024;
/**
 * What the reader holds of all records together, in bytes: the only ceiling on how many there are, as it keeps each one's id,
 * and of some kinds what others are checked by (`heldBytes`). Some ten million, whichever kinds they are of.
 */
export const MAX_HELD_BYTES = 128 * MIB;
/** Of that, what an id takes, and what an entry of a file or a long text does besides: its number in the container's list and in the reader's, each an array that grows by half. */
export const ID_BYTES = 8;
export const ENTRY_BYTES = 2 * 2.5 * 8;
/** A line, read, decoded and parsed; a file's pieces; what a check makes and drops. */
const MAX_WORKING_BYTES = 16 * MIB;
/**
 * An address a plugin gives, of `MAX_JSON_BYTES` characters, once parsed: nine bytes for one that isn't ASCII, up to eighteen in
 * its template, and its parameters, one for every two at most. A template longer than that is never parsed, and what is
 * hashed of it has the room of its pieces, which its record no longer holds.
 */
const MAX_PARSED_BYTES = 32 * MAX_JSON_BYTES;
/** The most the reader holds: every record's part, the largest record as it was parsed, checked and given, and an address of it. */
export const MOST_HELD = MAX_HELD_BYTES + 2 * MAX_RECORD_CHARACTERS + 2 * VALUE_BYTES * MAX_RECORD_VALUES + MAX_PARSED_BYTES + MAX_WORKING_BYTES;

/** The workspace's data. `texts`: those too long for the record they are of. */
const DATA_KINDS = ["tables", "fields", "rows", "files", "texts"] as const;
/** The setup, each kind after those most of its records name. An archive may have none of them. */
export const SETUP_KINDS = [
  "people",
  "invitations",
  "teams",
  "runners",
  "harnesses",
  "marketplaces",
  "plugins",
  "pluginTables",
  "tools",
  "skills",
  "agents",
  "triggers",
  "items",
  "changes",
  "takes",
  "workflows",
  "pages",
  "grants",
  "memories",
  "settings",
  "budgets",
  "prices",
  "decisions",
  "secrets",
] as const;
/** What happened, and each person's own things: all streams, whose records name each other in any order. An archive may have none of them. */
export const HISTORY_KINDS = [
  "deletedWorkflows",
  "versions",
  "roots",
  "jobs",
  "cases",
  "steps",
  "messages",
  "artifacts",
  "reads",
  "limits",
  "queued",
  "sessions",
  "transcript",
  "spending",
  "calls",
  "toolEffects",
  "helpers",
  "endedBudgets",
  "questions",
  "proposals",
  "setupSteps",
  "conflicts",
  "releaseNotes",
  "fires",
  "events",
  "eventFires",
  "polls",
  "notes",
  "audit",
  "privateMemories",
  "revisions",
  "ownPages",
  "widgets",
  "pins",
] as const;
/** What an install ties to its people and its own address (`install.ts`): streams too, after the history, which names them. An archive may have none of them. */
export const INSTALL_KINDS = [
  "accounts",
  "organizations",
  "enrollments",
  "personalGrants",
  "planCaps",
  "clients",
  "resources",
  "clientResources",
  "connections",
  "refreshTokens",
  "accessTokens",
  "consents",
  "assertions",
  "pushKeys",
  "pushSubscriptions",
  "pushDeliveries",
  "notificationSettings",
  "summaries",
  "emailSends",
  "emailDeliveries",
] as const;
/** Every kind after the setup, all of them streams. */
export const LATER_KINDS = [...HISTORY_KINDS, ...INSTALL_KINDS] as const;
export const KINDS = [...DATA_KINDS, ...SETUP_KINDS, ...LATER_KINDS] as const;
export type Kind = (typeof KINDS)[number];
export type SetupKind = (typeof SETUP_KINDS)[number];
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type InstallKind = (typeof INSTALL_KINDS)[number];
export type LaterKind = HistoryKind | InstallKind;
const HISTORY = new Set<string>(HISTORY_KINDS);
export const isHistory = (kind: Kind): kind is HistoryKind => HISTORY.has(kind);

export const MANIFEST = "manifest.json";
export const README = "README.txt";
/** The kinds whose records hold a secret: no value of theirs is ever said, in a problem or a repair. */
const HOLDS_SECRETS = new Set<Kind>(["secrets", "accounts", "clients", "refreshTokens", "accessTokens", "pushKeys", "pushSubscriptions"]);
export const holdsSecrets = (kind: Kind) => HOLDS_SECRETS.has(kind);
/** The secrets are apart from the rest, so that whoever opens the archive sees where they are. */
export const recordsEntry = (kind: Kind) => `${holdsSecrets(kind) ? "secrets" : "workspace"}/${kind}.jsonl`;
export const fileEntry = (id: string) => `files/${id}`;
export const textEntry = (id: string) => `texts/${id}`;

/** What the ids of each kind start with. */
export const PREFIX = {
  tables: "t",
  fields: "f",
  rows: "r",
  files: "a",
  texts: "tx",
  people: "p",
  invitations: "in",
  teams: "tm",
  runners: "rn",
  harnesses: "h",
  marketplaces: "mk",
  plugins: "pl",
  pluginTables: "pt",
  tools: "tl",
  skills: "sk",
  agents: "ag",
  triggers: "tr",
  items: "it",
  changes: "ch",
  takes: "tk",
  workflows: "w",
  pages: "pg",
  grants: "gr",
  memories: "me",
  settings: "st",
  budgets: "b",
  prices: "pr",
  decisions: "d",
  secrets: "s",
  deletedWorkflows: "dw",
  versions: "v",
  roots: "ro",
  jobs: "j",
  cases: "sc",
  steps: "sr",
  messages: "m",
  artifacts: "ar",
  reads: "rd",
  limits: "lm",
  queued: "q",
  sessions: "cs",
  transcript: "ti",
  spending: "sp",
  calls: "ca",
  toolEffects: "te",
  helpers: "hl",
  endedBudgets: "eb",
  questions: "qu",
  proposals: "pp",
  setupSteps: "ss",
  conflicts: "cf",
  releaseNotes: "rl",
  fires: "fi",
  events: "ev",
  eventFires: "ef",
  polls: "po",
  notes: "no",
  audit: "au",
  privateMemories: "pm",
  revisions: "rv",
  ownPages: "op",
  widgets: "wi",
  pins: "pi",
  accounts: "ac",
  organizations: "or",
  enrollments: "en",
  personalGrants: "ps",
  planCaps: "pc",
  clients: "cl",
  resources: "rs",
  clientResources: "cr",
  connections: "cg",
  refreshTokens: "rt",
  accessTokens: "at",
  consents: "cn",
  assertions: "as",
  pushKeys: "pk",
  pushSubscriptions: "pb",
  pushDeliveries: "pd",
  notificationSettings: "ns",
  summaries: "ms",
  emailSends: "es",
  emailDeliveries: "ed",
} satisfies Record<Kind, string>;
/** What an id of each kind looks like: its prefix says which. */
// Built from the format's own constant prefixes, never from input.
// nosemgrep
export const ID = Object.fromEntries(Object.entries(PREFIX).map(([kind, prefix]) => [kind, new RegExp(`^${prefix}[1-9]\\d{0,11}$`)])) as Record<Kind, RegExp>;
const KIND_OF = new Map<string, Kind>(Object.entries(PREFIX).map(([kind, prefix]) => [prefix, kind as Kind]));
/** The kind an id is of, by its prefix; undefined for what isn't an id as the format writes it. */
export const kindOf = (id: unknown): Kind | undefined => (typeof id === "string" ? KIND_OF.get(/^([a-z]{1,2})[1-9]\d{0,11}$/.exec(id)?.[1] ?? "") : undefined);
/** An id of a record of `kind`. Each place that holds one is in `IDS` (`ids.ts`), which the reader checks. */
export const Id = (kind: Kind) => z.string().regex(ID[kind]);

/**
 * What names a thing the archive doesn't hold, where the product still names it: deleted since, or bound to the install.
 * It says only that two places name the same one, so what was spent under a deleted agent is still one agent's.
 */
export const GONE = /^x[1-9]\d{0,11}$/;
export const Gone = z.string().regex(GONE);
/** The id of a record of one of `kinds`, or of a thing that isn't in the archive. */
export const Named = (...kinds: Kind[]) => z.union([...kinds.map(Id), Gone]);

/** The kinds of record an item of each kind someone may be given access to is (`access_grants`, `run_limits`). */
export const ACCESS_ITEMS = {
  ...{ agent: ["agents"], trigger: ["triggers"], workflow: ["workflows", "deletedWorkflows"], table: ["tables"], page: ["pages", "ownPages"] },
  ...{ skill: ["skills"], account: ["tools"], runner: ["runners"], harness: ["harnesses"], conversation: ["jobs"] },
} as const satisfies Record<AccessKind, readonly Kind[]>;

/** The entries that hold no records, by their folder: what each says is in a record of its kind. */
const FOLDERS = { files: "files/", texts: "texts/" } as const;
/** The file or the long text an entry's name is of; undefined for any other entry. */
export function idOfEntry(name: string): { kind: "files" | "texts"; id: string } | undefined {
  for (const kind of ["files", "texts"] as const) {
    const id = name.startsWith(FOLDERS[kind]) ? name.slice(FOLDERS[kind].length) : "";
    if (ID[kind].test(id)) return { kind, id };
  }
  return undefined;
}
/** Whether the format writes an entry of this name: a name is matched whole, and never used as a path. */
export const isEntryName = (name: string) => name === README || KINDS.some((kind) => name === recordsEntry(kind)) || idOfEntry(name) !== undefined;

/** The most bytes an entry of this name may have; undefined for one that is read a piece at a time, whatever its size. */
export const maxBytes = (name: string): number | undefined => (name === MANIFEST ? MAX_MANIFEST_BYTES : name.startsWith("files/") ? MAX_FILE_BYTES : undefined);

/** Whether the kind is of the workspace's data, not of its setup. */
export const isData = (kind: Kind): kind is (typeof DATA_KINDS)[number] => (DATA_KINDS as readonly string[]).includes(kind);
/** Refuses more records of a kind than a workspace has. */
export function checkCount(kind: Kind, count: number): void {
  if (["settings", "organizations", "pushKeys"].includes(kind) && count > 1) refuse("archive.tooManyRecords", { max: 1, entry: recordsEntry(kind) });
}

/**
 * The lists and objects JSON opens, its commas and its colons, those in its strings not counted, and the characters of its
 * strings, keys included. Asked before each parse: an empty list or object takes two or three bytes of text and up to sixty of
 * memory, and one under a key of its own 176, so a ceiling of bytes alone doesn't bound what a parse takes. Every value but
 * the first of its list or object follows a comma, and every key has a colon.
 */
export function marksOf(bytes: Uint8Array): { lists: number; commas: number; colons: number; characters: number } {
  let lists = 0;
  let commas = 0;
  let colons = 0;
  let characters = 0;
  let inString = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === 0x22) inString = !inString;
    else if (inString) {
      // The first byte of a character, two of them past U+FFFF. The one after a backslash never ends the string, and `u` has four more.
      if (byte < 0x80 || byte >= 0xc0) characters += byte >= 0xf0 ? 2 : 1;
      if (byte === 0x5c) i += bytes[i + 1] === 0x75 ? 5 : 1;
    } else if (byte === 0x5b || byte === 0x7b) lists++;
    else if (byte === 0x2c) commas++;
    else if (byte === 0x3a) colons++;
  }
  return { lists, commas, colons, characters };
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The form of a discriminated union that `value` says it has. */
const formOf = (union: z.core.$ZodDiscriminatedUnion, value: Record<string, unknown>) => {
  const { options, discriminator } = union._zod.def;
  return options.find((option) => option._zod.propValues?.[discriminator]?.has(value[discriminator] as string));
};

/** The keys `value` may have under `schema`; undefined when it is of no form there, which the schema says itself. */
function shapeOf(schema: z.core.$ZodType | undefined, value: Record<string, unknown>): z.core.$ZodShape | undefined {
  if (schema instanceof z.core.$ZodDiscriminatedUnion) return shapeOf(formOf(schema, value), value);
  return schema instanceof z.core.$ZodObject ? schema._zod.def.shape : undefined;
}

/** `schema`, its value refused at its first key the schema doesn't have: Zod lists them all, however many, and drops a `__proto__` without a word. */
const known = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value, ctx) => {
    if (!isObject(value)) return value;
    const shape = shapeOf(schema, value);
    for (const key in value) {
      if (!shape || Object.hasOwn(shape, key)) continue;
      ctx.addIssue({ code: "unrecognized_keys", keys: [key], input: value });
      // Zod goes on to the schema below after this issue: with nothing to read, it lists no key.
      return undefined;
    }
    return value;
  }, schema);
/** An object with these keys only. */
export const only = <S extends z.ZodRawShape>(shape: S) => known(z.strictObject(shape));
/** An object of one of these forms, told apart by `key`, with that form's keys only. */
export const oneOf = <const O extends readonly [z.core.$ZodTypeDiscriminable, ...z.core.$ZodTypeDiscriminable[]]>(key: string, forms: O) =>
  known(z.discriminatedUnion(key, forms));
/** An item of `ACCESS_ITEMS` by its kind, and its id: one that isn't in the archive is gone, and still names what it did. */
const accessItem = <K extends AccessKind>(kind: K) => z.strictObject({ kind: z.literal(kind), id: Named(...ACCESS_ITEMS[kind]) });
export const AccessItem = oneOf("kind", [
  accessItem("agent"),
  accessItem("trigger"),
  accessItem("workflow"),
  accessItem("table"),
  accessItem("page"),
  accessItem("skill"),
  accessItem("account"),
  accessItem("runner"),
  accessItem("harness"),
  accessItem("conversation"),
]);

/** Every key a record of `schema` may have at its top, of any of its forms: which form it is may be said in a later part. */
export function topKeys(schema: z.core.$ZodType): string[] {
  if (schema instanceof z.core.$ZodPipe) return topKeys(schema._zod.def.out);
  if (schema instanceof z.core.$ZodUnion) return schema._zod.def.options.flatMap(topKeys);
  return schema instanceof z.core.$ZodObject ? Object.keys(schema._zod.def.shape) : [];
}

/** `value` made of the keys `schema` has, at every depth, so nothing else an object carries is written. Not checked. */
export function pick(schema: z.core.$ZodType, value: unknown): unknown {
  if (schema instanceof z.core.$ZodPipe) return pick(schema._zod.def.in instanceof z.core.$ZodTransform ? schema._zod.def.out : schema._zod.def.in, value);
  if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodNullable || schema instanceof z.core.$ZodDefault)
    return pick(schema._zod.def.innerType, value);
  if (schema instanceof z.core.$ZodArray) return Array.isArray(value) ? value.map((item) => pick(schema._zod.def.element, item)) : value;
  if (schema instanceof z.core.$ZodDiscriminatedUnion) {
    const form = isObject(value) ? formOf(schema, value) : undefined;
    return form ? pick(form, value) : value;
  }
  // The first form that takes it.
  if (schema instanceof z.core.$ZodUnion) {
    const picked = schema._zod.def.options.map((option) => [option, pick(option, value)] as const);
    return picked.find(([option, made]) => z.core.safeParse(option, made).success)?.[1] ?? value;
  }
  if (!(schema instanceof z.core.$ZodObject) || !isObject(value)) return value;
  const { shape } = schema._zod.def;
  return Object.fromEntries(
    Object.keys(shape)
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, pick(shape[key]!, value[key])]),
  );
}

/** Whose it is, by the id of their record; null once they are gone. */
export const Person = Id("people").nullable();

export const TableRecord = only({
  id: Id("tables"),
  ownerId: Person,
  name: Name,
  /** Each write of its rows is recorded as an event; only such a table is nested. */
  primitive: z.boolean(),
  /** For a nested table, its reference field that names the parent table's rows, and whether every row must name one. */
  parentFieldId: Id("fields").nullable(),
  parentRequired: z.boolean(),
  /** Only those who manage the workspace open it, where it goes as where it was. */
  managersOnly: z.boolean(),
});
export const FieldRecord = only({
  id: Id("fields"),
  ownerId: Person,
  tableId: Id("tables"),
  name: Name,
  type: z.enum(FIELD_TYPES),
  choices: z
    .array(only({ id: z.string(), label: z.string() }))
    .max(MAX_CHOICES)
    .pipe(Choices),
  // As the database stores it, a 32-bit integer.
  position: z.int32().min(0),
  referencesTableId: Id("tables").nullable(),
})
  .refine((f) => f.type === "single-select" || f.choices.length === 0, { path: ["choices"] })
  .refine((f) => (f.type === "reference") === (f.referencesTableId !== null), { path: ["referencesTableId"] });
/** A time as the database stores it, to the microsecond, from year 1000 on: the product shows no earlier year right. */
export const Time = z.iso.datetime().regex(/^(?!0).{19}(\.\d{1,6})?Z$/);
/** By field id. Checked by `checkCells`, against its table's fields. */
export const Cells = z.custom<Record<string, Cell>>(isObject);
export const RowRecord = only({
  id: Id("rows"),
  tableId: Id("tables"),
  /** Whose the row is, when it was made and last changed, and its version as stored, in its first part only: `checkFirst`. */
  ownerId: Person,
  createdAt: Time,
  updatedAt: Time,
  version: z.int().min(1),
  cells: Cells,
});
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const FileRecord = only({
  id: Id("files"),
  /** Who uploaded it; null too for a skill's or a plugin's, which nobody did. */
  ownerId: Person,
  /** The Job a chat's message or a tool brought it to: until a table's cells name it, only who may read that Job may read it. */
  jobId: Id("jobs").nullable(),
  name: StorableText(MAX_FILE_NAME).min(1),
  mediaType: z.enum([...IMAGE_TYPES, "application/octet-stream"]),
  size: z.int().min(0).max(MAX_FILE_BYTES),
  sha256: Sha256,
  entry: z.string(),
}).refine((f) => f.entry === fileEntry(f.id), { path: ["entry"] });
/** A text too long for the record it is of, which names it in its place (`LONG`): its bytes, in UTF-8, are the entry `texts/<id>`. */
export const TextRecord = only({ id: Id("texts"), size: z.int().min(0), sha256: Sha256 });

const Count = z.int().min(0);
/** The install's public address, as it is set there (`BETTER_AUTH_URL`): that of its `/mcp`, which connected apps' tokens name, and of its sign-in. */
export const Address = z.url({ protocol: /^https?$/ }).max(2000);
/** What an export was made for: to move the workspace, held from then on where it was, or as a copy of one that kept working. */
export const PURPOSES = ["move", "backup"] as const;
export const Manifest = only({
  format: z.literal(FORMAT),
  writtenBy: StorableText(200).min(1),
  createdAt: z.iso.datetime(),
  workspace: DisplayName,
  address: Address,
  purpose: z.enum(PURPOSES),
  counts: only({
    ...(Object.fromEntries(DATA_KINDS.map((kind) => [kind, Count])) as Record<(typeof DATA_KINDS)[number], typeof Count>),
    // Absent with its entry.
    ...(Object.fromEntries([...SETUP_KINDS, ...LATER_KINDS].map((kind) => [kind, Count.optional()])) as Record<
      SetupKind | LaterKind,
      z.ZodOptional<typeof Count>
    >),
  }),
  /** The choices of all fields together, which the reader keeps too. */
  choices: Count,
  /** How many open page requests stay on the install it was read from (their pages ask again): a count, never what they are. */
  pageRequestsLeft: Count.min(1).optional(),
  /** The entries of records, and the README. A file's and a long text's are in their records. */
  entries: z.array(only({ name: z.string(), size: Count, sha256: Sha256 })).max(2 * KINDS.length),
});
export type Manifest = z.infer<typeof Manifest>;

export type ArchiveTable = z.infer<typeof TableRecord>;
export type ArchiveField = z.infer<typeof FieldRecord>;
export type ArchiveRow = z.infer<typeof RowRecord>;
/** What a row's checks read of it, or of a change of one. */
export type RowCells = Pick<ArchiveRow, "id" | "tableId" | "cells">;
export type ArchiveFile = Omit<z.infer<typeof FileRecord>, "entry" | "sha256"> & { bytes: AsyncIterable<Uint8Array> };
/** The data the writer takes; the setup is `SetupModel` (`setup.ts`), the history `HistoryModel` (`history.ts`), what is bound to the install `InstallModel` (`install.ts`). `address`: the install's own. Rows, files and their bytes are streams, so a large workspace is never held whole. */
export type ArchiveModel = {
  workspace: string;
  address: string;
  /** A backup's where none is given. */
  purpose?: (typeof PURPOSES)[number];
  /** Open page requests left out, said by their number alone. */
  pageRequestsLeft?: number;
  tables: ArchiveTable[];
  fields: ArchiveField[];
  rows: AsyncIterable<ArchiveRow>;
  files: Iterable<ArchiveFile> | AsyncIterable<ArchiveFile>;
};

/** Stops on a problem. A name or key an archive gives goes through `oneLine` first, so it stays short. */
export function refuse(key: MessageKey, values?: MessageValues): never {
  throw new SayError(key, values);
}

/** The record as its schema reads it; `record` names it in the problem. */
export function parseRecord<T>(schema: z.ZodType<T>, raw: unknown, record: string): T {
  let parsed;
  try {
    parsed = schema.safeParse(raw);
  } catch (err) {
    // JSON nested too deep to be measured.
    if (err instanceof RangeError) return refuse("archive.notJson", { record });
    throw err;
  }
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const at = oneLine(issue.path.join("."));
  if (issue.code === "unrecognized_keys") return refuse("archive.unknownKey", { record, key: oneLine(issue.keys[0]!) });
  if (at === "") return refuse("archive.notJson", { record });
  if (issue.code === "too_big") return refuse("archive.limit", { record, at, max: Number(issue.maximum) });
  return refuse("archive.record", { record, at });
}

/**
 * What a cell of each type holds in an archive: ids of the archive where the product has its own, any other value as the
 * product stores it. One schema per type, not per field: an archive may have as many as it likes.
 */
const CELLS = {
  ...(Object.fromEntries(FIELD_TYPES.map((type) => [type, cellSchema({ id: "", name: "", type, choices: [] })])) as Record<FieldType, z.ZodType<Cell>>),
  // Which choices it has is the field's own: `checkCells` looks among them.
  "single-select": z.string().nullable(),
  reference: Id("rows").nullable(),
  attachment: z.array(Id("files")).max(CELL_LIMITS.attachments).nullable(),
} satisfies Record<FieldType, z.ZodType<Cell>>;

/** How many of a file's first bytes tell its image type (`detectImage`). */
const HEAD_BYTES = 12;

/** The bytes as they come, and once read, their first ones, which tell an image. */
export function withHead(bytes: AsyncIterable<Uint8Array>): [AsyncGenerator<Uint8Array>, { head: Uint8Array }] {
  const tap = { head: new Uint8Array() };
  async function* read() {
    for await (const chunk of bytes) {
      if (tap.head.length < HEAD_BYTES) tap.head = Buffer.concat([tap.head, chunk.subarray(0, HEAD_BYTES - tap.head.length)]);
      yield chunk;
    }
  }
  return [read(), tap];
}

/** Checks that a file given as an image is the one its first bytes gave (`detectImage`): only a sniffed image is ever shown inline. */
export function checkImage(entry: string, mediaType: string, detected: string | null | undefined): void {
  if (mediaType !== "application/octet-stream" && detected !== mediaType) refuse("archive.notImage", { entry });
}

/** What a row's first part gives, and no other. */
export const FIRST = ["ownerId", "createdAt", "updatedAt", "version"] as const;
/** Checks that the first part of a row in several gives whose it is and both its times, and that a later one gives none. */
export function checkFirst(part: Record<string, unknown>, record: string, first: boolean): void {
  for (const at of FIRST) if ((part[at] !== undefined) !== first) refuse("archive.record", { record, at });
}

/** What a cell's checks read of its field. `name`: what a problem calls it. */
export type CellField = { tableId: string; type: FieldType; name: string; referencesTableId: string | null; hasChoice(id: string): boolean };
/** What a row's checks read of the tables and fields, which the writer has whole, and the reader's own holds in typed arrays. */
export type Schema = {
  field(id: string): CellField | undefined;
  /** The reference field whose cell every row of the table must fill, if any. */
  requiredParent(tableId: string): string | undefined;
};
/** The table whose rows name a file, by its id. */
export type TableOfFile = { get(id: string): string | undefined; set(id: string, table: string): unknown };
/** The table of a row, by its id, alike. */
export type TableOfRow = { get(id: string): string | undefined };
/** Which ids of one kind are there: a `Map`, or the reader's own. */
export type Held = { has(id: string): boolean };

/** What is wrong with a cell for its field: over a limit, or of another form; undefined when the field takes it. */
export function cellIssue(field: CellField, value: unknown): { max?: number } | undefined {
  const issue = CELLS[field.type].safeParse(value).error?.issues[0];
  if (issue?.code === "too_big") return { max: Number(issue.maximum) };
  const chosen = field.type !== "single-select" || value === null || (typeof value === "string" && field.hasChoice(value));
  return issue || !chosen ? {} : undefined;
}

/** Checks that each cell is of a field of the row's table, and holds a value that field takes. */
export function checkCells(row: RowCells, schema: Schema): void {
  // Key by key, never a list of them all: the first that is no field ends it.
  for (const id in row.cells) {
    const field = schema.field(id);
    if (field?.tableId !== row.tableId) return refuse("archive.noField", { record: row.id, id: oneLine(id) });
    const issue = cellIssue(field, row.cells[id]);
    if (issue?.max !== undefined) refuse("archive.limit", { record: row.id, at: field.name, max: issue.max });
    if (issue) refuse("archive.cell", { record: row.id, field: field.name });
  }
}

/**
 * Checks that each file the cells name is there, and in the rows of one table only. `tableOfFile` keeps the table whose
 * rows first named each. The cells are checked.
 */
export function checkFiles(row: RowCells, schema: Schema, files: Held, tableOfFile: TableOfFile): void {
  for (const [id, cell] of Object.entries(row.cells)) {
    if (!Array.isArray(cell)) continue;
    const { name: field, tableId } = schema.field(id)!;
    for (const file of cell) {
      if (!files.has(file)) refuse("archive.noFile", { record: row.id, field, id: file });
      if ((tableOfFile.get(file) ?? tableId) !== tableId) refuse("archive.fileOfOther", { record: row.id, field, id: file });
      tableOfFile.set(file, tableId);
    }
  }
}

/** Checks that a whole row names its parent, where its table asks for one. */
export function checkParent(row: RowCells, schema: Schema): void {
  const parent = schema.requiredParent(row.tableId);
  if (parent !== undefined && (row.cells[parent] ?? null) === null)
    refuse("archive.parentRequired", { record: row.id, field: schema.field(parent)?.name ?? parent });
}

/** Runs one check, and says what to do with its problem: stop there, or keep it and go on. */
export type Attempt = (check: () => void) => void;
