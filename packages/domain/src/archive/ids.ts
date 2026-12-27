import { oneLine } from "../text.ts";
import { type Kind, kindOf, refuse } from "./format.ts";

/**
 * Every place of a record that holds an archive id, and the kind of record it names: the reader checks what records name
 * through this table, and a test walks the schemas for a place that is missing here. `[]`: each item of a list. Not here,
 * as only the archive's fields say what they hold: a row's or a change's cells (`checkCells`), and a page's code (`idsInCode`).
 */
export const IDS: Record<Kind, Record<string, Kind>> = {
  tables: { ownerId: "people", parentFieldId: "fields" },
  fields: { ownerId: "people", tableId: "tables", referencesTableId: "tables" },
  rows: { ownerId: "people", tableId: "tables" },
  files: { ownerId: "people" },
  texts: {},
  people: {},
  invitations: { inviterId: "people" },
  runners: {},
  harnesses: { ownerId: "people", runnerId: "runners" },
  marketplaces: { ownerId: "people" },
  plugins: {
    ownerId: "people",
    marketplaceId: "marketplaces",
    autoUpdateById: "people",
    "created.tables[].tableId": "tables",
    "created.fields[].fieldId": "fields",
    "created.agents[].agentId": "agents",
    "created.triggers[].triggerId": "triggers",
    "created.tools[].toolId": "tools",
    "entry.manifest.textId": "texts",
    "files[].fileId": "files",
    "native.files[].fileId": "files",
  },
  pluginTables: { pluginId: "plugins", tableId: "tables", "fields[].fieldId": "fields" },
  tools: { ownerId: "people", runnerId: "runners", signedInById: "people", connectedById: "people", "plugin.pluginId": "plugins" },
  skills: { ownerId: "people", pluginId: "plugins", "requiredToolIds[]": "tools", "files[].fileId": "files", "upstream[].fileId": "files" },
  agents: {
    ownerId: "people",
    "dataTables[]": "tables",
    "skillPackageIds[]": "skills",
    "toolIds[]": "tools",
    "consults[]": "agents",
    harnessId: "harnesses",
    "modelRule.harnessIds[]": "harnesses",
    "escalations[]": "people",
    "nativePluginIds[]": "plugins",
    "plugin.pluginId": "plugins",
    "plugin.upstream.dataTables[]": "tables",
    "plugin.upstream.skillPackageIds[]": "skills",
    "plugin.upstream.toolIds[]": "tools",
    "plugin.upstream.consults[]": "agents",
  },
  triggers: {
    ownerId: "people",
    agentId: "agents",
    "config.tableId": "tables",
    "config.fieldIds[]": "fields",
    "config.conditions[].fieldId": "fields",
    "config.toolId": "tools",
    "doneWhen.wroteIn.tableId": "tables",
    "doneWhen.rowMeets[].fieldId": "fields",
    changedById: "people",
    "plugin.pluginId": "plugins",
    "plugin.upstream.config.tableId": "tables",
    "plugin.upstream.config.fieldIds[]": "fields",
    "plugin.upstream.config.conditions[].fieldId": "fields",
    "plugin.upstream.config.toolId": "tools",
    "plugin.upstream.doneWhen.wroteIn.tableId": "tables",
    "plugin.upstream.doneWhen.rowMeets[].fieldId": "fields",
  },
  items: { triggerId: "triggers" },
  changes: {
    ownerId: "people",
    tableId: "tables",
    rowId: "rows",
    "changedFieldIds[]": "fields",
    personId: "people",
    agentId: "agents",
    "waitingTriggerIds[]": "triggers",
  },
  workflows: {
    ownerId: "people",
    savedById: "people",
    "def.trigger.field.agentId": "agents",
    "def.steps[].agentId": "agents",
    "def.steps[].toolId": "tools",
    "def.steps[].tableId": "tables",
    "def.steps[].inputs[].fieldId": "fields",
    "def.steps[].filters[].fieldId": "fields",
    "schedule.ownerId": "people",
  },
  pages: {
    "approvals[].powers.deleteTables[]": "tables",
    "approvals[].powers.deleteRows[]": "tables",
    "approvals[].powers.changeTables[]": "tables",
    "approvals[].powers.addRows[]": "tables",
    "approvals[].powers.changeRows[]": "tables",
    "approvals[].powers.startAgents[]": "triggers",
    "approvals[].powers.startWorkflows[]": "workflows",
    "approvals[].powers.switchTriggers.triggers[]": "triggers",
    "approvals[].powers.switchTriggers.agents[]": "agents",
    "approvals[].powers.askApproval.to[]": "people",
    "approvals[].powers.askApproval.changes.addRows[]": "tables",
    "approvals[].powers.askApproval.changes.changeRows[]": "tables",
    "approvals[].powers.askApproval.changes.deleteRows[]": "tables",
    "approvals[].powers.read[]": "tables",
    "approvals[].agentId": "agents",
    "approvals[].approvedById": "people",
  },
  memories: { ownerId: "people", tableId: "tables", agentId: "agents", "writtenBy.agentId": "agents" },
  settings: { releaseNotesById: "people" },
  budgets: { agentId: "agents", triggerId: "triggers", setById: "people" },
  prices: { harnessId: "harnesses", setById: "people" },
  decisions: { agentId: "agents", toolId: "tools" },
  secrets: { harnessId: "harnesses", toolId: "tools", triggerId: "triggers" },
};

const PATHS = Object.fromEntries(
  Object.entries(IDS).map(([kind, places]) => [kind, Object.entries(places).map(([at, to]) => ({ at, to, steps: at.split(".") }))]),
) as Record<Kind, { at: string; to: Kind; steps: string[] }[]>;

/** What `value` holds at a place of the table: nothing where it is null, left out, or not a list (`"all"`). */
function valuesAt(value: unknown, [step, ...rest]: string[]): unknown[] {
  if (step === undefined) return value === null || value === undefined ? [] : [value];
  if (typeof value !== "object" || value === null) return [];
  const list = step.endsWith("[]");
  const next = (value as Record<string, unknown>)[list ? step.slice(0, -2) : step];
  if (!list) return valuesAt(next, rest);
  return Array.isArray(next) ? next.flatMap((item) => valuesAt(item, rest)) : [];
}

/** Whether the archive has a record of this kind and id. */
export type Has = (kind: Kind, id: string) => boolean;

/** Refuses the first id of a parsed record that names nothing. */
export function checkIds(kind: Kind, record: { id: string }, has: Has): void {
  for (const { at, to, steps } of PATHS[kind]) {
    for (const id of valuesAt(record, steps) as string[]) {
      if (has(to, id)) continue;
      if (to === "tables") refuse("archive.noTable", { record: record.id, id });
      refuse("archive.noRecord", { record: record.id, at, id });
    }
  }
}

/** Of a list of objects, the key that tells its items apart: an id, or a file's path. */
const KEYED: Partial<Record<Kind, string[]>> = {
  plugins: [
    "created.tables[].tableId",
    "created.fields[].fieldId",
    "created.agents[].agentId",
    "created.triggers[].triggerId",
    "created.tools[].toolId",
    "files[].path",
    "native.files[].path",
  ],
  pluginTables: ["fields[].fieldId"],
  skills: ["files[].path", "upstream[].path"],
};
/** Every list that holds an id, or a file's path, once: the lists of ids of `IDS`, and those of `KEYED`. Not a cell's files, which the product keeps as given. */
export const DISTINCT = Object.fromEntries(
  Object.entries(IDS).map(([kind, places]) => [kind, [...Object.keys(places).filter((at) => at.endsWith("[]")), ...(KEYED[kind as Kind] ?? [])]]),
) as Record<Kind, string[]>;

/** Each list of a record that holds an id or a path once, with its place and what tells its items apart: null for what is gone. */
function* distinctOf(kind: Kind, record: unknown): Generator<{ at: string; list: unknown[]; keyOf: (item: unknown) => string | null }> {
  for (const at of DISTINCT[kind]) {
    const end = at.lastIndexOf("[]");
    const key = at.slice(end + 3);
    const keyOf = (item: unknown) => (key === "" ? item : (item as Record<string, unknown>)[key]) as string | null;
    for (const list of valuesAt(record, at.slice(0, end).split("."))) if (Array.isArray(list)) yield { at, list, keyOf };
  }
}

/** Refuses the first id, or file's path, that a list of a parsed record holds twice. */
export function checkRepeats(kind: Kind, record: { id: string }): void {
  for (const { at, list, keyOf } of distinctOf(kind, record)) {
    const seen = new Set<string>();
    for (const item of list) {
      const id = keyOf(item);
      if (id !== null && seen.has(id)) refuse("archive.repeated", { record: record.id, at, id: oneLine(id) });
      if (id !== null) seen.add(id);
    }
  }
}

/** Drops each repeat of an id from the lists of a record, which it changes: the product's own lists may hold one twice. Two files at one path stay, to be refused. */
export function dropRepeats(kind: Kind, record: unknown): void {
  for (const { at, list, keyOf } of distinctOf(kind, record)) {
    if (at.endsWith(".path")) continue;
    const seen = new Set<string | null>();
    const kept = list.filter((item) => keyOf(item) === null || (!seen.has(keyOf(item)) && seen.add(keyOf(item))));
    for (const [i, item] of kept.entries()) list[i] = item;
    list.length = kept.length;
  }
}

const IN_CODE = /\{\{dispand:([a-z]{1,2}[1-9]\d{0,11})\}\}/g;
/** How a page's code names a thing of the workspace, in place of its database id: the code calls tables and fields by their ids. */
export const inCode = (id: string) => `{{dispand:${id}}}`;
/** `code`, its marks that name nothing left as text: any page may hold what looks like one. */
export const withoutMarks = (code: string, has: Has) =>
  code.replaceAll(IN_CODE, (mark, id: string) => {
    const kind = kindOf(id);
    return kind && has(kind, id) ? mark : `dispand:${id}`;
  });
/** The ids a page's code names, with the kind each is of. */
export const idsInCode = (code: string) => [...code.matchAll(IN_CODE)].map(([, id]) => ({ id: id!, kind: kindOf(id) }));
