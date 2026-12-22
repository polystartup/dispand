import { z } from "zod";
import type { ProposalItem } from "../db/schema.ts";
import { AgentFields, agents } from "../agents/procedures.ts";
import { definedConsultMode } from "../agents/consults.ts";
import { definedEscalateMode } from "../agents/escalations.ts";
import { fields, tables } from "../data/tables.ts";
import { english, isMessageKey, type MessageValues } from "../messages/index.ts";
import { type ConsequenceKind, consequencesOf, MAX_BYTES, MAX_ITEMS, MAX_PLUGIN, parseWithRefs } from "../platform/proposals.ts";
import { StorableText } from "../text.ts";
import { catalogEntry } from "../tools/catalog.ts";
import { tools } from "../tools/procedures.ts";
import { INTERACTION } from "../triggers/model.ts";
import { triggers } from "../triggers/procedures.ts";
import { AgentFrontmatter, PrimitiveDefinition, TriggerDefinition } from "./definitions.ts";

// A setup drafted outside a workspace (by the person's AI from the plugin's skill, pasted to Stem
// or sent once they connect): the same definitions a plugin holds (`definitions.ts`), plus the
// business name and the MCP servers its agents use by URL. Everything here is pure: it reads no
// database and fetches nothing, so its checks don't depend on the workspace it lands in.
// `previewDraft` checks a draft and maps it to the items Stem would propose for it,
// in `setupItems`' order, with `{ "$item": n }` where an id goes.

/** An MCP server outside the catalog, as Stem proposes one (`tools_add`): a name, its address, its transport. */
const DraftTool = tools.add["~orpc"].inputSchema!;

/** An agent as a plugin defines it, its prompt a field, with no skills (a draft holds no files). */
const DraftAgent = AgentFrontmatter.omit({ skills: true }).extend({ systemPrompt: AgentFields.shape.systemPrompt }).strict();

const list = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_ITEMS).default([]);

export const SetupDraft = z
  .object({
    /** The business or use case: what Stem's proposal names as its `plugin`. */
    business: StorableText(MAX_PLUGIN).trim().min(1),
    tables: list(PrimitiveDefinition),
    /** Agents name these by name, and catalog entries as `catalog:<id>`. */
    tools: list(DraftTool),
    agents: list(DraftAgent),
    triggers: list(TriggerDefinition),
  })
  .strict();

export type SetupDraft = z.infer<typeof SetupDraft>;
export type DraftAgent = SetupDraft["agents"][number];

/** What to fix in a draft: where, and why, in English for the model that wrote it. */
export type DraftProblem = { path: string; problem: string };

export type DraftPreview =
  | { problems: DraftProblem[] }
  | {
      draft: SetupDraft;
      /** Stem's proposal for it: its `plugin` and its items, in order. */
      plugin: string;
      items: ProposalItem[];
      /** What approving those items would do, by the card's classes (`consequencesOf`), each once. */
      consequences: ConsequenceKind[];
    };

/** The input schema of each tool a draft's items call. */
const INPUTS: Record<string, z.ZodType> = {
  tables_create: tables.create["~orpc"].inputSchema!,
  fields_create: fields.create["~orpc"].inputSchema!,
  tables_set_primitive: tables.setPrimitive["~orpc"].inputSchema!,
  tools_add: DraftTool,
  tools_add_from_catalog: tools.addFromCatalog["~orpc"].inputSchema!,
  agents_create: agents.create["~orpc"].inputSchema!,
  triggers_create: triggers.create["~orpc"].inputSchema!,
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const has = (names: { name: string }[], name: string) => names.some((n) => same(n.name, name));

function zodProblems(error: z.ZodError): DraftProblem[] {
  return error.issues.map((e) => ({
    path: e.path.join(".") || "draft",
    // A refinement's message may be a key: the model reads its English sentence.
    problem: isMessageKey(e.message) ? english(e.message, e.code === "custom" ? (e.params as MessageValues | undefined) : undefined) : e.message,
  }));
}

/** Where a tool an agent names comes from: a catalog entry a proposal can add, or one of the draft's tools. */
function toolProblem(draft: SetupDraft, tool: string): string | null {
  if (tool.startsWith("catalog:")) {
    const entry = catalogEntry(tool.slice("catalog:".length));
    if (!entry) return `“${tool}” isn't an entry of Dispand's catalog: call tools_catalog for their ids`;
    // `tools_add_from_catalog` refuses one: its owner adds it to a runner's config on their machine.
    return entry.kind === "http" ? null : `“${tool}” runs on a person's machine: a setup can't add it`;
  }
  return has(draft.tools, tool) ? null : `“${tool}” is neither one of the draft's tools nor catalog:<id>`;
}

/** Names that don't resolve inside the draft, and what a proposal of it would refuse. */
function draftProblems(draft: SetupDraft): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const add = (path: string, problem: string) => problems.push({ path, problem });
  const unique = (kind: string, items: { name: string }[]) =>
    items.forEach((item, i) => {
      if (items.findIndex((o) => same(o.name, item.name)) < i) add(`${kind}.${i}.name`, `Another of the draft's ${kind} is called “${item.name}”`);
    });
  unique("tables", draft.tables);
  unique("tools", draft.tools);
  unique("agents", draft.agents);
  unique("triggers", draft.triggers);

  const table = (name: string) => draft.tables.find((t) => same(t.name, name));
  draft.tables.forEach((t, i) => {
    const at = `tables.${i}`;
    t.fields.forEach((f, j) => {
      const path = `${at}.fields.${j}`;
      if (t.fields.findIndex((o) => same(o.name, f.name)) < j) add(path, `“${t.name}” has two fields called “${f.name}”`);
      if (same(f.name, "Name")) add(path, "Every table starts with its Name field: leave it out");
      if ((f.type === "reference") !== (f.references !== undefined)) add(path, "A reference field, and only it, names the table it references");
      else if (f.references !== undefined && !table(f.references)) add(path, `“${f.references}” isn't one of the draft's tables`);
      if (f.choices?.length && f.type !== "single-select") add(path, "Only a single select has choices");
    });
    if (!t.parent) return;
    const field = t.fields.find((f) => same(f.name, t.parent!.field));
    if (!t.primitive) add(`${at}.parent`, "Only a primitive table has a parent");
    else if (field?.type !== "reference") add(`${at}.parent`, `Its parent “${t.parent.field}” isn't one of its reference fields`);
    // Its field's own problem (no table named, or none of the draft's) is listed above.
    else if (field.references === undefined || !table(field.references)) return;
    else if (same(field.references, t.name)) add(`${at}.parent`, "A table can't be its own parent");
    else if (!table(field.references)!.primitive) add(`${at}.parent`, `Its parent table “${field.references}” isn't primitive`);
    // `tables_set_primitive` names the parent table, and takes the first field referencing it.
    else if (t.fields.find((f) => f.type === "reference" && f.references !== undefined && same(f.references, field.references!)) !== field)
      add(`${at}.parent`, `Its parent “${field.name}” must be its first field referencing “${field.references}”`);
  });

  const used = new Set<string>();
  draft.agents.forEach((a, i) => {
    const at = `agents.${i}`;
    a.tools.forEach((tool, j) => {
      used.add(tool.toLowerCase());
      const problem = toolProblem(draft, tool);
      if (problem) add(`${at}.tools.${j}`, problem);
    });
    if (Array.isArray(a.tables))
      a.tables.forEach((name, j) => {
        if (!table(name)) add(`${at}.tables.${j}`, `“${name}” isn't one of the draft's tables`);
      });
    a.consults.forEach((c, j) => {
      if (same(c.agent, a.name)) add(`${at}.consults.${j}`, "An agent can't consult itself");
      else if (!has(draft.agents, c.agent)) add(`${at}.consults.${j}`, `“${c.agent}” isn't one of the draft's agents`);
    });
  });

  draft.triggers.forEach((t, i) => {
    const at = `triggers.${i}`;
    if (!has(draft.agents, t.agent)) add(`${at}.agent`, `“${t.agent}” isn't one of the draft's agents`);
    const { config } = t;
    if (config.kind === "primitive") {
      const watched = table(config.table);
      if (same(config.table, INTERACTION)) add(`${at}.config.table`, "Questions and Approvals don't start Jobs");
      else if (!watched) add(`${at}.config.table`, `“${config.table}” isn't one of the draft's tables`);
      else if (!watched.primitive) add(`${at}.config.table`, `“${watched.name}” isn't primitive: no trigger watches it`);
      else
        config.fields?.forEach((name, j) => {
          if (!has(watched.fields, name)) add(`${at}.config.fields.${j}`, `“${name}” isn't a field of “${watched.name}”`);
        });
    }
    if (config.kind === "poll") {
      if (config.catalog !== undefined) {
        const problem = toolProblem(draft, `catalog:${config.catalog}`);
        if (problem) add(`${at}.config.catalog`, problem);
      } else {
        used.add(config.server!.toLowerCase());
        // As `setupItems` has it: a server lists its actions only once added, so its poll comes afterwards.
        add(`${at}.config.server`, "A tool the setup adds by URL lists its actions only once it is added: poll it afterwards");
      }
    }
  });
  draft.tools.forEach((t, i) => {
    // An agent's `catalog:<id>` is always the catalog's entry.
    if (t.name.toLowerCase().startsWith("catalog:")) add(`tools.${i}.name`, "A tool by URL isn't named catalog:…: rename it");
    else if (!used.has(t.name.toLowerCase())) add(`tools.${i}`, `No agent uses “${t.name}”`);
  });
  return problems;
}

type Ref = string | { $item: number };

/**
 * The items Stem would propose for a checked draft, in `setupItems`' order: every table, every
 * field, what makes a table primitive, the tools the agents use, the agents (each after those it
 * consults), then the triggers. `harnessOf` gives each agent's harness.
 */
function draftItems(draft: SetupDraft, harnessOf: (agent: DraftAgent) => string): { items: ProposalItem[] } | { problems: DraftProblem[] } {
  const items: ProposalItem[] = [];
  const ref = (): Ref => ({ $item: items.length });
  const tableOf = new Map<string, Ref>();
  for (const t of draft.tables) {
    tableOf.set(t.name.toLowerCase(), ref());
    items.push({ tool: "tables_create", input: { name: t.name } });
  }
  const tableNamed = (name: string) => tableOf.get(name.toLowerCase())!;
  // By table and field name: either may hold a dot.
  const fieldKey = (table: string, field: string) => JSON.stringify([table.toLowerCase(), field.toLowerCase()]);
  const fieldOf = new Map<string, Ref>();
  for (const t of draft.tables)
    for (const f of t.fields) {
      fieldOf.set(fieldKey(t.name, f.name), ref());
      const input = {
        tableId: tableNamed(t.name),
        name: f.name,
        type: f.type,
        ...(f.choices ? { choices: f.choices } : {}),
        ...(f.references === undefined ? {} : { referencesTableId: tableNamed(f.references) }),
      };
      items.push({ tool: "fields_create", input });
    }
  for (const t of draft.tables) {
    if (!t.primitive && !t.parent) continue;
    const field = t.parent && t.fields.find((f) => same(f.name, t.parent!.field))!;
    const parent = field ? { parent: { tableId: tableNamed(field.references!), required: t.parent!.required } } : {};
    items.push({ tool: "tables_set_primitive", input: { id: tableNamed(t.name), primitive: t.primitive, ...parent } });
  }

  // An agent comes after the ones it consults, so it can name them.
  const pending = [...draft.agents];
  const ordered: DraftAgent[] = [];
  while (pending.length) {
    const ready = pending.find((a) => a.consults.every((c) => !pending.some((o) => o !== a && same(o.name, c.agent))));
    if (!ready) {
      const loop = pending.map((a) => `“${a.name}”`).join(", ");
      return { problems: [{ path: "agents", problem: `${loop} consult each other in a loop: one setup can't make every consult. Leave one out` }] };
    }
    ordered.push(ready);
    pending.splice(pending.indexOf(ready), 1);
  }

  const toolOf = new Map<string, Ref>();
  const pollTools = draft.triggers.flatMap((t) => (t.config.kind === "poll" && t.config.catalog !== undefined ? [`catalog:${t.config.catalog}`] : []));
  for (const name of [...ordered.flatMap((a) => a.tools), ...pollTools]) {
    if (toolOf.has(name.toLowerCase())) continue;
    toolOf.set(name.toLowerCase(), ref());
    if (name.startsWith("catalog:")) items.push({ tool: "tools_add_from_catalog", input: { catalogId: name.slice("catalog:".length) } });
    else {
      const { url, transport, name: toolName } = draft.tools.find((t) => same(t.name, name))!;
      items.push({ tool: "tools_add", input: { name: toolName, url, transport } });
    }
  }

  const agentOf = new Map<string, Ref>();
  for (const a of ordered) {
    agentOf.set(a.name.toLowerCase(), ref());
    const toolIds: Ref[] = [];
    for (const t of a.tools) {
      const tool = toolOf.get(t.toLowerCase())!;
      if (!toolIds.includes(tool)) toolIds.push(tool);
    }
    const consults = a.consults.map((c) => ({ agentId: agentOf.get(c.agent.toLowerCase())! }));
    const input = {
      name: a.name,
      description: a.description,
      harnessId: harnessOf(a),
      systemPrompt: a.systemPrompt,
      ...(a.bundles ? { bundles: a.bundles } : {}),
      ...(a.selfLearning ? { selfLearning: a.selfLearning } : {}),
      dataTables: Array.isArray(a.tables) ? a.tables.map(tableNamed) : "all",
      skillPackageIds: [],
      toolIds,
      consultMode: definedConsultMode(a),
      escalateMode: definedEscalateMode(a),
      preferAgents: a.preferAgents ?? false,
      ...(consults.length ? { consults } : {}),
    };
    items.push({ tool: "agents_create", input });
  }

  for (const t of draft.triggers) {
    let config: Record<string, unknown> = t.config;
    if (t.config.kind === "primitive") {
      const { table, fields: named, ...rest } = t.config;
      config = { ...rest, tableId: tableNamed(table), ...(named ? { fields: named.map((f) => fieldOf.get(fieldKey(table, f))!) } : {}) };
    } else if (t.config.kind === "poll") {
      const { server: _, catalog, ...rest } = t.config;
      config = { ...rest, toolId: toolOf.get(`catalog:${catalog}`.toLowerCase())! };
    }
    const { name, instructions, concurrency, rateCap } = t;
    items.push({ tool: "triggers_create", input: { agentId: agentOf.get(t.agent.toLowerCase())!, name, instructions, concurrency, rateCap, config } });
  }

  // Parsed as each tool takes it, references standing for ids, as a proposal's items are.
  const problems: DraftProblem[] = [];
  for (const [i, item] of items.entries()) {
    const parsed = parseWithRefs(INPUTS[item.tool]!, item.input);
    if ("error" in parsed) problems.push({ path: `item ${i + 1} (${item.tool})`, problem: parsed.error });
    else item.input = parsed.data;
  }
  if (problems.length) return { problems };
  // As `createProposal` refuses them.
  if (!items.length) return { problems: [{ path: "draft", problem: "It makes nothing: draft at least one table, agent or trigger" }] };
  if (items.length > MAX_ITEMS)
    return { problems: [{ path: "draft", problem: `It makes ${items.length} items: a setup makes at most ${MAX_ITEMS}. Split it` }] };
  const bytes = Buffer.byteLength(JSON.stringify(items));
  if (bytes > MAX_BYTES) return { problems: [{ path: "draft", problem: `Its items are ${bytes} bytes as JSON: a setup is at most ${MAX_BYTES}. Shorten it` }] };
  return { items };
}

/**
 * A draft's problems, for the model to fix, or the draft as parsed, the items Stem would propose
 * for it and what approving them would do. A draft is capped as a proposal is: at most 64 KiB as
 * JSON, and its items at most 60 and 64 KiB.
 */
export function previewDraft(input: unknown, harnessOf: (agent: DraftAgent) => string): DraftPreview {
  // An input that doesn't serialize (a cycle, a BigInt) is no draft a model could send.
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(input) ?? "");
  } catch {
    return { problems: [{ path: "draft", problem: "Not JSON" }] };
  }
  if (bytes > MAX_BYTES) return { problems: [{ path: "draft", problem: `It is ${bytes} bytes as JSON: a draft is at most ${MAX_BYTES}. Shorten it` }] };
  const parsed = SetupDraft.safeParse(input);
  if (!parsed.success) return { problems: zodProblems(parsed.error) };
  const draft = parsed.data;
  const problems = draftProblems(draft);
  if (problems.length) return { problems };
  const mapped = draftItems(draft, harnessOf);
  if ("problems" in mapped) return mapped;
  const consequences = [...new Set(consequencesOf(mapped.items).map((c) => c.kind))].filter((k): k is ConsequenceKind => k !== "unclassified");
  return { draft, plugin: draft.business, items: mapped.items, consequences };
}
