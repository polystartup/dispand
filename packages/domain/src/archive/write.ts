import { createHash } from "node:crypto";
import type { EntryWriter } from "./entries.ts";
import {
  type ArchiveModel,
  checkCells,
  checkCount,
  checkFiles,
  checkImage,
  checkParent,
  FieldRecord,
  fileEntry,
  FileRecord,
  FORMAT,
  isHeldSetup,
  type Kind,
  KINDS,
  MANIFEST,
  Manifest,
  MAX_ENTRIES,
  MAX_SETUP_BYTES,
  MAX_TOTAL_BYTES,
  maxBytes,
  parseRecord,
  pick,
  README,
  recordsEntry,
  refuse,
  RowRecord,
  SETUP_KINDS,
  TableRecord,
  withHead,
} from "./format.ts";
import { checkTables } from "./checks.ts";
import type { Has } from "./ids.ts";
import { partsOf } from "./parts.ts";
import { SETUP, type SetupModel } from "./setup.ts";

const README_TEXT = `This is an archive of a Dispand workspace. Load it into an empty workspace of another Dispand install.

IT HOLDS THE WORKSPACE'S SECRETS, readable: model keys, tools' credentials and sign-ins, mailbox passwords. Whoever reads
secrets/secrets.jsonl can use them. Keep the archive encrypted, and never pass on what was taken out of it.

manifest.json               what the archive holds: its format, how many records of each kind, and each entry's size and SHA-256
workspace/tables.jsonl      the tables, one JSON record per line; in any entry, a large one is several, all but its last with "more"
workspace/fields.jsonl      the tables' fields
workspace/rows.jsonl        the tables' rows, with when each was made and last changed, and their cells by field id
workspace/files.jsonl       the files in cells, skills and plugins: name, media type and size
files/                      each file's bytes, under its id in the archive
workspace/people.jsonl      who made what the records say: a name and an e-mail address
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
 * each other before anything is written. That a row's id is its own, that a row a reference names is there, and what the
 * setup's records name, is the caller's to ensure. A secret is written as the caller opened it: the archive is only ever
 * written inside an encrypted container. Throws a `SayError` on what the reader would refuse; what was added by then is no
 * archive.
 */
export async function writeArchive(out: EntryWriter, model: ArchiveModel & Partial<SetupModel>, writtenBy: string): Promise<void> {
  const entries = new Map<string, Manifest["entries"][number]>();
  const counts: Manifest["counts"] = { tables: 0, fields: 0, rows: 0, files: 0 };
  let total = 0;
  let setup = 0;

  async function add(name: string, source: AsyncIterable<Uint8Array>) {
    if (entries.has(name)) refuse("archive.twice", { record: name });
    if (entries.size >= MAX_ENTRIES) refuse("archive.tooManyEntries", { max: MAX_ENTRIES });
    const hash = createHash("sha256");
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        total += chunk.length;
        if (isHeldSetup(name)) setup += chunk.length;
        if (size > maxBytes(name)) refuse("archive.tooLarge", { entry: name, max: maxBytes(name) });
        if (total > MAX_TOTAL_BYTES) refuse("archive.tooLargeInAll", { max: MAX_TOTAL_BYTES });
        if (setup > MAX_SETUP_BYTES) refuse("archive.tooLargeSetup", { max: MAX_SETUP_BYTES });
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
    model.tables.map(({ id, name, primitive, parentFieldId, parentRequired }) =>
      parseRecord(TableRecord, { id, name, primitive, parentFieldId, parentRequired }, id),
    ),
  );
  const fields = byId(
    model.fields.map(({ id, tableId, name, type, choices, position, referencesTableId }) =>
      parseRecord(FieldRecord, { id, tableId, name, type, choices: choices.map((c) => ({ id: c.id, label: c.label })), position, referencesTableId }, id),
    ),
  );
  const files = byId(model.files.map(({ id, name, mediaType, size }) => parseRecord(FileRecord, { id, name, mediaType, size, entry: fileEntry(id) }, id)));
  const found: Partial<Record<Kind, Map<string, unknown>>> = { tables, fields, files };
  const has: Has = (kind, id) => !!found[kind]?.has(id);
  checkTables(tables, fields, has, (check) => check());

  await add(README, once(encode(README_TEXT)));
  await addRecords("tables", tables.values());
  await addRecords("fields", fields.values());
  const tableOfFile = new Map<string, string>();
  async function* rows() {
    for await (const { id, tableId, createdAt, updatedAt, cells } of model.rows) {
      const row = parseRecord(RowRecord, { id, tableId, createdAt, updatedAt, cells }, id);
      const table = tables.get(row.tableId) ?? refuse("archive.noTable", { record: row.id, id: row.tableId });
      checkCells(row, fields);
      checkFiles(row, fields, files, tableOfFile);
      checkParent(row, table, fields);
      yield row;
    }
  }
  await addRecords("rows", rows());
  await addRecords("files", files.values());
  for (const file of model.files) {
    const entry = fileEntry(file.id);
    const [bytes, tap] = withHead(file.bytes);
    if ((await add(entry, bytes)) !== file.size) refuse("archive.size", { entry });
    checkImage(entry, file.mediaType, tap.head);
  }
  for (const kind of SETUP_KINDS) {
    async function* records() {
      for await (const item of model[kind] ?? []) yield parseRecord<{ id: string }>(SETUP[kind], pick(SETUP[kind], item), item.id);
    }
    await addRecords(kind, records());
  }

  const manifest = { format: FORMAT, writtenBy, createdAt: new Date().toISOString(), workspace: model.workspace, counts, entries: [...entries.values()] };
  await out.add(MANIFEST, encode(`${JSON.stringify(parseRecord(Manifest, manifest, MANIFEST))}\n`));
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
async function* once(bytes: Uint8Array) {
  yield bytes;
}
