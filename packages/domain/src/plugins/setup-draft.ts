import { z } from "zod";
import type { ProposalItem } from "../db/schema.ts";
import { AgentFields, agents } from "../agents/procedures.ts";
import { MAX_AGENT_TABLES } from "../platform/bundles.ts";
import { definedConsultMode } from "../agents/consults.ts";
import { definedEscalateMode } from "../agents/escalations.ts";
import { fields, tables } from "../data/tables.ts";
import { english, isMessageKey, type MessageValues } from "../messages/index.ts";
import { type ConsequenceKind, consequencesOf, MAX_BYTES, MAX_ITEMS, MAX_PLUGIN, parseWithRefs } from "../platform/proposals.ts";
import { StorableText } from "../text.ts";
import { CATALOG, catalogEntry } from "../tools/catalog.ts";
import { tools } from "../tools/procedures.ts";
import { BuildInput } from "../pages/build.ts";
import type { Powers } from "../pages/powers.ts";
import { MAX_PAGES, PageTitle } from "../pages/procedures.ts";
import { INTERACTION } from "../triggers/model.ts";
import { triggers } from "../triggers/procedures.ts";
import { AgentStep, ConditionStep, DataFilter, DataInput, DataStep, LoopStep, ToolStep, Trigger, TriggerField, WorkflowDef } from "../workflows/model.ts";
import { definitionProblem, SaveInput } from "../workflows/procedures.ts";
import { SKILL_NAME } from "../skills/package.ts";
import { AgentFrontmatter, PrimitiveDefinition, TriggerDefinition } from "./definitions.ts";
import { DraftInput as AgentDraftInput } from "./drafts.ts";
import { marketplaces } from "./marketplace-procedures.ts";
import { plugins } from "./procedures.ts";
import { GITHUB_REPO } from "./skills-directory.ts";
import { byFieldIds, checkByIds, fieldNames } from "./trigger-fields.ts";

// A setup drafted outside a workspace (by the person's AI from the plugin's skill, pasted to Stem
// or sent once they connect): the same definitions a plugin holds (`definitions.ts`), plus the
// business name, the MCP servers its agents use by URL, its workflows and its pages. Everything here is pure: it reads no
// database and fetches nothing, so its checks don't depend on the workspace it lands in.
// `previewDraft` checks a draft and maps it to the items Stem would propose for it,
// in `setupItems`' order, with `{ "$item": n }` where an id goes.

/** An MCP server outside the catalog, as Stem proposes one (`tools_add`): a name, its address, its transport. */
const DraftTool = tools.add["~orpc"].inputSchema!;

/** A skill from the community, as the person or their AI names it: its GitHub repository and the skill's name there. */
const CommunitySkill = z
  .object({
    repository: z.string().regex(GITHUB_REPO).describe("The skill's GitHub repository, as owner/repo"),
    skill: z.string().regex(SKILL_NAME).describe("The skill's name in that repository"),
  })
  .strict();

/**
 * An agent as a plugin defines it, its prompt a field, with no skills of its own (a draft holds no files):
 * community skills by repository and name instead, read only once the setup is deployed.
 */
const DraftAgent = AgentFrontmatter.omit({ skills: true })
  .extend({
    systemPrompt: AgentFields.shape.systemPrompt,
    communitySkills: z.array(CommunitySkill).max(20).default([]),
    canWait: z.literal(false).optional().describe("false: its Jobs can't wait before going on"),
  })
  .strict();

const list = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_ITEMS).default([]);

// A workflow as the editor saves it (`WorkflowDef`), with names where its ids go: an agent's, a
// table's, a field's of that table (its Name field too), a tool's or `catalog:<id>`.
const Named = (what: string) => StorableText(100).trim().min(1).describe(what);
const [ButtonField, ChatField] = TriggerField.options;
const [ManualTrigger, ScheduleTrigger] = Trigger.options;
const DraftInput = DataInput.extend({ fieldId: Named("A field of the step's table, by name") });
const DraftFilter = DataFilter.extend({ fieldId: Named("A field of the step's table, by name") });
const [CreateRow, UpdateRow, FindRows] = DataStep.options;
const table = { tableId: Named("One of the draft's tables, by name") };
const agent = { agentId: Named("One of the draft's agents, by name") };
const DraftWorkflowDef = WorkflowDef.extend({
  trigger: z.discriminatedUnion("type", [
    ManualTrigger.extend({ field: z.discriminatedUnion("type", [ButtonField, ChatField.extend(agent)]) }),
    ScheduleTrigger,
  ]),
  steps: z
    .array(
      z.discriminatedUnion("type", [
        AgentStep.extend(agent),
        ConditionStep,
        LoopStep,
        z.discriminatedUnion("action", [
          CreateRow.extend({ ...table, inputs: z.array(DraftInput).max(200) }),
          UpdateRow.extend({ ...table, inputs: z.array(DraftInput).max(200) }),
          FindRows.extend({ ...table, filters: z.array(DraftFilter).max(20) }),
        ]),
        ToolStep.extend({ toolId: Named("One of the draft's tools by name, or catalog:<id>") }),
      ]),
    )
    .max(50),
});
const DraftWorkflow = z
  .object({
    name: SaveInput.shape.name,
    def: DraftWorkflowDef,
    enabled: z.boolean().optional().describe("false: its schedule starts paused, until a person resumes it. Left out, it is on"),
  })
  .strict();

// A page as planned: Stem writes its code once the setup is in, then proposes it alone, as it does its own
// (`pages_build`). Its powers are a page's powers on the draft's tables, by name: never "all", which reaches
// every table of the workspace, and nothing it starts, whose buttons and workflows the draft doesn't place.
const DraftTables = (what: string) => z.array(Named("One of the draft's tables, by name")).min(1).max(MAX_AGENT_TABLES).optional().describe(what);
const DraftPage = z
  .object({
    title: PageTitle.describe("Its name in the sidebar"),
    purpose: StorableText(2000).trim().min(1).describe("What it is for and who uses it, from which Stem writes its code"),
    tables: z.array(Named("One of the draft's tables, by name")).max(MAX_AGENT_TABLES).default([]).describe("The draft's tables it shows"),
    powers: z
      .strictObject({
        read: DraftTables("The tables whose rows it reads"),
        addRows: DraftTables("The tables it adds rows to"),
        changeRows: DraftTables("The tables whose rows it changes"),
        deleteRows: DraftTables("The tables whose rows it deletes, and every table with a reference field to one of them, whose cells it clears"),
        changeTables: DraftTables("The tables it renames and whose fields it adds, changes and deletes"),
        deleteTables: DraftTables("The tables it deletes with all their rows"),
      } satisfies Partial<Record<keyof Powers, z.ZodType>>)
      .default({})
      .describe("What its code may do, each on the tables it needs and no more: a power left out is one it doesn't have"),
  })
  .strict();

/** A draft's notes, and the characters of each, at most. */
export const MAX_NOTES = 100;
export const MAX_NOTE = 300;

export const SetupDraft = z
  .object({
    /** The business or use case: what Stem's proposal names as its `plugin`. */
    business: StorableText(MAX_PLUGIN).trim().min(1),
    tables: list(PrimitiveDefinition),
    /** Agents name these by name, and catalog entries as `catalog:<id>`. */
    tools: list(DraftTool),
    agents: list(DraftAgent),
    triggers: list(TriggerDefinition),
    workflows: list(DraftWorkflow),
    pages: z.array(DraftPage).max(MAX_PAGES).default([]),
    notes: z
      .array(StorableText(MAX_NOTE).trim().min(1))
      .max(MAX_NOTES)
      .optional()
      .describe("What whoever approves it should know or do themselves once it is in, a sentence each: shown on its approval card"),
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
      /**
       * Its pages, in order, as Stem proposes each once the setup is applied: one `pages_build` item each, with
       * the code still to write (no `artifactId`), its `{ "$item": n }` naming the setup's `items`.
       */
      pages: ProposalItem[];
      /** The agents kept as drafts, with no harness that fits them yet. */
      drafted: string[];
      /** What approving those items would do, by the card's classes (`consequencesOf`), each once. */
      consequences: ConsequenceKind[];
      /** The agents that would follow third-party instructions (their community skills), and so ask before each change they make. */
      thirdParty: { agent: string; repository: string; skill: string }[];
      /** The draft's own notes, for whoever approves it. */
      notes: string[];
    };

/** The input schema of each tool a draft's items call. */
const INPUTS: Record<string, z.ZodType> = {
  tables_create: tables.create["~orpc"].inputSchema!,
  fields_create: fields.create["~orpc"].inputSchema!,
  tables_set_primitive: tables.setPrimitive["~orpc"].inputSchema!,
  tools_add: DraftTool,
  tools_add_from_catalog: tools.addFromCatalog["~orpc"].inputSchema!,
  agents_create: agents.create["~orpc"].inputSchema!,
  agents_draft: AgentDraftInput,
  triggers_create: triggers.create["~orpc"].inputSchema!,
  marketplaces_add: marketplaces.add["~orpc"].inputSchema!,
  plugins_install: plugins.install["~orpc"].inputSchema!,
  workflows_save: SaveInput,
  pages_build: BuildInput.omit({ artifactId: true, changes: true }).strict(),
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
/** Where the `j`th of a trigger's `fieldNames` sits in its definition. */
function namedPath(config: { fields?: string[]; conditions?: unknown[] }, j: number): string {
  const fields = config.fields?.length ?? 0;
  const conditions = fields + (config.conditions?.length ?? 0);
  return j < fields ? `config.fields.${j}` : j < conditions ? `config.conditions.${j - fields}.fieldId` : `doneWhen.rowMeets.${j - conditions}.fieldId`;
}

/** A check's table is one the draft makes; a check on the row needs a Table change of created or changed rows. */
function checkProblems(t: SetupDraft["triggers"][number], isTable: (name: string) => boolean): [string, string][] {
  const out: [string, string][] = [];
  if (t.doneWhen?.wroteIn !== undefined && !isTable(t.doneWhen.wroteIn))
    out.push(["doneWhen.wroteIn", `“${t.doneWhen.wroteIn}” isn't one of the draft's tables`]);
  if (t.doneWhen && t.config.kind === "manual" && t.config.placement === "chat") out.push(["doneWhen", "A chat has no check on its result"]);
  if (t.doneWhen?.rowMeets && (t.config.kind !== "primitive" || t.config.operations.includes("deleted")))
    out.push(["doneWhen.rowMeets", "Only a Table change of created or changed rows checks the row that started the Job"]);
  return out;
}

/** What is wrong with the draft's tools by URL. `used`: the tools its agents, polls and steps name, in lower case. */
function urlToolProblems(tools: SetupDraft["tools"], used: ReadonlySet<string>): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const add = (path: string, problem: string) => problems.push({ path, problem });
  tools.forEach((t, i) => {
    // An agent's `catalog:<id>` is always the catalog's entry.
    if (t.name.toLowerCase().startsWith("catalog:")) add(`tools.${i}.name`, "A tool by URL isn't named catalog:…: rename it");
    else if (!used.has(t.name.toLowerCase())) add(`tools.${i}`, `No agent uses “${t.name}”`);
    // `tools_add_from_catalog` makes an entry under its own name, and a workspace's tools have one name each.
    if (CATALOG.some((e) => used.has(`catalog:${e.id}`) && same(e.name, t.name)))
      add(`tools.${i}.name`, `The catalog's “${t.name}” comes under that name too: give this one another`);
  });
  return problems;
}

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
    a.communitySkills.forEach((c, j) => {
      if (a.communitySkills.findIndex((o) => same(o.repository, c.repository) && o.skill === c.skill) < j)
        add(`${at}.communitySkills.${j}`, `“${a.name}” already has ${c.skill} from ${c.repository}`);
    });
    a.consults.forEach((c, j) => {
      if (same(c.agent, a.name)) add(`${at}.consults.${j}`, "An agent can't consult itself");
      else if (!has(draft.agents, c.agent)) add(`${at}.consults.${j}`, `“${c.agent}” isn't one of the draft's agents`);
    });
  });

  // A repository's skills install as one package, which an agent gets whole: agents taking skills from one take the same.
  const skillSets = new Map<string, { agent: string; skills: string }>();
  draft.agents.forEach((a, i) => {
    const taken = new Map<string, string[]>();
    for (const c of a.communitySkills) taken.set(c.repository.toLowerCase(), [...(taken.get(c.repository.toLowerCase()) ?? []), c.skill]);
    for (const [repository, skills] of taken) {
      const set = [...new Set(skills)].sort((a, b) => a.localeCompare(b)).join(", ");
      const first = skillSets.get(repository);
      if (!first) skillSets.set(repository, { agent: a.name, skills: set });
      else if (first.skills !== set)
        add(
          `agents.${i}.communitySkills`,
          `“${a.name}” and “${first.agent}” take different skills from ${repository}, installed once for both: give them the same skills from it (${first.skills}), or leave it out of one`,
        );
    }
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
        fieldNames(config, t.doneWhen).forEach((name, j) => {
          if (!same(name, "Name") && !has(watched.fields, name)) add(`${at}.${namedPath(config, j)}`, `“${name}” isn't a field of “${watched.name}”`);
        });
    }
    for (const [path, problem] of checkProblems(t, (name) => !!table(name))) add(`${at}.${path}`, problem);
    if (config.kind === "poll") {
      if (config.catalog !== undefined) {
        used.add(`catalog:${config.catalog}`.toLowerCase());
        const problem = toolProblem(draft, `catalog:${config.catalog}`);
        if (problem) add(`${at}.config.catalog`, problem);
      } else {
        used.add(config.server!.toLowerCase());
        // As `setupItems` has it: a server lists its actions only once added, so its poll comes afterwards.
        add(`${at}.config.server`, "A tool the setup adds by URL lists its actions only once it is added: poll it afterwards");
      }
    }
  });
  draft.workflows.forEach((w, i) => {
    const at = `workflows.${i}.def`;
    // The editor's own check, on the definition as drafted: names stand where its ids go.
    const problem = definitionProblem(w.def);
    if (problem) add(at, english(problem.key, problem.values));
    const agentProblem = (path: string, name: string) => {
      if (!has(draft.agents, name)) add(path, `“${name}” isn't one of the draft's agents`);
    };
    const { field } = w.def.trigger;
    if (field.type === "chat") agentProblem(`${at}.trigger.field.agentId`, field.agentId);
    w.def.steps.forEach((s, j) => {
      const path = `${at}.steps.${j}`;
      if (s.type === "agent") agentProblem(`${path}.agentId`, s.agentId);
      if (s.type === "data") {
        const written = table(s.tableId);
        if (!written) return add(`${path}.tableId`, `“${s.tableId}” isn't one of the draft's tables`);
        const [key, named] = s.action === "find-rows" ? (["filters", s.filters] as const) : (["inputs", s.inputs] as const);
        named.forEach((f, k) => {
          if (!same(f.fieldId, "Name") && !has(written.fields, f.fieldId))
            add(`${path}.${key}.${k}.fieldId`, `“${f.fieldId}” isn't a field of “${written.name}”`);
        });
      }
      if (s.type === "tool") {
        used.add(s.toolId.toLowerCase());
        const problem = toolProblem(draft, s.toolId);
        if (problem) return add(`${path}.toolId`, problem);
        // As a poll: a server added by URL has no actions to pick until it is added.
        const entry = s.toolId.startsWith("catalog:") ? catalogEntry(s.toolId.slice("catalog:".length)) : undefined;
        if (entry?.kind !== "http") add(`${path}.toolId`, "A tool the setup adds by URL lists its actions only once it is added: add this step afterwards");
        else if (!entry.actions.some((a) => a.name === s.action)) add(`${path}.action`, `“${s.action}” isn't one of the actions of “${s.toolId}”`);
      }
    });
  });
  draft.pages.forEach((p, i) => {
    const at = `pages.${i}`;
    p.tables.forEach((name, j) => {
      if (!table(name)) add(`${at}.tables.${j}`, `“${name}” isn't one of the draft's tables`);
    });
    for (const [power, names] of Object.entries(p.powers))
      names.forEach((name, j) => {
        if (!table(name)) add(`${at}.powers.${power}.${j}`, `“${name}” isn't one of the draft's tables`);
      });
    // As a page's proposal refuses it: deleting rows clears the cells that name them.
    const { deleteRows } = p.powers;
    if (deleteRows)
      for (const t of draft.tables)
        if (
          !deleteRows.some((name) => same(name, t.name)) &&
          t.fields.some((f) => f.references !== undefined && deleteRows.some((name) => same(name, f.references!)))
        )
          add(`${at}.powers.deleteRows`, `Deleting these rows clears the cells of “${t.name}” that name them: add “${t.name}” to deleteRows`);
  });
  problems.push(...urlToolProblems(draft.tools, used));
  return problems;
}

type Ref = string | { $item: number; $field?: "Name" };

/** The agents, each after the ones it consults, so it can name them; or the loop that keeps one from going first. */
function consultOrder(agents: DraftAgent[]): DraftAgent[] | { problems: DraftProblem[] } {
  const pending = [...agents];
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
  return ordered;
}

/** An agent no harness fits yet, as its draft (`agents_draft`): kept in the setup's plugin, with tables and tools by name. */
function draftedAgent(business: string, a: DraftAgent): ProposalItem {
  const { name, description, bundles, selfLearning, consultMode, escalateMode, preferAgents, tools: named, tables: on, systemPrompt } = a;
  const kept = { bundles, selfLearning, consultMode, escalateMode, preferAgents, tables: on };
  const defined = Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined));
  return { tool: "agents_draft", input: { plugin: business, name, description, ...defined, harness: a.harness ?? "cloud", tools: named, systemPrompt } };
}

/** The agents a workflow names: its steps' and its chat trigger's. */
function namedAgents(w: SetupDraft["workflows"][number]): string[] {
  const field = w.def.trigger.field;
  return [...w.def.steps.flatMap((s) => (s.type === "agent" ? [s.agentId] : [])), ...(field.type === "chat" ? [field.agentId] : [])];
}

/** A drafted trigger as `triggers_create` takes it, its table, fields and tool by their items. */
function triggerInput(
  t: SetupDraft["triggers"][number],
  agentId: Ref,
  tableNamed: (name: string) => Ref,
  fieldNamed: (table: string, field: string) => Ref,
  toolNamed: (key: string) => Ref,
) {
  let config: Record<string, unknown> = t.config;
  let fieldIds: Ref[] = [];
  if (t.config.kind === "primitive") {
    const { table } = t.config;
    fieldIds = fieldNames(t.config, t.doneWhen).map((f) => fieldNamed(table, f));
    config = byFieldIds(t.config, tableNamed(table), fieldIds);
  } else if (t.config.kind === "poll") {
    const { server: _, catalog, ...rest } = t.config;
    config = { ...rest, toolId: toolNamed(`catalog:${catalog}`.toLowerCase()) };
  }
  const { name, instructions, concurrency, rateCap, enabled, doneWhen } = t;
  const check = doneWhen && checkByIds(doneWhen, t.config.kind === "primitive" ? t.config : {}, doneWhen.wroteIn && tableNamed(doneWhen.wroteIn), fieldIds);
  return { agentId, name, instructions, concurrency, rateCap, config, ...(enabled === undefined ? {} : { enabled }), ...(check ? { doneWhen: check } : {}) };
}

/**
 * The items Stem would propose for a checked draft, in `setupItems`' order: every table, every
 * field, what makes a table primitive, the tools the agents use, the agents (each after those it
 * consults), then the triggers and the workflows. Each page follows as a proposal of its own. The repositories of agents' community
 * skills are added and their skills installed before the agents. `harnessOf` gives each agent's harness; an agent with
 * none that fits is kept as a draft of the setup's plugin (`agents_draft`), and its triggers, the workflows that name it
 * and other agents' consults of it are left out, to propose once it is set up.
 */
function draftItems(
  draft: SetupDraft,
  harnessOf: (agent: DraftAgent) => string | null,
): { items: ProposalItem[]; pages: ProposalItem[]; drafted: string[] } | { problems: DraftProblem[] } {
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

  const ordered = consultOrder(draft.agents);
  if ("problems" in ordered) return ordered;

  const harnesses = new Map(ordered.map((a) => [a, harnessOf(a)]));
  const made = ordered.filter((a) => harnesses.get(a) !== null);
  const isDrafted = (name: string) => !made.some((a) => same(a.name, name));
  const triggersMade = draft.triggers.filter((t) => !isDrafted(t.agent));
  const workflowsMade = draft.workflows.filter((w) => !namedAgents(w).some(isDrafted));
  const toolOf = new Map<string, Ref>();
  const pollTools = triggersMade.flatMap((t) => (t.config.kind === "poll" && t.config.catalog !== undefined ? [`catalog:${t.config.catalog}`] : []));
  const workflowTools = workflowsMade.flatMap((w) => w.def.steps.flatMap((s) => (s.type === "tool" ? [s.toolId] : [])));
  for (const name of [...made.flatMap((a) => a.tools), ...pollTools, ...workflowTools]) {
    if (toolOf.has(name.toLowerCase())) continue;
    toolOf.set(name.toLowerCase(), ref());
    if (name.startsWith("catalog:")) items.push({ tool: "tools_add_from_catalog", input: { catalogId: name.slice("catalog:".length) } });
    else {
      const { url, transport, name: toolName } = draft.tools.find((t) => same(t.name, name))!;
      items.push({ tool: "tools_add", input: { name: toolName, url, transport } });
    }
  }

  // Each repository is added, then its skills installed: nothing is read from it before deploy. The install's
  // entry is the repository's own (a skill repository's one entry has its name). shortcut: no reviewed token, so
  // this install isn't one a Job may make: deploying the draft reads the entry and pins it, as plugins_preview does.
  // One install per repository (a workspace installs an entry once), its skills one package: every agent taking
  // skills from it takes them all (`draftProblems`). Its first spelling names the repository and its entry.
  const installs = new Map<string, { repository: string; skills: string[] }>();
  for (const { repository, skill } of made.flatMap((a) => a.communitySkills)) {
    const at = installs.get(repository.toLowerCase()) ?? { repository, skills: [] };
    if (!at.skills.includes(skill)) at.skills.push(skill);
    installs.set(repository.toLowerCase(), at);
  }
  for (const { repository, skills } of installs.values()) {
    const marketplaceId = ref();
    items.push(
      { tool: "marketplaces_add", input: { url: repository } },
      { tool: "plugins_install", input: { marketplaceId, entryName: repository.split("/")[1]!, skills } },
    );
  }

  const agentOf = new Map<string, Ref>();
  for (const a of ordered) {
    const harnessId = harnesses.get(a)!;
    if (harnessId === null) {
      items.push(draftedAgent(draft.business, a));
      continue;
    }
    agentOf.set(a.name.toLowerCase(), ref());
    const toolIds: Ref[] = [];
    for (const t of a.tools) {
      const tool = toolOf.get(t.toLowerCase())!;
      if (!toolIds.includes(tool)) toolIds.push(tool);
    }
    const consults = a.consults.filter((c) => !isDrafted(c.agent)).map((c) => ({ agentId: agentOf.get(c.agent.toLowerCase())! }));
    const input = {
      name: a.name,
      description: a.description,
      harnessId,
      systemPrompt: a.systemPrompt,
      ...(a.bundles ? { bundles: a.bundles } : {}),
      ...(a.selfLearning ? { selfLearning: a.selfLearning } : {}),
      dataTables: Array.isArray(a.tables) ? a.tables.map(tableNamed) : "all",
      skillPackageIds: [],
      toolIds,
      consultMode: definedConsultMode(a),
      escalateMode: definedEscalateMode(a),
      preferAgents: a.preferAgents ?? false,
      ...(a.canWait === false ? { canWait: false as const } : {}),
      ...(consults.length ? { consults } : {}),
    };
    items.push({ tool: "agents_create", input });
  }

  // A table's Name field is made with the table: its item stands for it with `$field`.
  const fieldRef = (table: string, field: string): Ref =>
    same(field, "Name") ? { ...(tableNamed(table) as { $item: number }), $field: "Name" } : fieldOf.get(fieldKey(table, field))!;
  for (const t of triggersMade)
    items.push({
      tool: "triggers_create",
      input: triggerInput(t, agentOf.get(t.agent.toLowerCase())!, tableNamed, fieldRef, (key) => toolOf.get(key)!),
    });

  for (const w of workflowsMade) {
    const agentRef = (name: string) => agentOf.get(name.toLowerCase())!;
    const { trigger } = w.def;
    const steps = w.def.steps.map((s) => {
      if (s.type === "agent") return { ...s, agentId: agentRef(s.agentId) };
      if (s.type === "tool") return { ...s, toolId: toolOf.get(s.toolId.toLowerCase())! };
      if (s.type !== "data") return s;
      const named = <F extends { fieldId: string }>(f: F) => ({ ...f, fieldId: fieldRef(s.tableId, f.fieldId) });
      const tableId = tableNamed(s.tableId);
      return s.action === "find-rows" ? { ...s, tableId, filters: s.filters.map(named) } : { ...s, tableId, inputs: s.inputs.map(named) };
    });
    const field = trigger.field.type === "chat" ? { ...trigger.field, agentId: agentRef(trigger.field.agentId) } : trigger.field;
    const paused = w.enabled === false ? { enabled: false } : {};
    items.push({ tool: "workflows_save", input: { name: w.name, def: { ...w.def, trigger: { ...trigger, field }, steps }, ...paused } });
  }

  const pages: ProposalItem[] = draft.pages.map((p) => {
    const powers = Object.fromEntries(Object.entries(p.powers).map(([power, names]) => [power, names.map(tableNamed)]));
    return { tool: "pages_build", input: { title: p.title, powers } };
  });

  // Parsed as each tool takes it, references standing for ids, as a proposal's items are.
  const problems: DraftProblem[] = [];
  const parse = (item: ProposalItem, path: string) => {
    const parsed = parseWithRefs(INPUTS[item.tool]!, item.input);
    if ("error" in parsed) problems.push({ path, problem: parsed.error });
    else item.input = parsed.data;
  };
  items.forEach((item, i) => parse(item, `item ${i + 1} (${item.tool})`));
  pages.forEach((item, i) => parse(item, `pages.${i}`));
  if (problems.length) return { problems };
  // As `createProposal` refuses them.
  if (!items.length) return { problems: [{ path: "draft", problem: "It makes nothing: draft at least one table, agent, trigger or workflow" }] };
  if (items.length > MAX_ITEMS)
    return { problems: [{ path: "draft", problem: `It makes ${items.length} items: a setup makes at most ${MAX_ITEMS}. Split it` }] };
  const bytes = Buffer.byteLength(JSON.stringify(items));
  if (bytes > MAX_BYTES) return { problems: [{ path: "draft", problem: `Its items are ${bytes} bytes as JSON: a setup is at most ${MAX_BYTES}. Shorten it` }] };
  return { items, pages, drafted: ordered.filter((a) => harnesses.get(a) === null).map((a) => a.name) };
}

/**
 * A draft's problems, for the model to fix, or the draft as parsed, the items Stem would propose
 * for it and what approving them would do. A draft is capped as a proposal is: at most 64 KiB as
 * JSON, and its items at most 60 and 64 KiB.
 */
export function previewDraft(input: unknown, harnessOf: (agent: DraftAgent) => string | null): DraftPreview {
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
  const thirdParty = draft.agents.flatMap((a) => a.communitySkills.map((c) => ({ agent: a.name, ...c })));
  return {
    draft,
    plugin: draft.business,
    items: mapped.items,
    pages: mapped.pages,
    drafted: mapped.drafted,
    consequences,
    thirdParty,
    notes: draft.notes ?? [],
  };
}
