import { type Kind, kindOf, refuse } from "./format.ts";

/**
 * Every place of a record that holds an archive id, and the kind of record it names: the reader checks what records name
 * through this table, and a test walks the schemas for a place that is missing here. `[]`: each item of a list. Not here,
 * as only the archive's fields say what they hold: a row's or a change's cells (`checkCells`), and a page's code (`idsInCode`).
 */
export const IDS: Record<Kind, Record<string, Kind>> = {
  tables: { parentFieldId: "fields" },
  fields: { tableId: "tables", referencesTableId: "tables" },
  rows: { tableId: "tables" },
  files: {},
  people: {},
  runners: {},
  harnesses: { ownerId: "people", runnerId: "runners" },
  marketplaces: { ownerId: "people" },
  plugins: {
    ownerId: "people",
    marketplaceId: "marketplaces",
    "created.tables[].tableId": "tables",
    "created.fields[].fieldId": "fields",
    "created.agents[].agentId": "agents",
    "created.triggers[].triggerId": "triggers",
    "created.tools[].toolId": "tools",
    "tables[].tableId": "tables",
    "tables[].fields[].fieldId": "fields",
    "files[].fileId": "files",
  },
  tools: { ownerId: "people", runnerId: "runners", "plugin.pluginId": "plugins" },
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
    "config.toolId": "tools",
    changedById: "people",
    "plugin.pluginId": "plugins",
    "plugin.upstream.config.tableId": "tables",
    "plugin.upstream.config.fieldIds[]": "fields",
    "plugin.upstream.config.toolId": "tools",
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
    "approvals[].powers.read[]": "tables",
    "approvals[].agentId": "agents",
    "approvals[].approvedById": "people",
  },
  memories: { ownerId: "people", tableId: "tables", agentId: "agents", "writtenBy.agentId": "agents" },
  settings: {},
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

const IN_CODE = /\{\{dispand:([a-z]{1,2}[1-9]\d{0,14})\}\}/g;
/** How a page's code names a thing of the workspace, in place of its database id: the code calls tables and fields by their ids. */
export const inCode = (id: string) => `{{dispand:${id}}}`;
/** The ids a page's code names, with the kind each is of. */
export const idsInCode = (code: string) => [...code.matchAll(IN_CODE)].map(([, id]) => ({ id: id!, kind: kindOf(id) }));
