import { createHash } from "node:crypto";
import { storable } from "@dispand/runner-protocol";
import type { z } from "zod";
import type { EntryWriter } from "./entries.ts";
import {
  type ArchiveField,
  type ArchiveModel,
  type ArchiveRow,
  type ArchiveTable,
  checkCells,
  checkCount,
  checkFiles,
  checkImage,
  checkParent,
  FieldRecord,
  fileEntry,
  FileRecord,
  FORMAT,
  ID,
  type Kind,
  KINDS,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_HELD_VALUES,
  MAX_RECORD_CHARACTERS,
  MAX_RECORD_VALUES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  pick,
  README,
  recordsEntry,
  refuse,
  RowRecord,
  SETUP_KINDS,
  type SetupKind,
  TableRecord,
  withHead,
} from "./format.ts";
import { checkChange, checkData, checkTableNames, fitChange, Ids, ownTables, setupChecker, SkillTexts } from "./checks.ts";
import { checkIds, dropRepeats, type Has, idsInCode, withoutMarks } from "./ids.ts";
import { databaseLower } from "../data/fields.ts";
import { detectImage } from "../data/files.ts";
import { unusedName } from "../data/tables.ts";
import { agentName } from "../plugins/components.ts";
import { MAX_RESPONSE_BYTES } from "../tools/inbound.ts";
import { keptNames, splitSecretUrl, Url } from "../tools/store.ts";
import { MAX_PERSON_NAME } from "../text.ts";
import { Known } from "./known.ts";
import { numberOf } from "./numbers.ts";
import { bytesOf, charactersOf, partsOf, valuesOf } from "./parts.ts";
import { listedBytes } from "./product.ts";
import { EntryManifest, HELD_KINDS, type HeldSetupKind, SETUP, type SetupModel, type SetupRecord, type StreamedKind } from "./setup.ts";

const README_TEXT = `This is an archive of a Dispand workspace. Load it into an empty workspace of another Dispand install.

IT HOLDS THE WORKSPACE'S SECRETS, readable: model keys, tools' credentials and sign-ins, mailbox passwords. Whoever reads
secrets/secrets.jsonl can use them. Keep the archive encrypted, and never pass on what was taken out of it.

manifest.json               what the archive holds: its format, how many records of each kind, and each entry's size and SHA-256
workspace/tables.jsonl      the tables, one JSON record per line; in any entry, a large one is several, all but its last with "more"
workspace/fields.jsonl      the tables' fields
workspace/rows.jsonl        the tables' rows, with whose each is, when it was made and last changed, and their cells by field id
workspace/files.jsonl       the files in cells, skills and plugins: name, media type and size
files/                      each file's bytes, under its id in the archive
workspace/people.jsonl      the workspace's people, and who made what the records say: name, e-mail address, role and profile
workspace/invitations.jsonl the invitations not accepted yet, without their links
workspace/runners.jsonl     the machines to pair again, by name
workspace/harnesses.jsonl   the models and CLIs agents work with
workspace/marketplaces.jsonl, plugins.jsonl, skills.jsonl, tools.jsonl
workspace/agents.jsonl      the agents, with their settings
workspace/triggers.jsonl    what starts them, with when each is due
workspace/items.jsonl       what polls and webhooks have seen
workspace/changes.jsonl     the changes of rows that triggers still have to see
workspace/workflows.jsonl   the workflows, with their schedules
workspace/pages.jsonl       the shared pages, with what each approval allowed
workspace/memories.jsonl    the shared memory
workspace/settings.jsonl, budgets.jsonl, prices.jsonl, decisions.jsonl
secrets/secrets.jsonl       the secrets, each with the record it is of

The ids are the archive's own. It holds no one's account, password to Dispand or session, and no runner's or Job's token.
`;

/**
 * Writes the model as an archive, its manifest last. Each record is made of the keys the format has, one by one, and
 * checked as the reader will check it, so nothing else an object carries is written. Tables and fields are checked against
 * each other, and the setup against everything it names, before anything is written. That a row's id is its own, and that a
 * row another one names is there, is the caller's to ensure: it would take every row's id. Rows, items and changes may be
 * read more than once, so the caller must read the whole model inside one `REPEATABLE READ` transaction: a stream whose
 * passes give different records throws. A secret is written as the caller
 * opened it: the archive is only ever written inside an encrypted container. Throws a `SayError` on what the reader would
 * refuse; what was added by then is no archive.
 */
export async function writeArchive(out: EntryWriter, given: ArchiveModel & Partial<SetupModel>, writtenBy: string): Promise<void> {
  const model = { ...given, secrets: withPluginAddresses(given.tools ?? [], given.secrets ?? []) };
  const entries = new Map<string, Manifest["entries"][number]>();
  const counts: Manifest["counts"] = { tables: 0, fields: 0, rows: 0, files: 0 };
  let total = 0;

  async function add(name: string, source: AsyncIterable<Uint8Array>) {
    if (entries.has(name)) refuse("archive.twice", { record: name });
    if (entries.size >= MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
    const hash = createHash("sha256");
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        total += chunk.length;
        if (size > maxBytes(name)) refuse("archive.tooLarge", { entry: name, max: maxBytes(name) });
        if (total > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
        hash.update(chunk);
        yield chunk;
      }
    }
    await out.add(name, measured());
    entries.set(name, { name, size, sha256: hash.digest("hex") });
    return size;
  }

  /** One kind's entry, a line per record or part of one, each record already as its schema reads it. */
  async function addRecords(kind: Kind, records: Iterable<{ id: string }> | AsyncIterable<{ id: string }>) {
    async function* lines() {
      for await (const record of records) {
        for (const part of partsOf(kind, record)) {
          checkCount(kind, (counts[kind] = (counts[kind] ?? 0) + 1));
          yield encode(`${JSON.stringify(part)}\n`);
        }
      }
    }
    counts[kind] ??= 0;
    await add(recordsEntry(kind), lines());
  }

  // What is held whole is checked first: a name to change is said before anything is written.
  for (const kind of ["tables", "fields"] as const) checkCount(kind, model[kind].length);
  // The README and each kind's records have an entry too.
  if (1 + KINDS.length + model.files.length > MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
  const tables = byId(
    model.tables.map(({ id, ownerId, name, primitive, parentFieldId, parentRequired }) =>
      parseRecord(TableRecord, { id, ownerId, name, primitive, parentFieldId, parentRequired }, id),
    ),
  );
  const fields = byId(
    model.fields.map(({ id, ownerId, tableId, name, type, choices, position, referencesTableId }) =>
      parseRecord(
        FieldRecord,
        { id, ownerId, tableId, name, type, choices: choices.map((c) => ({ id: c.id, label: c.label })), position, referencesTableId },
        id,
      ),
    ),
  );
  const files = byId(
    model.files.map(({ id, ownerId, name, mediaType, size }) => parseRecord(FileRecord, { id, ownerId, name, mediaType, size, entry: fileEntry(id) }, id)),
  );
  let values = 0;
  for (const records of [tables, fields, files]) for (const record of records.values()) values += valuesOf(record);
  if (values > MAX_HELD_VALUES) refuse("archive.tooManyHeldValues", { max: MAX_HELD_VALUES });
  const held = heldSetup(model, fields);
  const found: Partial<Record<Kind, Map<string, unknown>>> = { tables, fields, files, ...held };
  const has: Has = (kind, id) => !!found[kind]?.has(id);
  const known = new Known(files);
  for (const kind of HELD_KINDS) for (const record of held[kind].values()) known.add(kind, record);
  const pluginOf = new Map<string, string>();
  for (const plugin of held.plugins.values()) ownTables(plugin, tables, pluginOf);
  const texts = new SkillTexts();
  for (const skill of held.skills.values()) texts.add(skill);
  tellApart(tables.values(), (table) => pluginOf.get(table.id));
  tellApart(fields.values(), (field) => field.tableId);
  tellApart(held.tools.values(), (tool) => tool.plugin?.pluginId);
  checkData({ tables, fields, files }, has, (check) => check());
  checkTableNames(tables, pluginOf, (check) => check());
  const tableOfFile = new Map<string, string>();
  const streams = streamsOf(model, fields);
  streams.changes = await checkSetup(model, streams, { tables, fields, files, held, known }, tableOfFile);

  await add(README, single(encode(README_TEXT)));
  await addRecords("tables", tables.values());
  await addRecords("fields", fields.values());
  async function* rows() {
    for await (const row of streams.rows) {
      checkIds("rows", row, has);
      checkCells(row, fields);
      checkFiles(row, fields, files, tableOfFile);
      checkParent(row, tables.get(row.tableId)!, fields);
      yield row;
    }
  }
  await addRecords("rows", rows());
  await addRecords("files", files.values());
  for (const file of model.files) {
    const entry = fileEntry(file.id);
    const [bytes, tap] = withHead(file.bytes);
    const text: Uint8Array[] = [];
    if ((await add(entry, texts.has(file.id) ? copied(bytes, text) : bytes)) !== file.size) refuse("archive.size", { entry });
    checkImage(entry, file.mediaType, detectImage(tap.head));
    if (texts.has(file.id)) texts.check(file.id, Buffer.concat(text));
  }
  for (const kind of SETUP_KINDS) await addRecords(kind, kind === "items" || kind === "changes" ? streams[kind] : held[kind].values());

  const manifest = { format: FORMAT, writtenBy, createdAt: new Date().toISOString(), workspace: model.workspace, counts, entries: [...entries.values()] };
  await out.add(MANIFEST, encode(`${JSON.stringify(parseRecord(Manifest, manifest, MANIFEST))}\n`));
}

type Fields = ReadonlyMap<string, unknown>;
/** The fields of a list that are still there. */
const present = <T extends { fieldId: string }>(list: T[], fields: Fields) => list.filter((item) => fields.has(item.fieldId));
/** A field a step names, null once it is gone. */
const named = <T extends { fieldId: string | null }>(list: T[], fields: Fields): T[] =>
  list.map((item) => (item.fieldId !== null && !fields.has(item.fieldId) ? { ...item, fieldId: null } : item));
/** A trigger's config without the fields that are gone, down to none: it then starts for no field. */
const watching = <C extends SetupRecord<"triggers">["config"]>(config: C, fields: Fields): C =>
  config.kind === "primitive" && config.fieldIds ? { ...config, fieldIds: config.fieldIds.filter((id) => fields.has(id)) } : config;

/**
 * The secrets with each plugin's address that its tool's record can only show as a template (`REPAIRS`): whole, so that a tool
 * set back to it, and the plugin's next update, find the one the plugin gave.
 */
function withPluginAddresses(tools: SetupModel["tools"], secrets: SetupModel["secrets"]): SetupModel["secrets"] {
  let last = secrets.reduce((max, { id }) => (ID.secrets.test(id) ? Math.max(max, numberOf(id)) : max), 0);
  const whole = tools.flatMap((tool) => {
    const url = tool.plugin?.upstream?.url;
    const given = secrets.some((s) => s.field === "pluginUrl" && s.toolId === tool.id);
    if (given || url === undefined || !Url.safeParse(url).success || splitSecretUrl(url).url === url) return [];
    return [{ id: `s${++last}`, toolId: tool.id, field: "pluginUrl" as const, value: url }];
  });
  return [...secrets, ...whole];
}

/** Whether a tool's actions, as last listed, are more than a record may have, with room for its other lists: its server gives them again. */
const tooMuch = (actions: SetupRecord<"tools">["actions"]) => listedBytes(actions) > MAX_RESPONSE_BYTES || valuesOf(actions) > MAX_RECORD_VALUES - 10_000;

/**
 * What the product can store, the writer writes or repairs, and never refuses: a record with what the product stored past a
 * limit it has now, or never checked, made to fit, and without the `fields` an edit since took from its table. A person's name
 * is cut, or taken from their address; a plugin's thing whose name is blank gets one; a tool's lists lose names it no longer
 * offers. `record` is as its caller gave it, not parsed yet, but for its keys.
 */
const REPAIRS: { [K in SetupKind]?: (record: SetupRecord<K>, fields: Fields) => SetupRecord<K> } = {
  people: (person) => {
    // Never half a character at its end.
    const cut = (text: string) =>
      text
        .trim()
        .slice(0, MAX_PERSON_NAME)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trim();
    return { ...person, name: cut(person.name) || cut(person.email.split("@")[0]!) };
  },
  tools: (tool) => {
    const { url, ...rest } = tool.plugin?.upstream ?? {};
    // An update keeps what the plugin gives, whatever it is: an address no tool can have is one it can't be set back to.
    const kept = url !== undefined && Url.safeParse(url).success ? { url: splitSecretUrl(url).url } : {};
    return {
      ...tool,
      ...(tooMuch(tool.actions) ? { actions: [], refreshedAt: null } : {}),
      ...(tool.kind === "http" ? { url: splitSecretUrl(tool.url).url } : {}),
      disabled: keptNames(tool.disabled, tool),
      pollable: tool.pollable && keptNames(tool.pollable, tool),
      plugin: tool.plugin?.upstream ? { ...tool.plugin, upstream: { ...rest, ...kept } } : tool.plugin,
    };
  },
  // Of an address's secrets as they are decoded, which only mask what a server sends back, one may hold what no text can.
  secrets: (secret) =>
    secret.field === "url" ? { ...secret, value: { ...secret.value, secrets: [...new Set(secret.value.secrets)].filter(storable) } } : secret,
  marketplaces: (marketplace) => ({ ...marketplace, name: marketplace.name.trim() ? marketplace.name : `Marketplace ${marketplace.id}` }),
  plugins: (plugin, fields) => ({
    ...plugin,
    // Its marketplace's next reading has no entry of a blank name either.
    name: plugin.name.trim() ? plugin.name : `Plugin ${plugin.id}`,
    ...(plugin.source === "generated" ? {} : { entryName: plugin.entryName.trim() ? plugin.entryName : `Plugin ${plugin.id}` }),
    // The numbers of a manifest may be longer as the database gives them than in the file it was read from.
    ...(plugin.source === "git" && plugin.entry?.manifest !== undefined && !EntryManifest.safeParse(plugin.entry.manifest).success
      ? { entry: plugin.entry.skills ? { skills: plugin.entry.skills } : null }
      : {}),
    created: { ...plugin.created, fields: present(plugin.created.fields, fields) },
    tables: plugin.tables.map((table) => ({ ...table, fields: present(table.fields, fields) })),
  }),
  agents: (agent) => {
    const name = (given: string) => (given.trim() ? given : agentName(given));
    const upstream = agent.plugin?.upstream;
    return {
      ...agent,
      name: name(agent.name),
      plugin: upstream?.name === undefined ? agent.plugin : { ...agent.plugin!, upstream: { ...upstream, name: name(upstream.name) } },
    };
  },
  triggers: (trigger, fields) => {
    const upstream = trigger.plugin?.upstream;
    return {
      ...trigger,
      config: watching(trigger.config, fields),
      plugin: upstream?.config ? { ...trigger.plugin!, upstream: { ...upstream, config: watching(upstream.config, fields) } } : trigger.plugin,
    };
  },
  changes: (change, fields) => ({ ...change, changedFieldIds: change.changedFieldIds.filter((id) => fields.has(id)) }),
  workflows: (workflow, fields) => ({
    ...workflow,
    def: {
      ...workflow.def,
      steps: workflow.def.steps.map((step) => {
        if (step.type !== "data") return step;
        return step.action === "find-rows" ? { ...step, filters: named(step.filters, fields) } : { ...step, inputs: named(step.inputs, fields) };
      }),
    },
  }),
};

/**
 * Gives a name of its own to each of a group whose name another one before it has, as the database compares them: PGlite
 * keeps apart some (`Ⓐ` and `ⓐ`) that PostgreSQL, and every reader, takes for the same.
 */
function tellApart<R extends { name: string }>(records: Iterable<R>, groupOf: (record: R) => string | undefined): void {
  const groups = new Map<string | undefined, Set<string>>();
  for (const record of records) {
    const group = groupOf(record);
    const taken = groups.get(group) ?? new Set();
    groups.set(group, taken);
    record.name = unusedName(record.name, taken);
    taken.add(databaseLower(record.name));
  }
}

/** The streams of a model, each record as its schema reads it. */
type Streams = { rows: AsyncIterable<ArchiveRow> } & { [K in StreamedKind]: AsyncIterable<SetupRecord<K>> };
function streamsOf(model: ArchiveModel & Partial<SetupModel>, fields: Fields): Streams {
  return {
    rows: steady("rows", model.rows, RowRecord, fields),
    items: steady("items", model.items ?? [], SETUP.items, fields),
    changes: steady("changes", model.changes ?? [], SETUP.changes, fields),
  };
}

/** A stream's checked records, counted and hashed on each pass over them: one that doesn't give what the first gave throws at its end. */
function steady<T extends { id: string }>(
  kind: Kind,
  records: Iterable<unknown> | AsyncIterable<unknown>,
  schema: z.ZodType<T>,
  fields: Fields,
): AsyncIterable<T> {
  let first: string | undefined;
  return {
    async *[Symbol.asyncIterator]() {
      const hash = createHash("sha256");
      let count = 0;
      for await (const raw of records) {
        const record = parseRecord(schema, made(kind, schema, raw, fields), (raw as T).id);
        count++;
        for (const part of partsOf(kind, record)) hash.update(`${JSON.stringify(part)}\n`);
        yield record;
      }
      const given = `${count} ${hash.digest("hex")}`;
      first ??= given;
      if (given !== first) throw new Error(`The archive's ${kind} changed while it was written: a second pass over them gave other records than the first`);
    },
  };
}

/** Stops on a generator before anything is written: it gives its records once, so they would be checked and none written. */
function readAgain(stream: AsyncIterable<unknown> | undefined) {
  if (stream && (stream[Symbol.asyncIterator]() as unknown) === stream) throw new TypeError("The archive's writer reads this stream more than once");
}

/** A record made of the keys its kind has, and repaired: an id its lists hold twice is there once. */
function made(kind: Kind, schema: z.ZodType, raw: unknown, fields: Fields): unknown {
  const record = pick(schema, raw);
  dropRepeats(kind, record);
  return (REPAIRS[kind as SetupKind] as ((record: unknown, fields: Fields) => unknown) | undefined)?.(record, fields) ?? record;
}

/** Refuses a kind's records past what one, or their entry, may have. */
function measure(kind: SetupKind) {
  const entry = recordsEntry(kind);
  let count = 0;
  let size = 0;
  return (record: { id: string }) => {
    let values = 0;
    let characters = 0;
    for (const part of partsOf(kind, record)) {
      checkCount(kind, ++count);
      size += bytesOf(part) + 1;
      values += valuesOf(part);
      characters += charactersOf(part);
      if (values > MAX_RECORD_VALUES) refuse("archive.tooManyValues", { record: record.id, max: MAX_RECORD_VALUES });
      if (characters > MAX_RECORD_CHARACTERS) refuse("archive.recordTooLarge", { record: record.id, max: MAX_RECORD_CHARACTERS });
      if (size > maxBytes(entry)) refuse("archive.tooLarge", { entry, max: maxBytes(entry) });
    }
  };
}

type Held = { [K in HeldSetupKind]: Map<string, SetupRecord<K>> };
/** What of the setup is held whole, each record as its schema reads it. */
function heldSetup(model: Partial<SetupModel>, fields: Fields): Held {
  return Object.fromEntries(
    HELD_KINDS.map((kind) => {
      const schema: z.ZodType<{ id: string }> = SETUP[kind];
      const records = byId((model[kind] ?? []).map((record) => parseRecord(schema, made(kind, schema, record, fields), record.id)));
      const within = measure(kind);
      for (const record of records.values()) within(record);
      return [kind, records];
    }),
  ) as unknown as Held;
}

/**
 * Checks the whole setup as the reader will. Items and changes are read here, then
 * again as they are written; so are the rows when a page or a change names one, to see that it is there. `tableOfFile`
 * gets the table of each file a change names. Gives the changes to write, their cells as the fields are now (`fitChange`).
 */
async function checkSetup(
  model: ArchiveModel & Partial<SetupModel>,
  streams: Streams,
  data: { tables: Map<string, ArchiveTable>; fields: Map<string, ArchiveField>; files: Map<string, unknown>; held: Held; known: Known },
  tableOfFile: Map<string, string>,
): Promise<Streams["changes"]> {
  readAgain(model.items);
  readAgain(model.changes);
  const { held } = data;
  /** The rows and files that pages and changes name: only their tables are kept, never every row's. */
  const named = new Set<string>();
  for (const { approvals } of held.pages.values())
    for (const { code } of approvals) for (const { id, kind } of idsInCode(code)) if (kind === "rows") named.add(id);
  const seen = { items: new Ids("items"), changes: new Ids("changes") };
  const within = { items: measure("items"), changes: measure("changes") };
  for await (const change of streams.changes) {
    seen.changes.add(change.id);
    if (change.rowId !== null) named.add(change.rowId);
    for (const cell of [...Object.values(change.before), ...Object.values(change.after)].flat())
      if (ID.rows.test(String(cell)) || ID.files.test(String(cell))) named.add(String(cell));
  }
  const tableOfRow = new Map<string, string>();
  if (named.size > 0) {
    readAgain(model.rows);
    for await (const { id, tableId, cells } of streams.rows) {
      if (named.has(id)) tableOfRow.set(id, tableId);
      for (const cell of Object.values(cells)) if (Array.isArray(cell)) for (const file of cell) if (named.has(file)) tableOfFile.set(file, tableId);
    }
  }

  const found: Partial<Record<Kind, Map<string, unknown>>> = { tables: data.tables, fields: data.fields, files: data.files, ...held, rows: tableOfRow };
  const has: Has = (kind, id) => !!found[kind]?.has(id);
  for (const { approvals } of held.pages.values()) for (const approval of approvals) approval.code = withoutMarks(approval.code, has);
  const given = streams.changes;
  const changes = {
    async *[Symbol.asyncIterator]() {
      for await (const change of given) yield fitChange(change, data.fields, data.files, tableOfRow);
    },
  };
  const check = setupChecker(data.known, has);
  for (const kind of HELD_KINDS) for (const record of held[kind].values()) check(kind, record);
  for await (const item of streams.items) {
    seen.items.add(item.id);
    within.items(item);
    check("items", item);
  }
  for await (const change of changes) {
    within.changes(change);
    check("changes", change);
    checkChange(change, data.fields, data.files, tableOfFile, tableOfRow);
  }
  return changes;
}

function byId<T extends { id: string }>(items: T[]): Map<string, T> {
  const found = new Map<string, T>();
  for (const item of items) {
    if (found.has(item.id)) refuse("archive.twice", { record: item.id });
    found.set(item.id, item);
  }
  return found;
}

const encode = (text: string) => new TextEncoder().encode(text);
/** The bytes as they come, each chunk kept in `kept` too. */
async function* copied(bytes: AsyncIterable<Uint8Array>, kept: Uint8Array[]) {
  for await (const chunk of bytes) {
    kept.push(chunk);
    yield chunk;
  }
}
async function* single(bytes: Uint8Array) {
  yield bytes;
}
