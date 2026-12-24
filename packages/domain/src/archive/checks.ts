import { createHash } from "node:crypto";
import { type Cell, databaseLower, MAX_FIELDS, parseCellText } from "../data/fields.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { originOf } from "../tools/store.ts";
import { type ArchiveField, type ArchiveTable, type Attempt, cellIssue, checkCells, checkFiles, refuse, type RowCells, type SetupKind } from "./format.ts";
import { checkIds, checkRepeats, type Has, idsInCode } from "./ids.ts";
import type { HeldSetupKind, SetupRecord } from "./setup.ts";

/** Refuses an id it was given before. */
export function once() {
  const ids = new Set<string>();
  return (id: string): void => {
    if (ids.has(id)) refuse("archive.twice", { record: id });
    ids.add(id);
  };
}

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

/** Of each table that is a plugin's, that plugin. */
export const pluginOfTables = (plugins: Iterable<SetupRecord<"plugins">>) =>
  new Map([...plugins].flatMap((plugin) => plugin.tables.map((table) => [table.tableId, plugin.id] as const)));

/** Checks that a table is of one plugin at most, and has its name alone among the tables of that plugin, or of none: the database's unique key. */
export function checkTableNames(tables: Map<string, ArchiveTable>, plugins: Map<string, SetupRecord<"plugins">>, attempt: Attempt) {
  const pluginOf = new Map<string, string>();
  for (const plugin of plugins.values())
    for (const { tableId } of plugin.tables) {
      if ((pluginOf.get(tableId) ?? plugin.id) !== plugin.id) attempt(() => refuse("archive.oneOnly", { record: plugin.id, at: "tables[].tableId" }));
      pluginOf.set(tableId, plugin.id);
    }
  const taken = new Set<string>();
  for (const { id, name } of tables.values()) {
    const key = JSON.stringify([pluginOf.get(id), databaseLower(name)]);
    if (taken.has(key)) attempt(() => refuse("archive.oneOnly", { record: id, at: "name" }));
    taken.add(key);
  }
}

/** Checks that each reference cell names a row of the table its field refers to. */
export function checkReferences(row: RowCells, fields: Map<string, ArchiveField>, tableOfRow: Map<string, string>): void {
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
  tableOfRow: Map<string, string>,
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

export type Held = { [K in HeldSetupKind]: Map<string, SetupRecord<K>> };

/** A secret is of a record that has such a one, and of the address it was kept for: it goes to no other. */
function checkSecret(secret: SetupRecord<"secrets">, held: Held) {
  const { id: record, field } = secret;
  const missing = (id: string) => refuse("archive.secretField", { record, id, field });
  if ("harnessId" in secret) {
    const harness = held.harnesses.get(secret.harnessId)!;
    if (!("baseUrl" in harness)) return missing(secret.harnessId);
    if (secret.field === "baseUrl" && withoutCredentials(secret.value) !== harness.baseUrl) refuse("archive.secretOrigin", { record, id: secret.harnessId });
  } else if ("triggerId" in secret) {
    const trigger = held.triggers.get(secret.triggerId)!;
    if (trigger.config.kind !== "webhook" || (field === "signingSecret" && trigger.webhookSignature === null)) missing(secret.triggerId);
  } else {
    const tool = held.tools.get(secret.toolId)!;
    if (tool.kind !== "http" || (field === "oauth" && tool.auth !== "oauth")) return missing(secret.toolId);
    const origin = secret.field === "header" ? secret.origin : secret.field === "url" ? originOf(secret.value.url) : originOf(tool.url);
    if (origin !== originOf(tool.url)) refuse("archive.secretOrigin", { record, id: secret.toolId });
  }
}

/** Checks parsed records of the setup against the rest of the archive: what each names, and what there is one of. */
export function setupChecker(held: Held, has: Has) {
  const taken = new Set<string>();
  return <K extends SetupKind>(kind: K, record: SetupRecord<K>): void => {
    checkIds(kind, record, has);
    checkRepeats(kind, record);
    for (const [at, valuesOf] of Object.entries(ONE[kind] ?? {}) as [string, (record: SetupRecord<K>) => unknown[] | null][]) {
      const values = valuesOf(record);
      if (values === null) continue;
      // A hash of them: a million items' keys are never held.
      const key = createHash("sha256")
        .update(JSON.stringify([kind, at, values]))
        .digest("base64");
      if (taken.has(key)) refuse("archive.oneOnly", { record: record.id, at });
      taken.add(key);
    }
    if (kind === "secrets") checkSecret(record as SetupRecord<"secrets">, held);
    if (kind === "pages") {
      for (const { code } of (record as SetupRecord<"pages">).approvals)
        for (const named of idsInCode(code))
          if (!named.kind || !has(named.kind, named.id)) refuse("archive.noRecord", { record: record.id, at: "approvals[].code", id: named.id });
    }
  };
}
