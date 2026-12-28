import { createHash } from "node:crypto";
import { storable } from "@dispand/runner-protocol";
import type { z } from "zod";
import { databaseLower } from "../data/fields.ts";
import { detectImage } from "../data/files.ts";
import { unusedName } from "../data/tables.ts";
import { BUNDLES } from "../platform/bundles.ts";
import { splitSecretUrl } from "../tools/store.ts";
import { checkChange, checkHeld, checkReferences, checkRow, fitChange, NUMBERED, recordChecker, SkillTexts } from "./checks.ts";
import type { EntryWriter } from "./entries.ts";
import {
  Address,
  type ArchiveField,
  type ArchiveFile,
  type ArchiveModel,
  type ArchiveRow,
  type ArchiveTable,
  type Attempt,
  checkCount,
  checkImage,
  fileEntry,
  FORMAT,
  ID,
  isHistory,
  type Kind,
  KINDS,
  LATER_KINDS,
  type LaterKind,
  MANIFEST,
  Manifest,
  MAX_INLINE,
  MAX_RECORD_CHARACTERS,
  MAX_RECORD_VALUES,
  parseRecord,
  pick,
  README,
  recordsEntry,
  refuse,
  SETUP_KINDS,
  type SetupKind,
  textEntry,
  withHead,
} from "./format.ts";
import { Ids, TableSchema, tablesOf } from "./held.ts";
import { Action, fitDetails, type HistoryModel, type HistoryRecord, LATER, type RecordOf } from "./history.ts";
import { checkIds, dropRepeats, type Has, unmarked, withoutMarks } from "./ids.ts";
import type { InstallModel } from "./install.ts";
import { isJson } from "./json.ts";
import { KEPT_KINDS, Known } from "./known.ts";
import { LONG } from "./long.ts";
import { numberOf } from "./numbers.ts";
import { each, heldCharacters, longTexts, mapped, partsOf, pieces, valuesOf } from "./parts.ts";
import { type Repair, Repairs, repairsOf } from "./repairs.ts";
import { DATA, HELD_KINDS, type HeldSetupKind, SETUP, type SetupModel, type SetupRecord, type StreamedKind } from "./setup.ts";

const README_TEXT = `This is an archive of a Dispand workspace. Load it into an empty workspace of another Dispand install.

IT HOLDS THE WORKSPACE'S SECRETS, readable: model keys, tools' credentials and sign-ins, mailbox passwords, the hashes of people's
passwords and of the tokens of runners and connected AI apps, and the key that sends notifications. Whoever reads
the secrets folder can use them, and guess at the passwords. Keep the archive encrypted, and never pass on what was taken out of it.

manifest.json               what the archive holds: its format, the address of the install it comes from, how many records of each kind, and their entries' sizes and SHA-256
workspace/tables.jsonl      the tables, one JSON record per line; in any entry, a large one is several, all but its last with "more"
workspace/fields.jsonl      the tables' fields
workspace/rows.jsonl        the tables' rows, with whose each is, when it was made and last changed, and their cells by field id
workspace/files.jsonl       the files in cells, skills, plugins and conversations: name, media type, size and SHA-256
files/                      each file's bytes, under its id in the archive
workspace/texts.jsonl       the texts too long for the record they are of, which names them: size and SHA-256
texts/                      each such text, under its id in the archive
workspace/people.jsonl      the workspace's people, and who made what the records say: name, e-mail address, roles, profile and settings
workspace/invitations.jsonl the invitations not accepted yet, without their links
workspace/runners.jsonl     the machines that run agents, by name
workspace/harnesses.jsonl   the models and CLIs agents work with
workspace/marketplaces.jsonl, plugins.jsonl, pluginTables.jsonl, skills.jsonl, tools.jsonl
workspace/agents.jsonl      the agents, with their settings
workspace/triggers.jsonl    what starts them, with when each is due
workspace/items.jsonl       what polls and webhooks have seen
workspace/changes.jsonl     the changes of rows that triggers still have to see
workspace/takes.jsonl       what Take next triggers decided of each row
workspace/workflows.jsonl   the workflows, with their schedules
workspace/pages.jsonl       the shared pages, with what each approval allowed
workspace/memories.jsonl    the shared memory
workspace/settings.jsonl, budgets.jsonl, prices.jsonl, decisions.jsonl
workspace/jobs.jsonl        the Jobs, the workflows' runs and the conversations: a private one is its owner's, its messages too
workspace/steps.jsonl       their steps, and in messages.jsonl, artifacts.jsonl, queued.jsonl and reads.jsonl what was said
workspace/sessions.jsonl, transcript.jsonl  the sessions Dispand runs itself, as their models see them
workspace/releaseNotes.jsonl  what Stem found in plugins' newer versions
workspace/questions.jsonl, proposals.jsonl, setupSteps.jsonl, conflicts.jsonl  what was asked of people, and what still waits
workspace/deletedWorkflows.jsonl, versions.jsonl  the workflows deleted since, and the versions their runs started on
workspace/roots.jsonl, fires.jsonl, events.jsonl, eventFires.jsonl, polls.jsonl  what started the Jobs
workspace/notes.jsonl       what agents told their person without waiting for them
workspace/audit.jsonl       the Audit
workspace/spending.jsonl, calls.jsonl, endedBudgets.jsonl  what was spent, call by call and by period
workspace/privateMemories.jsonl  each person's own memory with an agent; every memory's earlier versions are in revisions.jsonl
workspace/ownPages.jsonl, widgets.jsonl, pins.jsonl  each person's own pages, and the pages in their sidebar
workspace/organizations.jsonl  the organization: how long it keeps things
workspace/enrollments.jsonl, personalGrants.jsonl, planCaps.jsonl  people's own subscriptions on the machines
workspace/connections.jsonl, consents.jsonl, resources.jsonl, clientResources.jsonl  the connected AI apps
workspace/pushDeliveries.jsonl  the questions, failed Jobs and notes each browser was told of
workspace/notificationSettings.jsonl, emailSends.jsonl, emailDeliveries.jsonl  what each person hears about, and what they were mailed
secrets/secrets.jsonl       the setup's secrets, each with the record it is of
secrets/accounts.jsonl      how each person signs in: their password's hash, or a provider's account
secrets/clients.jsonl, refreshTokens.jsonl, accessTokens.jsonl  the AI apps, and the hashes of the tokens they have
secrets/pushKeys.jsonl, pushSubscriptions.jsonl  the key that sends notifications, and the browsers that get them

The ids are the archive's own. It holds no one's password itself nor their sessions, and no token of a runner, a Job or an app, only their hashes.
`;

/** A workspace as the writer takes it. */
export type Model = ArchiveModel &
  Partial<SetupModel> &
  Partial<HistoryModel> &
  Partial<InstallModel> & {
    /** What its caller left out, said with what the writer changes. */
    leftOut?: Repair[];
  };
/** A model that was read whole and checked: what was changed in it, the first of it and how many `more`, and what writes it. */
export type Plan = { repairs: Repair[]; more: number; write: (out: EntryWriter, writtenBy: string) => Promise<void> };

/** Writes the model as an archive (`planArchive`), and gives what was changed in it. */
export async function writeArchive(out: EntryWriter, given: Model, writtenBy: string, signal?: AbortSignal): Promise<{ repairs: Repair[] }> {
  const { repairs, write } = await planArchive(given, signal);
  await write(out, writtenBy);
  return { repairs };
}

/**
 * Checks a whole model as the reader will its archive, before anything is written: what can't be written is refused here, by its
 * record and its place in it, with a `SayError`. An export shows `repairs` to the owner before they confirm it. Each record
 * is made of the keys the format has, one by one, so nothing else an object carries is written.
 *
 * Every stream is read more than once, so the caller must read the whole model inside one `REPEATABLE READ` transaction: a
 * stream whose passes give different records throws. A secret is written as the caller opened it: the archive is only ever
 * written inside an encrypted container. `write` puts the manifest last; what it added before it threw is no archive. Of the
 * model it checks again only the files' bytes, which it reads for the first time but for each `SKILL.md`. `signal`, aborted,
 * stops the reading at the next record.
 */
export async function planArchive(given: Model, signal?: AbortSignal): Promise<Plan> {
  const model = { ...given, secrets: withPluginAddresses(given.tools ?? [], given.secrets ?? []) };
  for (const kind of ["rows", "files", ...NUMBERED] as const) readAgain(model[kind]);
  const address = parseRecord(Address, model.address, "address");
  const repairs = new Repairs();
  repairs.add(model.leftOut ?? []);
  const { tables, fields, held, long, counts, count } = heldWhole(model, repairs);

  // The ids of every record, held as the reader holds them.
  const ids = Object.fromEntries(KINDS.map((kind) => [kind, new Ids(kind)])) as Record<Kind, Ids>;
  for (const [kind, records] of Object.entries({ tables, fields, ...held })) for (const id of records.keys()) ids[kind as Kind].add(id);
  // A long text is named by its record alone, which is given its id as it is taken from it.
  const has: Has = (kind, id) => kind === "texts" || ids[kind].has(id);
  const stop: Attempt = (check) => check();
  const choices = [...fields.values()].reduce((n, field) => n + field.choices.length, 0);
  const schema = new TableSchema(ids, choices, (id) => (tables.get(id) ?? fields.get(id))?.name ?? id);
  for (const table of held.pluginTables.values()) schema.own(table, ids.plugins);
  await schema.check([...tables.values()], [...fields.values()], has, stop);
  /** Each file's size, and one more than the place of its Job, at its own place. */
  let sizes = new Uint32Array();
  let jobsOfFiles = new Uint32Array();
  const known = new Known(ids, (id) => sizes[ids.files.place(id)]!);
  for (const kind of KEPT_KINDS) for (const record of held[kind].values()) known.add(kind, record);

  /** The streams, each record as its schema reads it: what is changed is said at the first pass. */
  const steadily = <T extends { id: string }>(kind: Kind, schema: z.ZodType<T>, records: AsyncIterable<unknown> | undefined) =>
    steady(kind, records ?? [], (raw, first) => {
      signal?.throwIfAborted();
      const [before, made] = madeOf(kind, schema, raw, fields);
      const record = parseRecord(schema, made, (raw as T).id);
      if (first) repairs.add(repairsOf(kind, before, record, tableNameOf(record)));
      return record;
    });
  const tableNameOf = (record: object) => ("tableId" in record ? tables.get(record.tableId as string)?.name : undefined);
  // A file's hash is known once it is written.
  const files = steadily(
    "files",
    DATA.files,
    mapped(
      () => model.files,
      (file) => ({ ...file, sha256: NO_HASH, entry: fileEntry(file.id) }),
    ),
  );
  const rows = steadily("rows", DATA.rows, model.rows);
  const items = steadily("items", SETUP.items, model.items);
  const waiting = steadily("changes", SETUP.changes, model.changes);
  const takes = steadily("takes", SETUP.takes, model.takes);

  const past = Object.fromEntries(
    LATER_KINDS.map((kind) => [
      kind,
      steady(kind, model[kind] ?? [], (raw, first) => {
        signal?.throwIfAborted();
        const [before, made] = madeOf(kind, LATER[kind], raw, fields);
        if (first) repairs.add(repairsOf(kind, before, made as { id: string }));
        return made as { id: string };
      }),
    ]),
  ) as Record<LaterKind, AsyncIterable<{ id: string }>>;

  /** Adds the ids of a stream, refused once there are more than a reader holds: before its size is, whatever that is. */
  const numbered = async (kind: Kind, records: AsyncIterable<{ id: string }>) => {
    const enough = () => checkHeld(Object.fromEntries(KINDS.map((of) => [of, ids[of].size])), choices);
    await each(records, ({ id }) => {
      ids[kind].add(id);
      if (ids[kind].size % 100_000 === 0) enough();
    });
    enough();
    ids[kind].check(stop);
  };
  await numbered("files", files);
  const { tableOfFile, tableOfRow } = tablesOf(ids);
  await each(rows, (row) => {
    ids.rows.add(row.id, ids.tables.place(row.tableId) + 1);
    checkRow(row, schema, has, ids.files, tableOfFile);
    count("rows", row);
  });
  ids.rows.check(stop);
  if ([...fields.values()].some((field) => field.type === "reference")) await each(rows, (row) => checkReferences(row, schema, tableOfRow));

  const changes = mapped(
    () => waiting,
    (change) => fitChange(change, fields, ids.files, tableOfRow),
  );
  await each(waiting, (change) => {
    ids.changes.add(change.id);
    repairs.add(repairsOf("changes", change, fitChange(change, fields, ids.files, tableOfRow), tableNameOf(change)));
  });
  ids.changes.check(stop);
  await numbered("items", items);
  await numbered("takes", takes);
  for (const kind of LATER_KINDS) await numbered(kind, past[kind]);
  // Once every id of the history is held: a mark of a Job the archive has stays.
  for (const page of held.pages.values()) {
    const before = structuredClone(page);
    for (const approval of page.approvals) approval.code = withoutMarks(approval.code, has);
    repairs.add(repairsOf("pages", before, page));
  }
  sizes = new Uint32Array(ids.files.size);
  jobsOfFiles = new Uint32Array(ids.files.size);
  await each(files, (file) => {
    checkIds("files", file, has);
    count("files", file);
    sizes[ids.files.place(file.id)] = file.size;
    jobsOfFiles[ids.files.place(file.id)] = ids.jobs.place(file.jobId ?? "") + 1;
  });

  const { check, checkConversations } = recordChecker(
    known,
    has,
    ids,
    (id) => jobsOfFiles[ids.files.place(id)]!,
    (kind) => ids[kind].size,
  );
  for (const kind of SETUP_KINDS) {
    if (kind === "takes")
      await each(takes, (take) => {
        check(kind, take);
        count(kind, take);
      });
    else if (kind === "items")
      await each(items, (item) => {
        check(kind, item);
        count(kind, item);
      });
    else if (kind === "changes")
      await each(changes, (change) => {
        check(kind, change);
        checkChange(change, schema, ids.files, tableOfFile, tableOfRow);
        count(kind, change);
      });
    else for (const record of held[kind].values()) check(kind, record as never);
  }
  let texts = long.length;
  /** How many long texts come before those of each kind after the setup. */
  const textsBefore = {} as Record<LaterKind, number>;
  for (const kind of LATER_KINDS) {
    textsBefore[kind] = texts;
    await each(past[kind], (made) => {
      const { record, long, marked } = finished(kind, made, texts, has);
      repairs.add(repairsOf(kind, made, marked));
      repairs.add(repairsOf(kind, marked, record));
      texts += long.length;
      check(kind, record as never);
      count(kind, record);
    });
    if (kind === "jobs") checkConversations(stop);
    checkCount(kind, counts[kind] ?? 0);
  }
  counts.texts = texts;
  checkHeld(counts, choices);
  await checkSkills(held.skills.values(), model.files);

  const history = historyAgain(past, textsBefore, has);
  const records = { tables, fields, files, rows, ...held, items, changes, takes };
  /** Its long texts come before its records: a kind is gone through for them only when it has some. */
  const withTexts = LATER_KINDS.filter((kind, i) => (textsBefore[LATER_KINDS[i + 1]!] ?? texts) > textsBefore[kind]);
  const { workspace, purpose = "backup", pageRequestsLeft = 0, files: bytes } = model;
  const checked = { workspace, address, purpose, pageRequestsLeft, files: bytes, fileIds: ids.files, records, history, withTexts, long, choices };
  return { repairs: repairs.listed, more: repairs.more, write: (out, writtenBy) => writeChecked(out, writtenBy, checked) };
}

/** The kinds of a model held whole, as their schemas read them and names told apart; and the lines counted, which its streams go on with. */
function heldWhole(model: Model, repairs: Repairs) {
  const counts: Partial<Record<Kind, number>> = {};
  /** The texts too long for their records, in the order of their ids. */
  const long: string[] = [];
  const count = (kind: Kind, record: { id: string }) => (counts[kind] = (counts[kind] ?? 0) + linesOf(kind, record));

  /** A record of one of the kinds held whole, as its schema reads it. */
  const whole = <T extends { id: string }>(kind: Kind, schema: z.ZodType<T>, raw: { id: string }, fields: Fields = NO_FIELDS): T => {
    const [before, made] = madeOf(kind, schema, raw, fields);
    const { id } = raw;
    const record = parseRecord(
      schema,
      takenApart(kind, made as { id: string }, (text) => `tx${long.push(text)}`),
      id,
    );
    repairs.add(repairsOf(kind, before, record));
    return record;
  };
  const wholes = <T extends { id: string }>(kind: Kind, schema: z.ZodType<T>, records: { id: string }[] | undefined, fields?: Fields): Map<string, T> => {
    const found = new Map<string, T>();
    for (const raw of records ?? []) {
      if (found.has(raw.id)) refuse("archive.twice", { record: raw.id });
      found.set(raw.id, whole(kind, schema, raw, fields));
    }
    counts[kind] = 0;
    for (const record of found.values()) count(kind, record);
    checkCount(kind, counts[kind]);
    return found;
  };

  const tables = wholes("tables", DATA.tables, model.tables);
  const fields = wholes("fields", DATA.fields, model.fields);
  const held = Object.fromEntries(
    HELD_KINDS.map((kind) => [kind, wholes(kind, SETUP[kind] as z.ZodType<{ id: string }>, model[kind], fields)]),
  ) as unknown as Held;
  const pluginOf = new Map<string, string>();
  for (const { tableId, pluginId } of held.pluginTables.values()) pluginOf.set(tableId, pluginId);
  const renamed = <R extends { id: string; name: string }>(kind: Kind, records: Map<string, R>, groupOf: (record: R) => string | undefined) => {
    for (const { before, after } of tellApart(records.values(), groupOf)) repairs.add(repairsOf(kind, before, after));
  };
  renamed("tables", tables, (table) => pluginOf.get(table.id));
  renamed("fields", fields, (field) => field.tableId);
  renamed("tools", held.tools, (tool) => tool.plugin?.pluginId);
  renamed("teams", held.teams, () => undefined);
  return { tables, fields, held, long, counts, count };
}

/** Checks what the `SKILL.md` of each skill says. A problem has the skill's name, for its owner to find it. */
async function checkSkills(skills: Iterable<SetupRecord<"skills">>, files: ArchiveModel["files"]): Promise<void> {
  const texts = new SkillTexts();
  for (const skill of skills) texts.add({ ...skill, id: skill.name });
  for await (const file of files) if (texts.has(file.id)) texts.check(file.id, await bytesOfFile(file));
}

/** Each kind after the setup again, its long texts with the ids they were checked with: `textsBefore` is how many come before a kind's. */
function historyAgain(past: Record<LaterKind, AsyncIterable<{ id: string }>>, textsBefore: Record<LaterKind, number>, has: Has) {
  const of = (kind: LaterKind) => () => {
    let before = textsBefore[kind];
    return mapped(
      () => past[kind],
      (made) => {
        const { record, long } = finished(kind, made, before, has);
        before += long.length;
        return { record, long };
      },
    );
  };
  return Object.fromEntries(LATER_KINDS.map((kind) => [kind, of(kind)])) as unknown as Checked["history"];
}

/** What `planArchive` checked: each kind's records as they are written, but for a file's hash, and the long texts by the order of their ids. */
type Checked = {
  workspace: string;
  address: string;
  purpose: Manifest["purpose"];
  pageRequestsLeft: number;
  files: ArchiveModel["files"];
  fileIds: Ids;
  records: Held & {
    tables: Map<string, ArchiveTable>;
    fields: Map<string, ArchiveField>;
    files: AsyncIterable<z.infer<typeof DATA.files>>;
    rows: AsyncIterable<ArchiveRow>;
  } & { [K in StreamedKind]: AsyncIterable<SetupRecord<K>> };
  history: Record<LaterKind, () => AsyncIterable<{ record: { id: string }; long: string[] }>>;
  withTexts: LaterKind[];
  long: string[];
  choices: number;
};

async function writeChecked(
  out: EntryWriter,
  writtenBy: string,
  { workspace, address, purpose, pageRequestsLeft, files, fileIds, records, history, withTexts, long, choices }: Checked,
): Promise<void> {
  const entries: Manifest["entries"] = [];
  const counts: Partial<Record<Kind, number>> = {};
  async function add(name: string, source: AsyncIterable<Uint8Array>) {
    const hash = createHash("sha256");
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    }
    await out.add(name, measured());
    return { name, size, sha256: hash.digest("hex") };
  }
  /** One kind's entry, a line per record or part of one. */
  async function addRecords(kind: Kind, from: Map<string, { id: string }> | Iterable<{ id: string }> | AsyncIterable<{ id: string }>) {
    async function* lines() {
      counts[kind] = 0;
      const parted = mapped(
        () => (from instanceof Map ? from.values() : from),
        (record) => partsOf(kind, record),
      );
      for await (const parts of parted)
        for (const part of parts) {
          counts[kind]++;
          yield encode(`${JSON.stringify(part)}\n`);
        }
    }
    entries.push(await add(recordsEntry(kind), lines()));
  }

  entries.push(await add(README, single(encode(README_TEXT))));
  for (const kind of ["tables", "fields", "rows"] as const) await addRecords(kind, records[kind]);
  // Before their records, which have their hashes: each is kept at its file's place.
  const hashes = Buffer.alloc(fileIds.size * SHA256_BYTES);
  for await (const file of files) {
    const entry = fileEntry(file.id);
    const [bytes, tap] = withHead(file.bytes);
    const { size, sha256 } = await add(entry, bytes);
    if (size !== file.size) refuse("archive.size", { entry });
    checkImage(entry, file.mediaType, detectImage(tap.head));
    hashes.write(sha256, fileIds.place(file.id) * SHA256_BYTES, "hex");
  }
  const hashOf = (id: string) => hashes.toString("hex", fileIds.place(id) * SHA256_BYTES, (fileIds.place(id) + 1) * SHA256_BYTES);
  await addRecords(
    "files",
    mapped(
      () => records.files,
      (file) => ({ ...file, sha256: hashOf(file.id) }),
    ),
  );
  const texts: { id: string; size: number; sha256: string }[] = [];
  const addText = async (text: string) => {
    const id = `tx${texts.length + 1}`;
    const { size, sha256 } = await add(textEntry(id), encoded(text));
    texts.push({ id, size, sha256 });
  };
  for (const text of long) await addText(text);
  for (const kind of withTexts)
    // `kind` is one of the format's own kinds, and `history` holds a reader for each.
    // nosemgrep
    await each(history[kind](), async ({ long }) => {
      for (const text of long) await addText(text);
    });
  await addRecords("texts", texts);
  for (const kind of SETUP_KINDS) await addRecords(kind, records[kind]);
  for (const kind of LATER_KINDS)
    await addRecords(
      kind,
      mapped(history[kind], ({ record }) => record),
    );
  const left = pageRequestsLeft > 0 ? { pageRequestsLeft } : {};
  const manifest = { format: FORMAT, writtenBy, createdAt: new Date().toISOString(), workspace, address, purpose, counts, choices, ...left, entries };
  await out.add(MANIFEST, encode(`${JSON.stringify(parseRecord(Manifest, manifest, MANIFEST))}\n`));
}

type Fields = ReadonlyMap<string, unknown>;
const NO_FIELDS: Fields = new Map();
const SHA256_BYTES = 32;
const NO_HASH = "0".repeat(2 * SHA256_BYTES);
/** The fields of a list that are still there. */
const present = <T extends { fieldId: string }>(list: T[], fields: Fields) => list.filter((item) => fields.has(item.fieldId));
/** A field a step or a condition names, null once it is gone. */
const named = <T extends { fieldId: string | null }>(list: T[], fields: Fields): T[] =>
  list.map((item) => (item.fieldId !== null && !fields.has(item.fieldId) ? { ...item, fieldId: null } : item));
/** A trigger's config without the fields that are gone, down to none: it then starts for no field. A condition on one stays, met by no row. */
const watching = <C extends SetupRecord<"triggers">["config"]>(config: C, fields: Fields): C =>
  config.kind === "primitive"
    ? {
        ...config,
        fieldIds: config.fieldIds && config.fieldIds.filter((id) => fields.has(id)),
        conditions: config.conditions && named(config.conditions, fields),
        // A priority column that is gone stays one, so the list says so rather than order by age alone.
        take: config.take && { ...config.take, priorityFieldId: fields.has(config.take.priorityFieldId ?? "") ? config.take.priorityFieldId : null },
      }
    : config;
/** What a Job must leave behind, its conditions as `watching` gives them. */
const checking = <D extends SetupRecord<"triggers">["doneWhen"] | HistoryRecord<"jobs">["doneWhen"]>(check: D, fields: Fields): D =>
  check?.rowMeets ? { ...check, rowMeets: named(check.rowMeets, fields) } : check;

/**
 * The secrets with each plugin's address that its tool's record can only show as a template (`shownOf`): whole, so that a tool
 * set back to it, and the plugin's next update, find the one the plugin gave.
 */
function withPluginAddresses(tools: SetupModel["tools"], secrets: SetupModel["secrets"]): SetupModel["secrets"] {
  let last = secrets.reduce((max, { id }) => (ID.secrets.test(id) ? Math.max(max, numberOf(id)) : max), 0);
  const whole = tools.flatMap((tool) => {
    const url = tool.plugin?.upstream?.url;
    const given = secrets.some((s) => s.field === "pluginUrl" && s.toolId === tool.id);
    if (given || url === undefined || splitSecretUrl(url).url === url) return [];
    return [{ id: `s${++last}`, toolId: tool.id, field: "pluginUrl" as const, value: url }];
  });
  return [...secrets, ...whole];
}

/**
 * A record as the archive says it, nothing lost: a tool's address that holds a secret, and its plugin's own, are written as the
 * product shows them, their whole ones being secrets. `raw` has the keys of its kind alone.
 */
function shownOf(kind: Kind, raw: unknown): unknown {
  // An action this version doesn't know is an earlier one, by its name.
  if (kind === "audit") return { ...(raw as HistoryRecord<"audit">), action: Action.parse((raw as HistoryRecord<"audit">).action) };
  if (kind !== "tools") return raw;
  const tool = raw as SetupRecord<"tools">;
  const upstream = tool.plugin?.upstream;
  return {
    ...tool,
    ...(tool.kind === "http" ? { url: splitSecretUrl(tool.url).url } : {}),
    plugin: upstream?.url === undefined ? tool.plugin : { ...tool.plugin, upstream: { ...upstream, url: splitSecretUrl(upstream.url).url } },
  };
}

/** A workflow's definition, a field its steps name null once it is gone. */
const defWith = <D extends SetupRecord<"workflows">["def"]>(def: D, fields: Fields): D => ({
  ...def,
  steps: def.steps.map((step) => {
    if (step.type === "wait") return step.waitFor === "time" ? step : { ...step, filters: named(step.filters, fields) };
    if (step.type !== "data") return step;
    return step.action === "find-rows" ? { ...step, filters: named(step.filters, fields) } : { ...step, inputs: named(step.inputs, fields) };
  }),
});

/**
 * What no install can run with, made to fit: a record without the `fields` an edit since took from its table, or what the
 * database can't store. Whatever else the product stores is written as it is. `record` is as its caller gave it, not parsed yet, but for its keys.
 */
const REPAIRS: { [K in SetupKind | LaterKind]?: (record: RecordOf<K>, fields: Fields) => RecordOf<K> } = {
  // Of an address's secrets as they are decoded, which only mask what a server sends back, one may hold what no text can.
  secrets: (secret) =>
    secret.field === "url" ? { ...secret, value: { ...secret.value, secrets: [...new Set(secret.value.secrets)].filter(storable) } } : secret,
  plugins: (plugin, fields) => ({ ...plugin, created: { ...plugin.created, fields: present(plugin.created.fields, fields) } }),
  pluginTables: (table, fields) => ({ ...table, fields: present(table.fields, fields) }),
  triggers: (trigger, fields) => {
    const upstream = trigger.plugin?.upstream;
    return {
      ...trigger,
      config: watching(trigger.config, fields),
      doneWhen: checking(trigger.doneWhen, fields),
      plugin: upstream
        ? {
            ...trigger.plugin!,
            upstream: {
              ...upstream,
              ...(upstream.config ? { config: watching(upstream.config, fields) } : {}),
              ...(upstream.doneWhen ? { doneWhen: checking(upstream.doneWhen, fields) } : {}),
            },
          }
        : trigger.plugin,
    };
  },
  changes: (change, fields) => ({ ...change, changedFieldIds: change.changedFieldIds.filter((id) => fields.has(id)) }),
  workflows: (workflow, fields) => ({ ...workflow, def: defWith(workflow.def, fields) }),
  jobs: (job, fields) => ({
    ...job,
    def: job.def && defWith(job.def, fields),
    doneWhen: checking(job.doneWhen, fields),
    // One a later version took from the agents gives nothing in a Job made before (`rightsOf`).
    agent: job.agent && { ...job.agent, bundles: job.agent.bundles && job.agent.bundles.filter((bundle) => BUNDLES.includes(bundle)) },
  }),
  versions: (version, fields) => ({ ...version, def: defWith(version.def, fields) }),
  audit: (row) => ({ ...row, details: fitDetails(row.details) }),
  widgets: (widget, fields) => {
    if (widget.type === "number" || widget.type === "chart") {
      const kept = (id: string | null) => (id !== null && fields.has(id) ? id : null);
      const filters = widget.filters.map((f) => ({ ...f, fieldId: kept(f.fieldId) }));
      const measure = "fieldId" in widget.measure ? { ...widget.measure, fieldId: kept(widget.measure.fieldId) } : widget.measure;
      if (widget.type === "number") return { ...widget, filters, measure };
      const groupBy = "fieldId" in widget.groupBy ? { ...widget.groupBy, fieldId: kept(widget.groupBy.fieldId) } : widget.groupBy;
      return { ...widget, filters, measure, groupBy };
    }
    if (widget.type !== "grid" && widget.type !== "table") return widget;
    const fieldIds = widget.fieldIds.filter((id) => fields.has(id));
    if (widget.type === "grid")
      return { ...widget, fieldIds, coverFieldId: widget.coverFieldId && fields.has(widget.coverFieldId) ? widget.coverFieldId : null };
    return { ...widget, fieldIds, sort: widget.sort && fields.has(widget.sort.fieldId) ? widget.sort : null };
  },
};

/**
 * Gives a name of its own to each of a group whose name another one before it has, as the database compares them: PGlite
 * keeps apart some (`Ⓐ` and `ⓐ`) that PostgreSQL, and every reader, takes for the same. Gives those it changed.
 */
function tellApart<R extends { name: string }>(records: Iterable<R>, groupOf: (record: R) => string | undefined): { before: R; after: R }[] {
  const groups = new Map<string | undefined, Set<string>>();
  const changed = [];
  for (const record of records) {
    const group = groupOf(record);
    const taken = groups.get(group) ?? new Set();
    groups.set(group, taken);
    const name = unusedName(record.name, taken);
    if (name !== record.name) changed.push({ before: { ...record }, after: Object.assign(record, { name }) });
    taken.add(databaseLower(name));
  }
  return changed;
}

/** A stream's records as `read` makes them, counted and hashed on each pass over them: one that doesn't give what the first gave throws at its end. */
function steady<T extends { id: string }>(
  kind: Kind,
  records: Iterable<unknown> | AsyncIterable<unknown>,
  read: (raw: unknown, first: boolean) => T,
): AsyncIterable<T> {
  let first: string | undefined;
  return {
    async *[Symbol.asyncIterator]() {
      const hash = createHash("sha256");
      let count = 0;
      yield* mapped(
        () => records,
        (raw) => {
          const record = read(raw, first === undefined);
          count++;
          for (const part of partsOf(kind, record)) hash.update(`${JSON.stringify(part)}\n`);
          return record;
        },
      );
      const given = `${count} ${hash.digest("hex")}`;
      first ??= given;
      if (given !== first) throw new Error(`The archive's ${kind} changed while it was written: a second pass over them gave other records than the first`);
    },
  };
}

/** Stops on a generator before anything is written: it gives its records once, so they would be checked and none written. */
function readAgain(stream: Iterable<unknown> | AsyncIterable<unknown> | undefined) {
  // A well-known symbol, not data: whether the stream is a generator.
  // nosemgrep
  if (stream && Symbol.asyncIterator in stream && (stream[Symbol.asyncIterator]() as unknown) === stream)
    throw new TypeError("The archive's writer reads this stream more than once");
}

/** A record made of the keys its kind has, then the same repaired: an id its lists hold twice is there once. */
function madeOf(kind: Kind, schema: z.ZodType, raw: unknown, fields: Fields): [before: object, made: object] {
  const picked = () => shownOf(kind, pick(schema, raw)) as object;
  const [before, record] = [picked(), picked()];
  dropRepeats(kind, record);
  // What a row of the Audit kept that has no place any more goes with its key, which is said as any other.
  if (kind === "audit") Object.assign(before, { details: (raw as HistoryRecord<"audit">).details });
  // `kind` is one of the format's own kinds, and REPAIRS a constant table of them.
  // nosemgrep
  return [before, (REPAIRS[kind as SetupKind | LaterKind] as ((record: unknown, fields: Fields) => object) | undefined)?.(record, fields) ?? record];
}

/** A record of a kind after the setup as it is written: marks that name nothing left as text (`marked`), then its long texts taken apart, the first after `before` others. */
function finished(kind: LaterKind, made: { id: string }, before: number, has: Has) {
  // Only the history's texts name things by marks.
  const marked = isHistory(kind) ? unmarked(made, has) : made;
  const long: string[] = [];
  const apart = takenApart(kind, marked, (text) => `tx${before + long.push(text)}`);
  return { record: parseRecord(LATER[kind] as z.ZodType<{ id: string }>, apart, made.id), long, marked };
}

/** A record whose texts too long for it are given to `take`, whose ids it names in their places (`LONG`): what stays is within a record's ceiling. */
function takenApart(kind: Kind, record: { id: string }, take: (text: string) => string): { id: string } {
  // The product stores a text whole: a place that already names a text of an archive names none this one has.
  for (const { at, of, key } of longTexts(kind, record))
    if (typeof of[key] === "object" && of[key] !== null && "textId" in of[key]) refuse("archive.record", { record: record.id, at });
  const places = [...longTexts(kind, record)].filter(({ at, of, key }) => LONG[kind]![at]!.apart && typeof of[key] === "string");
  /** Those taken, by their places: the longest go first, and are named in the order of their places all the same. */
  const taken = new Map<number, string>();
  // Below `MAX_INLINE` only where a record has many.
  for (let most = MAX_INLINE; places.length > 0 && (most === MAX_INLINE || heldCharacters(kind, record) > MAX_RECORD_CHARACTERS) && most >= 100; most /= 10)
    for (const [i, { at, of, key }] of places.entries()) {
      const text = of[key];
      if (typeof text !== "string" || text.length <= most) continue;
      const { max = Infinity, json } = LONG[kind]![at]!;
      if (text.length > max) refuse("archive.limit", { record: record.id, at, max });
      if (!storable(text) || (json && !isJson(text, json === "object"))) refuse("archive.record", { record: record.id, at });
      taken.set(i, text);
      // As long as any id.
      of[key] = { textId: "tx000000000000" };
    }
  for (const [i, { of, key }] of places.entries()) {
    const text = taken.get(i);
    if (text !== undefined) of[key] = { textId: take(text) };
  }
  return record;
}
/** How many lines a record is, refused past what one may hold. */
function linesOf(kind: Kind, record: { id: string }): number {
  let values = 0;
  let lines = 0;
  for (const part of partsOf(kind, record)) {
    lines++;
    values += valuesOf(part);
  }
  if (values > MAX_RECORD_VALUES) refuse("archive.tooManyValues", { record: record.id, max: MAX_RECORD_VALUES });
  if (heldCharacters(kind, record) > MAX_RECORD_CHARACTERS) refuse("archive.recordTooLarge", { record: record.id, max: MAX_RECORD_CHARACTERS });
  return lines;
}

type Held = { [K in HeldSetupKind]: Map<string, SetupRecord<K>> };

async function bytesOfFile({ bytes }: ArchiveFile): Promise<Uint8Array> {
  const chunks = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return Buffer.concat(chunks);
}
/** A text's bytes, a piece at a time. */
async function* encoded(text: string) {
  for (const piece of pieces(text)) yield encode(piece);
}
const encode = (text: string) => new TextEncoder().encode(text);
async function* single(bytes: Uint8Array) {
  yield bytes;
}
