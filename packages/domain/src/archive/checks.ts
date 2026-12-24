import { type Cell, databaseLower, MAX_FIELDS, parseCellText } from "../data/fields.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { inputRefusal } from "../rpc/context.ts";
import { PackageError, readSkill } from "../skills/package.ts";
import { oneLine } from "../text.ts";
import { originOf, splitSecretUrl } from "../tools/store.ts";
import {
  type ArchiveField,
  type ArchiveTable,
  type Attempt,
  cellIssue,
  checkCells,
  checkFiles,
  type Kind,
  kindOf,
  refuse,
  type RowCells,
  type SetupKind,
} from "./format.ts";
import { checkIds, checkRepeats, type Has, idsInCode } from "./ids.ts";
import type { Known } from "./known.ts";
import { digest, numberOf, Pairs, Seen } from "./numbers.ts";
import { COUNTS, PRODUCT } from "./product.ts";
import type { SetupRecord } from "./setup.ts";

/** The ids of one kind's records, as numbers. */
export class Ids {
  #numbers = new Pairs();
  constructor(readonly kind: Kind) {}
  /** Refuses an id given before. `value` is kept with it. One of another kind is the schema's to refuse. */
  add(id: string, value = 0): void {
    if (kindOf(id) !== this.kind) return;
    const number = numberOf(id);
    if (this.#numbers.get(number) !== undefined) refuse("archive.twice", { record: id });
    this.#numbers.add(number, value);
  }
  get(id: string): number | undefined {
    return this.#numbers.get(numberOf(id));
  }
}
/** The table of a row, by its id: a `Map`, or the reader's own. */
export type TableOfRow = { get(id: string): string | undefined };

/** What tables, fields and files name, and the limits of a table's fields. The writer checks them too: an archive no install reads is of no use. */
export function checkData({ tables, fields, files }: Data, has: Has, attempt: Attempt) {
  for (const file of files.values()) attempt(() => checkIds("files", file, has));
  // A parent that isn't there is said below, with every other way a table can't be nested.
  for (const table of tables.values()) attempt(() => checkIds("tables", { ...table, parentFieldId: null } as ArchiveTable, has));
  checkTables(tables, fields, has, attempt);
}
type Data = { tables: Map<string, ArchiveTable>; fields: Map<string, ArchiveField>; files: Map<string, { id: string }> };

function checkTables(tables: Map<string, ArchiveTable>, fields: Map<string, ArchiveField>, has: Has, attempt: Attempt) {
  const ofTable = new Map([...tables.keys()].map((id) => [id, { names: new Set<string>(), positions: new Set<number>(), count: 0 }]));
  for (const field of fields.values()) {
    const record = field.id;
    const taken = ofTable.get(field.tableId);
    attempt(() => checkIds("fields", field, has));
    if (!taken) continue;
    // Said once per table, at the first field past the limit.
    if (++taken.count > MAX_FIELDS) {
      if (taken.count === MAX_FIELDS + 1) attempt(() => refuse("archive.fieldLimit", { record: field.tableId, max: MAX_FIELDS }));
      continue;
    }
    const name = databaseLower(field.name);
    if (taken.names.has(name)) attempt(() => refuse("archive.nameTwice", { record, table: tables.get(field.tableId)!.name, name: field.name }));
    if (taken.positions.has(field.position)) attempt(() => refuse("archive.positionTwice", { record, position: field.position }));
    taken.names.add(name);
    taken.positions.add(field.position);
  }
  // Different positions, each under the count: every one from 0 on, so a table has a first field.
  for (const { id: record, tableId, position } of fields.values()) {
    const last = (ofTable.get(tableId)?.count ?? Infinity) - 1;
    if (position > last) attempt(() => refuse("archive.position", { record, position, last }));
  }
  for (const table of tables.values()) {
    if (ofTable.get(table.id)!.count === 0) attempt(() => refuse("archive.noFields", { record: table.id }));
    if (table.parentFieldId === null) continue;
    const parent = fields.get(table.parentFieldId);
    const nests = table.primitive && parent?.tableId === table.id && parent.type === "reference" && parent.referencesTableId !== table.id;
    if (!nests) attempt(() => refuse("archive.parent", { record: table.id }));
  }
}

/** Keeps in `pluginOf` which plugin each of a plugin's tables is of, and checks that it is of one at most. A table that isn't there is `checkIds`' to say. */
export function ownTables(plugin: SetupRecord<"plugins">, tables: Map<string, ArchiveTable>, pluginOf: Map<string, string>): void {
  for (const { tableId } of plugin.tables) {
    if (!tables.has(tableId)) continue;
    if ((pluginOf.get(tableId) ?? plugin.id) !== plugin.id) refuse("archive.oneOnly", { record: plugin.id, at: "tables[].tableId" });
    pluginOf.set(tableId, plugin.id);
  }
}

/** Checks that a table has its name alone among the tables of its plugin, or of none: the database's unique key. */
export function checkTableNames(tables: Map<string, ArchiveTable>, pluginOf: Map<string, string>, attempt: Attempt) {
  const taken = new Set<string>();
  for (const { id, name } of tables.values()) {
    const key = JSON.stringify([pluginOf.get(id), databaseLower(name)]);
    if (taken.has(key)) attempt(() => refuse("archive.oneOnly", { record: id, at: "name" }));
    taken.add(key);
  }
}

/** Checks that each reference cell names a row of the table its field refers to. */
export function checkReferences(row: RowCells, fields: Map<string, ArchiveField>, tableOfRow: TableOfRow): void {
  for (const [fieldId, cell] of Object.entries(row.cells)) {
    const field = fields.get(fieldId)!;
    if (field.type !== "reference" || typeof cell !== "string") continue;
    const table = tableOfRow.get(cell);
    if (table === undefined) refuse("archive.noRow", { record: row.id, field: field.name, id: cell });
    if (table !== field.referencesTableId) refuse("archive.otherTable", { record: row.id, field: field.name, id: cell });
  }
}

/** Checks a change's cells, before and after, as its row's. */
export function checkChange(
  { id, tableId, before, after }: SetupRecord<"changes">,
  fields: Map<string, ArchiveField>,
  files: Map<string, unknown>,
  tableOfFile: Map<string, string>,
  tableOfRow: TableOfRow,
): void {
  for (const cells of [before, after]) {
    checkCells({ id, tableId, cells }, fields);
    checkFiles({ id, tableId, cells }, fields, files, tableOfFile);
    checkReferences({ id, tableId, cells }, fields, tableOfRow);
  }
}

/**
 * A change with its cells as its table's fields are now, which an edit since it was made left as they were: none of a field
 * that is gone, each other converted as the edit converted its row's (`convertCells`), or null when it no longer fits or
 * names a row or files that are gone.
 */
export function fitChange(
  change: SetupRecord<"changes">,
  fields: Map<string, ArchiveField>,
  files: Map<string, unknown>,
  tableOfRow: Map<string, string>,
): SetupRecord<"changes"> {
  const fit = (field: ArchiveField, value: Cell): Cell => {
    if (field.type === "attachment" && Array.isArray(value)) {
      const kept = value.filter((id) => files.has(id));
      return kept.length === value.length ? value : kept.length > 0 ? kept : null;
    }
    if (field.type === "reference") return typeof value === "string" && tableOfRow.get(value) === field.referencesTableId ? value : null;
    if (!cellIssue(field, value)) return value;
    // Of what it was, only its text is known: as a retype reads it.
    const parsed = value === null || Array.isArray(value) ? undefined : parseCellText(field, String(value));
    return parsed?.ok ? parsed.value : null;
  };
  const cells = (values: Record<string, Cell>) =>
    Object.fromEntries(
      Object.entries(values).flatMap(([id, value]) => {
        const field = fields.get(id);
        return field?.tableId === change.tableId ? [[id, fit(field, value)]] : [];
      }),
    );
  return { ...change, before: cells(change.before), after: cells(change.after) };
}

/** What a workspace has one of, by what says so in the problem: the database's unique keys, and what an import finds a record by. Null: not held to it. */
const ONE: { [K in SetupKind]?: Record<string, (record: SetupRecord<K>) => unknown[] | null> } = {
  people: { email: (p) => [p.email] },
  invitations: { email: (i) => [i.email] },
  marketplaces: { url: (m) => [m.url] },
  plugins: { name: (p) => (p.source === "generated" ? [p.name] : null), entryName: (p) => (p.source === "generated" ? null : [p.marketplaceId, p.entryName]) },
  tools: { name: (t) => [t.plugin?.pluginId, databaseLower(t.name)] },
  skills: { name: (s) => [s.name], builtIn: (s) => (s.builtIn ? [] : null) },
  agents: { builtIn: (a) => (a.builtIn ? [] : null) },
  items: { key: (i) => [i.triggerId, i.key] },
  memories: { path: (m) => [m.tableId, m.agentId, m.path] },
  budgets: { kind: (b) => [b.kind, b.agentId, b.triggerId] },
  prices: { model: (p) => [p.harnessId, p.model] },
  decisions: { action: (d) => [d.agentId, d.toolId, d.action] },
  secrets: {
    field: (s) => [s.field, "harnessId" in s ? s.harnessId : "toolId" in s ? s.toolId : s.triggerId, s.field === "header" ? s.name : null],
    webhookUrlHash: (s) => (s.field === "webhookUrlHash" ? [s.value] : null),
  },
};

/** A secret is of a record that has such a one, and of the address it was kept for: it goes to no other. */
function checkSecret(secret: SetupRecord<"secrets">, known: Known) {
  const { id: record, field } = secret;
  const missing = (id: string) => refuse("archive.secretField", { record, id, field });
  if ("harnessId" in secret) {
    const harness = known.harnesses.get(secret.harnessId)!;
    if (harness.kind === "claude-code" || harness.kind === "codex") return missing(secret.harnessId);
    if (secret.field === "baseUrl" && digest(withoutCredentials(secret.value)) !== harness.address)
      refuse("archive.secretOrigin", { record, id: secret.harnessId });
  } else if ("triggerId" in secret) {
    const trigger = known.triggers.get(secret.triggerId)!;
    if (trigger.kind !== "webhook" || (field === "signingSecret" && !trigger.signed)) missing(secret.triggerId);
  } else {
    const tool = known.tools.get(secret.toolId)!;
    if (tool.auth === null || (field === "oauth" && tool.auth !== "oauth") || (field === "pluginUrl" && tool.plugin === null)) return missing(secret.toolId);
    // Its plugin's address may be anywhere, and must be the one its record shows.
    if (secret.field === "pluginUrl" && digest(splitSecretUrl(secret.value).url) !== tool.plugin) refuse("archive.secretOrigin", { record, id: secret.toolId });
    const origin = secret.field === "header" ? secret.origin : secret.field === "url" ? originOf(secret.value.url) : undefined;
    if (origin !== undefined && digest(origin) !== tool.origin) refuse("archive.secretOrigin", { record, id: secret.toolId });
  }
}

/** Checks a record against what the product takes (`product.ts`), and that it isn't one more than the product has. `counted`: how many there are so far. */
function checkProduct<K extends SetupKind>(kind: K, record: SetupRecord<K>, known: Known, counted: Map<string, number>): void {
  // What every procedure refuses first: a text the database can't store. How deep it nests is the schemas' to bound.
  const refused = inputRefusal(record);
  if (refused?.key === "validation.unstorable") refuse("archive.record", { record: record.id, at: oneLine(String(refused.values?.field)) });
  const problem = PRODUCT[kind](record, known);
  if (problem?.max !== undefined) refuse("archive.limit", { record: record.id, at: problem.at, max: problem.max });
  if (problem) refuse("archive.record", { record: record.id, at: problem.at });
  const count = COUNTS[kind];
  const of = count?.of(record, known);
  if (!count || !of) return;
  const key = JSON.stringify([kind, of]);
  const now = (counted.get(key) ?? 0) + 1;
  counted.set(key, now);
  // Said once, at the first past the limit.
  if (now === count.max + 1) refuse("archive.limit", { record: record.id, at: count.at, max: count.max });
}

/** What the `SKILL.md` of each skill's folders must say, by the file that holds it, whose text is of one folder alone: read as the files' bytes are. */
export class SkillTexts {
  readonly #folders = new Map<string, { record: string; at: string; folder: string }>();
  add({ id: record, files, upstream }: SetupRecord<"skills">): void {
    for (const [at, list] of [
      ["files", files],
      ["upstream", upstream],
    ] as const)
      for (const { path, fileId } of list) {
        const [folder, name, ...deeper] = path.split("/");
        if (name !== "SKILL.md" || deeper.length > 0) continue;
        const other = this.#folders.get(fileId);
        if (other && other.folder !== folder) refuse("archive.record", { record, at });
        if (!other) this.#folders.set(fileId, { record, at, folder: folder! });
      }
  }
  /** The files to read. */
  ids(): Iterable<string> {
    return this.#folders.keys();
  }
  has(fileId: string): boolean {
    return this.#folders.has(fileId);
  }
  /** Checks a file's text for the folder it is in, as the product does when it stores a package. */
  check(fileId: string, content: Uint8Array): void {
    const { record, at, folder } = this.#folders.get(fileId)!;
    try {
      readSkill(folder, { path: `${folder}/SKILL.md`, content });
    } catch (err) {
      if (!(err instanceof PackageError)) throw err;
      refuse("archive.record", { record, at });
    }
  }
}

/** Checks parsed records of the setup against the rest of the archive and the product: what each names, what there is one of, and what the product takes. */
export function setupChecker(known: Known, has: Has) {
  const taken = new Seen();
  const counted = new Map<string, number>();
  return <K extends SetupKind>(kind: K, record: SetupRecord<K>): void => {
    checkIds(kind, record, has);
    checkRepeats(kind, record);
    for (const [at, valuesOf] of Object.entries(ONE[kind] ?? {}) as [string, (record: SetupRecord<K>) => unknown[] | null][]) {
      const values = valuesOf(record);
      if (values === null) continue;
      if (!taken.add([kind, at, values])) refuse("archive.oneOnly", { record: record.id, at });
    }
    if (kind === "secrets") checkSecret(record as SetupRecord<"secrets">, known);
    if (kind === "pages") {
      for (const { code } of (record as SetupRecord<"pages">).approvals)
        for (const named of idsInCode(code))
          if (!named.kind || !has(named.kind, named.id)) refuse("archive.noRecord", { record: record.id, at: "approvals[].code", id: named.id });
    }
    checkProduct(kind, record, known, counted);
  };
}
