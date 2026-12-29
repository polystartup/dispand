import { call } from "@orpc/server";
import { and, eq, getTableColumns, isNull } from "drizzle-orm";
import { z } from "zod";
import { members } from "../agents/escalations.ts";
import { agents } from "../agents/procedures.ts";
import { savedPermissions } from "../agents/tool-ask.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { ROW_ID } from "../data/fields.ts";
import { tables, unusedName } from "../data/tables.ts";
import { teams, tools as toolsTable, workspaces, workspaceSettings } from "../db/schema.ts";
import { harnesses } from "../harnesses/procedures.ts";
import { errorKind } from "../log.ts";
import { memoriesRouter } from "../memory/procedures.ts";
import { pages } from "../pages/procedures.ts";
import { MAX_ITEMS } from "../platform/proposals.ts";
import { permittedTo } from "../rpc/context.ts";
import { runners } from "../runners/procedures.ts";
import { skills } from "../skills/procedures.ts";
import { agentLimitsOf, DEFAULT_JOB_LIMIT_CENTS, limitsOf, triggerLimitsOf } from "../spending/limits.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { storableText } from "../text.ts";
import { catalogEntry, declaredActions, defaultDisabled, defaultUnasked, enabledActions } from "../tools/catalog.ts";
import { pollableNames } from "../tools/pollable.ts";
import { tools } from "../tools/procedures.ts";
import { INTERACTION, JOB } from "../triggers/model.ts";
import { triggers } from "../triggers/procedures.ts";
import { agentIdsOf, dataSources, type Step, type WaitStep, waitSources, type WorkflowDef } from "../workflows/model.ts";
import { workflows } from "../workflows/procedures.ts";
import type { PluginContext } from "./common.ts";
import { plugins } from "./procedures.ts";
import { type DraftProblem, MAX_NOTE, MAX_NOTES, previewDraft, SetupDraft } from "./setup-draft.ts";

// The way out of a workspace's setup: `readSetup` reads it, `draftOf` writes it as the draft
// `previewDraft` reads, with names where the workspace has ids. What a draft has no place for is
// listed by name, never dropped in silence.

const traces = tracer("plugins");

/**
 * What an export doesn't carry:
 * `signIns` the exported tools to sign in to, or give a key, again; `renamedTools` those of the catalog, which come back under
 * the catalog's name; `renamedTriggers` those whose name another agent's has; `permissions` each action that would be freer
 * there than here (`loosened`), a sentence each;
 * `addresses` the tools added by URL that go out with only their address's origin (`originOf`): whoever applies the file enters
 * the rest, since a path or a query may hold a key; `urlTools` added by URL, that nothing exported uses or that were unticked: the agents that have one go without it; `tools` the catalog's that nothing exported uses, a runner's, and every other tool of
 * a catalog entry (a draft names an entry once); `plugins` the marketplaces' (what they made goes out as anything else does);
 * `jobTriggers` started by other agents' Jobs; `stem` the built-in agent, its triggers and the workflows that use it (each
 * workspace has its own); `remake` the triggers and workflows whose tool or table wouldn't take them there as the setup is
 * applied, and a table's parent that is an ordinary table now; `rowConditions` the triggers that go out, off, without a condition
 * on a row named by its id; `rowRefs` what stays because it needs such a row;
 * `nameField` the tables whose first field isn't the Name text field every table is made with; `consults` those that close a
 * loop, are of Stem or no longer hold; `escalations` the agents that may ask chosen people; `models` those with a model, an
 * effort or tags of their own; `workspaceKeys` the schedules kept on the workspace's model key; `workspaceSettings` by key;
 * `budgets` whose budget or limit per Job a person set; `memory` never anyone's private one; `rows` the tables that hold
 * rows and their files; `people` with their roles and what they approved; `teams` by name; `harnesses` with the runners.
 */
type LeftBehindKind =
  | "signIns"
  | "renamedTools"
  | "renamedTriggers"
  | "permissions"
  | "addresses"
  | "urlTools"
  | "tools"
  | "plugins"
  | "skills"
  | "pages"
  | "webhooks"
  | "jobTriggers"
  | "stem"
  | "remake"
  | "rowConditions"
  | "rowRefs"
  | "nameField"
  | "managersOnly"
  | "consults"
  | "escalations"
  | "models"
  | "workspaceKeys"
  | "workspaceSettings"
  | "budgets"
  | "memory"
  | "rows"
  | "people"
  | "teams"
  | "harnesses";

/** An action that would be freer there than it is here (`limits`: a "never when" refuses some of its calls here): for an agent, for everyone (turned off for the workspace) or for polls. */
type Loosened = { action: string; tool: string; was: "off" | "ask" | "limits"; for: "agent" | "workspace" | "polls"; agent?: string };

export type SetupExport = {
  /** Everything an export could carry, picked or not: what the dialog ticks. `url`: the address of a tool added by URL. */
  items: { id: string; kind: "table" | "tool" | "agent" | "trigger" | "workflow"; name: string; picked: boolean; url?: string }[];
  draft: SetupDraft;
  leftBehind: { kind: LeftBehindKind; names: string[] }[];
  /** What `leftBehind` lists as `permissions`, for the dialog to say in its reader's language. */
  loosened: Loosened[];
  /** Where in the draft a text looks like it holds a key, or names a row by its id: never the text itself. */
  flags: { path: string; kind: "key" | "row" }[];
  /** `previewDraft`'s own, on this draft. */
  problems: DraftProblem[];
  /** The draft's limits it is over. */
  limits: ("items" | "bytes")[];
};

const ExportInput = z.object({
  business: SetupDraft.shape.business,
  /** The ids of the tables, tools, agents, triggers and workflows to export; all of them when left out. */
  pick: z.array(z.string().max(64)).max(2000).optional(),
  /** Only a download writes the Audit row: the dialog reads again at each tick. */
  download: z.boolean().optional(),
});

type Named = { id: string; name: string };
const names = (rows: { name: string }[]) => rows.map((r) => r.name);
/** Ids are ULIDs: in the order they were made. */
const asMade = <T extends { id: string }>(rows: T[]) => rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));

/** The workspace's setup and what surrounds it, through each resource's own reader. */
async function readSetup(caller: PluginContext) {
  const { db } = caller;
  const { workspaceId } = caller.access;
  const at = { context: caller as never };
  const tableRows = asMade(await call(tables.list, undefined, at));
  const agentRows = await call(agents.list, undefined, at);
  const triggerRows = (await Promise.all(agentRows.map((a) => call(triggers.list, { agentId: a.id }, at)))).flat();

  const limits = await limitsOf(db, workspaceId);
  const [workspace] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const [settings] = await db.select().from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  const limited = async (rows: Named[], read: (id: string) => Promise<{ budget: unknown; jobLimitCents: number | null }>) => {
    const own = await Promise.all(rows.map((r) => read(r.id)));
    return rows.filter((_, i) => own[i]!.budget !== null || own[i]!.jobLimitCents !== null);
  };
  const scopes = [
    { scope: "workspace" as const },
    ...tableRows.map((t) => ({ scope: "table" as const, tableId: t.id })),
    ...agentRows.map((a) => ({ scope: "agent" as const, agentId: a.id })),
  ];
  const toolRows = await call(tools.list, undefined, at);
  // What was decided of each action, as stored: `agents.toolAsk` and `tools.pollable` say it only of those the server lists now.
  const storedTools = await db.select().from(toolsTable).where(eq(toolsTable.workspaceId, workspaceId));
  return {
    tables: await Promise.all(tableRows.map(async (t) => ({ ...(await call(tables.get, { id: t.id }, at)), rowCount: t.rowCount }))),
    tools: toolRows.map((t) => ({ ...t, pollable: storedTools.find((s) => s.id === t.id)?.pollable ?? null })),
    agents: await Promise.all(
      agentRows.map(async (a) => ({
        ...(await call(agents.get, { id: a.id }, at)),
        permissions: await savedPermissions(db, { workspaceId, agentId: a.id, toolRows: storedTools }),
      })),
    ),
    triggers: triggerRows,
    workflows: await Promise.all(asMade(await call(workflows.list, undefined, at)).map((w) => call(workflows.get, { id: w.id }, at))),
    harnesses: await call(harnesses.list, undefined, at),
    runners: await call(runners.list, undefined, at),
    // One generated for a setup is made again as the setup is applied.
    plugins: (await call(plugins.list, undefined, at)).filter((p) => p.source !== "generated"),
    settings: [
      ...(settings?.strictPermissions ? ["strictPermissions"] : []),
      ...(settings && settings.checkpoint !== getTableColumns(workspaceSettings).checkpoint.default ? ["checkpoint"] : []),
      ...(settings?.budgetTimeZone ? ["budgetTimeZone"] : []),
      ...(settings?.releaseNotesBy ? ["releaseNotesBy"] : []),
    ],
    skills: (await call(skills.list, undefined, at)).filter((s) => !s.builtIn),
    pages: await call(pages.list, undefined, at),
    memory: (await Promise.all(scopes.map((where) => call(memoriesRouter.list, where, at)))).flatMap((m) => m.entries),
    budgets: [
      ...(limits.budgetSet || limits.jobLimitCents !== DEFAULT_JOB_LIMIT_CENTS ? [workspace!] : []),
      ...(await limited(agentRows, (id) => agentLimitsOf(db, workspaceId, id))),
      ...(await limited(triggerRows, (id) => triggerLimitsOf(db, workspaceId, id, new Date()))),
    ],
    people: await members(db, workspaceId),
    teams: await db
      .select({ name: teams.name })
      .from(teams)
      .where(and(eq(teams.workspaceId, workspaceId), isNull(teams.builtin)))
      .orderBy(teams.name),
  };
}
type Setup = Awaited<ReturnType<typeof readSetup>>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether a value is a row's id, or holds one: it names nothing in another workspace. */
function namesRow(value: unknown): boolean {
  if (typeof value === "string") return ROW_ID.test(value.trim());
  return typeof value === "object" && value !== null && Object.values(value).some(namesRow);
}

/** The catalog entry a tool comes back from when a setup is applied: none for one added by URL or on a runner. */
function entryOf(tool: Setup["tools"][number] | undefined) {
  const entry = tool?.kind === "http" ? catalogEntry(tool.catalogId) : undefined;
  return entry?.kind === "http" ? entry : undefined;
}

/** A tool as an applied setup makes it, before anyone signs in: with its entry's actions, or by its address alone, listing none yet. */
function asAdded(tool: Setup["tools"][number] | undefined) {
  const entry = entryOf(tool);
  return entry
    ? { catalogId: entry.id, actions: declaredActions(entry), disabled: defaultDisabled(entry), pollable: entry.pollable ?? null }
    : { catalogId: null, actions: [], disabled: [] as string[], pollable: null };
}

type Trigger = Setup["triggers"][number];
type Workflow = Setup["workflows"][number];

/** Why a trigger or a workflow stays behind, as the kind it is listed under, or null when it goes out. */
function staying(setup: Setup) {
  const stem = setup.agents.find((a) => a.builtIn);
  const toolOf = (toolId: string) => setup.tools.find((t) => t.id === toolId);
  /** The table, when it is there still with each of these fields. */
  const tableWith = (tableId: string, fieldIds: string[] = []) =>
    setup.tables.find((t) => t.id === tableId && fieldIds.every((id) => t.fields.some((f) => f.id === id)));
  // A Name field retyped comes back as text, which its conditions and values may not fit.
  const retyped = new Set(setup.tables.flatMap((t) => t.fields.filter((f) => same(f.name, "Name") && f.type !== "text").map((f) => f.id)));
  const onRetyped = (named: { fieldId: string }[] = []) => named.some((f) => retyped.has(f.fieldId));

  const trigger = ({ agentId, config, doneWhen, conditionProblem, doneWhenProblem }: Trigger): LeftBehindKind | null => {
    if (config.kind === "webhook") return "webhooks";
    if (agentId === stem?.id) return "stem";
    const agent = setup.agents.find((a) => a.id === agentId)!;
    const reads = (tableId: string) => agent.bundles.includes("data") && (agent.dataTables === "all" || agent.dataTables.includes(tableId));
    // As `checkDoneWhen` refuses it, or a condition that no longer fits its field.
    if ((doneWhen?.wroteIn !== undefined && !reads(doneWhen.wroteIn)) || conditionProblem || doneWhenProblem) return "remake";
    if (config.kind === "primitive") {
      if (config.tableId === JOB) return "jobTriggers";
      const watched = tableWith(config.tableId, config.fields);
      // As the draft's reader refuses it: a table made ordinary since, a field deleted since, a name kept for Questions and Approvals.
      if (!watched?.primitive || same(watched.name, INTERACTION)) return "remake";
      return !reads(config.tableId) || onRetyped(config.conditions) || onRetyped(doneWhen?.rowMeets) ? "remake" : null;
    }
    if (config.kind !== "poll") return null;
    // As `pollProblem` refuses it of a tool just added from the catalog, given to the agent with its defaults.
    const tool = asAdded(toolOf(config.toolId));
    const holds = agent.tools.some((t) => t.toolId === config.toolId && t.explicit);
    if (!holds || !pollableNames(tool).includes(config.action) || !defaultUnasked(tool).includes(config.action)) return "remake";
    return namesRow(config.arguments) ? "rowRefs" : null;
  };

  const workflow = ({ def }: Workflow): LeftBehindKind | null => {
    if (stem && agentIdsOf(def).includes(stem.id)) return "stem";
    for (const s of def.steps) {
      if (s.type === "tool" && s.toolId && !entryOf(toolOf(s.toolId))?.actions.some((a) => a.name === s.action)) return "remake";
      // shortcut: a setup carries no wait step yet (its draft has none to make); carry one once wait steps are common.
      if (s.type === "wait") return "remake";
      if (s.type !== "data") continue;
      const named = s.action === "find-rows" ? s.filters : s.inputs;
      const fieldIds = named.map((f) => f.fieldId);
      if (onRetyped(named) || (s.tableId && !tableWith(s.tableId, fieldIds))) return "remake";
    }
    // Without its row, a step would write or find other rows than it does here: the whole workflow stays.
    const sources = def.steps.flatMap((s) =>
      s.type === "wait" ? waitSources(s) : (s.type === "data" ? dataSources(s) : s.type === "tool" ? s.inputs : []).map((i) => i.source),
    );
    const operands = def.steps.flatMap((s) => (s.type === "condition" ? [s.operand] : []));
    return namesRow([...sources.flatMap((s) => (s.type === "value" ? [s.value] : [])), ...operands]) ? "rowRefs" : null;
  };
  return { trigger, workflow };
}

/** The consults among `agents`, in the order they were made, that close a loop: the later-made agent's, as `[asker, consulted]`. */
function loopingConsults(agents: { id: string; consults: { agentId: string }[] }[]): [string, string][] {
  const kept = new Map<string, string[]>();
  const reaches = (from: string, to: string) => {
    // A set is walked in order, those added on the way too.
    const seen = new Set([from]);
    for (const id of seen) for (const next of kept.get(id) ?? []) seen.add(next);
    return seen.has(to);
  };
  return agents.flatMap(({ id, consults }) =>
    consults.flatMap(({ agentId }): [string, string][] => {
      if (reaches(agentId, id)) return [[id, agentId]];
      kept.set(id, [...(kept.get(id) ?? []), agentId]);
      return [];
    }),
  );
}

/**
 * The actions that would be freer there, for the exported agents, everyone or polls, than they are with these tools here: every
 * choice stored here against what the file gives there, whether or not the tool's server still lists the action.
 */
function loosened(agents: Setup["agents"], tools: Setup["tools"]): Loosened[] {
  const byAgent = agents.flatMap((a) =>
    tools.flatMap((tool) => {
      const saved = a.permissions.get(tool.id);
      if (!saved || !a.tools.some((t) => t.toolId === tool.id && t.explicit)) return [];
      const there = asAdded(tool);
      // A tool by URL with no key lists its actions once added there, and an agent drafted and made later takes their defaults.
      const runs = defaultUnasked(entryOf(tool) ? there : { catalogId: null, actions: tool.actions });
      // One listed here that nobody decided on asks.
      const undecided = enabledActions(tool).flatMap(({ name }) => ([...saved.unasked, ...saved.denied, ...saved.asks].includes(name) ? [] : [name]));
      const as =
        (was: Loosened["was"]) =>
        (action: string): Loosened => ({ action, tool: entryOf(tool)?.name ?? tool.name, was, for: "agent", agent: a.name });
      return [
        ...saved.denied.filter((action) => !there.disabled.includes(action)).map(as("off")),
        ...[...saved.asks, ...undecided].filter((action) => runs.includes(action)).map(as("ask")),
        // A draft carries no limit. Those that ended refuse nothing, and an Off is its own line.
        ...[...saved.limits].flatMap(([action, l]) => (l.neverWhen.length && !l.ended && !saved.denied.includes(action) ? [action] : [])).map(as("limits")),
      ];
    }),
  );
  const byTool = tools.flatMap((t) => {
    const there = asAdded(t);
    const off = t.disabled.filter((action) => !there.disabled.includes(action));
    // What polls would read there of what the server lists now and, against a choice made here, of what the entry declares.
    // The choice is stored as what polls may read: one unlisted since that no entry declares is named nowhere.
    const listed = pollableNames({ pollable: there.pollable, actions: t.actions });
    const read = t.pollable
      ? [...new Set([...listed, ...pollableNames(there)])]
      : listed.filter((action) => t.actions.some((a) => a.name === action) && !t.disabled.includes(action));
    const unread = read.filter((action) => ![...pollableNames(t), ...there.disabled].includes(action));
    const as =
      (scope: "workspace" | "polls") =>
      (action: string): Loosened => ({ action, tool: entryOf(t)?.name ?? t.name, was: "off", for: scope });
    return [...off.map(as("workspace")), ...unread.map(as("polls"))];
  });
  // Two tools of one catalog entry are one there.
  return [...new Map([...byAgent, ...byTool].map((l) => [JSON.stringify(l), l])).values()];
}

const loosenedLine = (l: Loosened) =>
  l.was === "limits"
    ? `${l.action} of ${l.tool} had limits that refuse calls for ${l.agent}: set them again`
    : `${l.action} of ${l.tool} was ${l.was === "off" ? "Off" : "Ask"} for ${l.agent ?? (l.for === "polls" ? "polls" : "the whole workspace")}: set it again`;

/** Lines as a draft's notes: each cut to fit, and past the most a draft holds, how many more there were. */
function notesOf(lines: string[]): string[] {
  const cut = lines.map((l) => (l.length > MAX_NOTE ? `${storableText(l.slice(0, MAX_NOTE - 1))}…` : storableText(l)));
  return cut.length > MAX_NOTES ? [...cut.slice(0, MAX_NOTES - 1), `${cut.length - MAX_NOTES + 1} more notes didn't fit in this file`] : cut;
}

/** The table's parent, when it was made an ordinary table since: a draft's parent is a primitive one. */
const lostParent = ({ parent }: Pick<Setup["tables"][number], "parent">, tables: Setup["tables"]) =>
  parent && tables.find((t) => t.id === parent.tableId && !t.primitive);

/**
 * A table as a draft has it: its fields but Name, which every table is made with. Its parent field comes first of those
 * naming the same table, as a setup's parent is the first that does.
 */
function tableOut({ name, primitive, fields, parent }: Setup["tables"][number], tables: Setup["tables"]): SetupDraft["tables"][number] {
  const tableName = (id: string) => tables.find((t) => t.id === id)?.name ?? "";
  const out = fields.filter((f) => !same(f.name, "Name"));
  // None for a Name field made into a reference: it comes back as text.
  const held = parent && !lostParent({ parent }, tables) && out.find((f) => f.id === parent.fieldId);
  if (held) {
    const first = out.findIndex((f) => f.referencesTableId === held.referencesTableId);
    out.splice(out.indexOf(held), 1);
    out.splice(first, 0, held);
  }
  return {
    name,
    primitive,
    fields: out.map((f) => ({
      name: f.name,
      type: f.type,
      ...(f.choices.length ? { choices: f.choices } : {}),
      ...(f.referencesTableId ? { references: tableName(f.referencesTableId) } : {}),
    })),
    ...(held ? { parent: { field: held.name, required: parent.required } } : {}),
  };
}

type Config = SetupDraft["triggers"][number]["config"];
const withoutRows = <F extends { value?: string }>(filters: F[] | undefined) => filters?.filter((f) => !namesRow(f.value));

/** What a workspace's ids are called in the draft. */
type Naming = Record<"table" | "field" | "agent" | "tool", (id: string) => string>;
const byName =
  (of: Naming) =>
  <F extends { fieldId: string }>(f: F): F => ({ ...f, fieldId: of.field(f.fieldId) });

/** A trigger's config by names. */
function configOf(config: Exclude<Trigger["config"], { kind: "webhook" }>, of: Naming): Config {
  if (config.kind === "poll") {
    const { toolId, ...rest } = config;
    const name = of.tool(toolId);
    return { ...rest, ...(name.startsWith("catalog:") ? { catalog: name.slice("catalog:".length) } : { server: name }) };
  }
  if (config.kind !== "primitive") return config;
  const { tableId, fields, operations, kind } = config;
  const conditions = withoutRows(config.conditions);
  return {
    kind,
    table: of.table(tableId),
    // On a table, a row's operations only (`operationsOf`).
    operations: operations as Extract<Config, { kind: "primitive" }>["operations"],
    ...(fields ? { fields: fields.map(of.field) } : {}),
    ...(conditions?.length ? { conditions: conditions.map(byName(of)) } : {}),
  };
}

/** A workflow's definition by names. One with a wait step stays behind whole (`remake`): none reaches here. */
const defOf = ({ trigger, steps, edges }: WorkflowDef, of: Naming): Omit<WorkflowDef, "steps"> & { steps: Exclude<Step, WaitStep>[] } => ({
  trigger: trigger.field.type === "chat" ? { type: "manual", field: { ...trigger.field, agentId: of.agent(trigger.field.agentId) } } : trigger,
  steps: steps.flatMap((s): Exclude<Step, WaitStep>[] => {
    if (s.type === "wait") return [];
    if (s.type === "agent") return [{ ...s, agentId: of.agent(s.agentId) }];
    if (s.type === "tool") return [{ ...s, toolId: of.tool(s.toolId) }];
    if (s.type !== "data") return [s];
    const tableId = of.table(s.tableId);
    return [s.action === "find-rows" ? { ...s, tableId, filters: s.filters.map(byName(of)) } : { ...s, tableId, inputs: s.inputs.map(byName(of)) }];
  }),
  edges,
});

/** What a draft can carry, by kind: not Stem, a runner's tool or one by URL without an origin to write (`originOf`), nor a trigger or a workflow that stays behind (`staying`). */
function itemsOf(
  setup: Setup,
  {
    picked,
    used,
    own,
    triggersOut,
    workflowsOut,
  }: {
    picked: (item: { id: string }) => boolean;
    used: Set<string>;
    own: Setup["agents"];
    triggersOut: Trigger[];
    workflowsOut: Workflow[];
  },
): SetupExport["items"] {
  const wanted = new Set([
    ...own.flatMap((a) => a.tools.filter((h) => h.explicit).map((h) => h.toolId)),
    ...triggersOut.flatMap((t) => (t.config.kind === "poll" ? [t.config.toolId] : [])),
    ...workflowsOut.flatMap((w) => w.def.steps.flatMap((s) => (s.type === "tool" ? [s.toolId] : []))),
  ]);
  // A catalog entry once: a draft names it once, whichever of its tools what goes uses.
  const alike = (t: Setup["tools"][number]) => setup.tools.filter((o) => o === t || (t.catalogId !== null && o.catalogId === t.catalogId));
  const carried = setup.tools.filter(
    (t) => t.kind === "http" && wanted.has(t.id) && (t.catalogId ? alike(t).find((o) => wanted.has(o.id)) === t : originOf(t) !== undefined),
  );
  const item = (kind: SetupExport["items"][number]["kind"]) => (r: Named) => ({ id: r.id, kind, name: r.name, picked: picked(r) });
  return [
    ...setup.tables.map(item("table")),
    ...carried.map((t) => ({ ...item("tool")(t), picked: picked(t) && alike(t).some((o) => used.has(o.id)), ...(t.catalogId ? {} : { url: originOf(t)! }) })),
    ...own.map(item("agent")),
    ...triggersOut.map(item("trigger")),
    ...workflowsOut.map(item("workflow")),
  ];
}

/** The setup's picked items as a draft, and what it leaves behind. Pure. */
function draftOf(setup: Setup, business: string, pick: string[] | undefined): Omit<SetupExport, "flags" | "problems" | "limits"> {
  const picked = (item: { id: string }) => !pick || pick.includes(item.id);
  // An id that names nothing any more becomes "", which the draft's reader refuses where it stands.
  const nameIn = (rows: Named[]) => (id: string) => rows.find((r) => r.id === id)?.name ?? "";
  const tableName = nameIn(setup.tables);
  const fieldName = nameIn(setup.tables.flatMap((t) => t.fields));
  const agentName = nameIn(setup.agents);

  // A catalog entry's tools go out as one: any of them picked, all are.
  const toolPicked = (t: Setup["tools"][number]) => picked(t) || setup.tools.some((o) => t.catalogId !== null && o.catalogId === t.catalogId && picked(o));
  /** A tool by URL that goes out, with its address's origin only: a ticked one. */
  const urlGoes = (t: Setup["tools"][number]) => !t.catalogId && picked(t) && originOf(t) !== undefined;
  const used = new Set<string>();
  // A catalog tool unticked goes by its plain name, which the reader doesn't find.
  const toolName = (id: string) => {
    used.add(id);
    const tool = setup.tools.find((t) => t.id === id);
    return tool?.catalogId && toolPicked(tool) ? `catalog:${tool.catalogId}` : (tool?.name ?? "");
  };

  const of: Naming = { table: tableName, field: fieldName, agent: agentName, tool: toolName };

  const stem = setup.agents.find((a) => a.builtIn);
  const own = setup.agents.filter((a) => a !== stem);
  const exportedTables = setup.tables.filter(picked);
  const exportedAgents = own.filter(picked);
  const stays = staying(setup);
  const triggersOut = setup.triggers.filter((t) => !stays.trigger(t));
  const workflowsOut = setup.workflows.filter((w) => !stays.workflow(w));
  const staysAs = (kind: LeftBehindKind) =>
    names([...setup.triggers.filter((t) => stays.trigger(t) === kind), ...setup.workflows.filter((w) => stays.workflow(w) === kind)]);

  const consultsOf = (a: Setup["agents"][number]) => a.consults.filter((c) => !c.inactive && own.some((o) => o.id === c.agentId));
  const looping = loopingConsults(
    exportedAgents.map((a) => ({ id: a.id, consults: consultsOf(a).filter((c) => exportedAgents.some((o) => o.id === c.agentId)) })),
  );
  const draftAgents = exportedAgents.map((a): SetupDraft["agents"][number] => {
    // Without the tools by URL that stay behind (`urlTools`).
    const reaches = setup.tools.filter((t) => t.kind === "http" && (t.catalogId || urlGoes(t)) && a.tools.some((has) => has.toolId === t.id && has.explicit));
    const consulted = own.filter((o) => consultsOf(a).some((c) => c.agentId === o.id) && !looping.some(([asker, asked]) => asker === a.id && asked === o.id));
    const harness = setup.harnesses.find((h) => h.id === a.harnessId)?.type;
    return {
      name: a.name,
      description: a.description,
      // Its additional instructions too, after its own, as an unlinked agent keeps them: the draft makes agents of no plugin.
      systemPrompt: a.extraInstructions ? `${a.systemPrompt}\n\n${a.extraInstructions}` : a.systemPrompt,
      ...(a.bundles.length ? { bundles: a.bundles } : {}),
      ...(a.selfLearning.length ? { selfLearning: a.selfLearning } : {}),
      tables: a.dataTables === "all" ? "all" : setup.tables.filter((t) => a.dataTables.includes(t.id)).map((t) => t.name),
      tools: [...new Set(reaches.map((t) => toolName(t.id)))],
      consults: consulted.map((o) => ({ agent: o.name })),
      consultMode: a.consultMode,
      escalateMode: a.escalateMode,
      preferAgents: a.preferAgents,
      ...(a.canWait ? {} : { canWait: false as const }),
      ...(harness ? { harness } : {}),
      communitySkills: [],
    };
  });

  // A draft's triggers have one name each, where every agent's chat is "Chat".
  const taken = new Set<string>();
  const renamed = new Map<string, string>();
  const lostRows = triggersOut.filter((t) => picked(t) && namesRow([t.config.kind === "primitive" && t.config.conditions, t.doneWhen?.rowMeets]));
  const draftTriggers = triggersOut.filter(picked).map((t): SetupDraft["triggers"][number] => {
    const name = unusedName(t.name, taken);
    taken.add(name.toLowerCase());
    if (name !== t.name) renamed.set(t.id, name);
    const wroteIn = t.doneWhen?.wroteIn;
    const rowMeets = withoutRows(t.doneWhen?.rowMeets);
    return {
      name,
      agent: agentName(t.agentId),
      instructions: t.instructions,
      concurrency: t.concurrency,
      rateCap: t.rateCap,
      // A webhook's never goes out (`staying`).
      config: configOf(t.config as Parameters<typeof configOf>[0], of),
      // Off or held here (what arrives waits for a person), or without a condition it had here, which it would start more
      // often without. On here, the draft doesn't say: one that starts by itself is off once made by a Job.
      ...(t.enabled && !t.heldAt && !lostRows.includes(t) ? {} : { enabled: false }),
      ...(wroteIn !== undefined || rowMeets?.length
        ? {
            doneWhen: {
              ...(wroteIn === undefined ? {} : { wroteIn: tableName(wroteIn) }),
              ...(rowMeets?.length ? { rowMeets: rowMeets.map(byName(of)) } : {}),
            },
          }
        : {}),
    };
  });

  const draftWorkflows = workflowsOut
    .filter(picked)
    // Nothing that starts by itself arrives on.
    .map((w) => ({ name: w.name, def: defOf(w.def, of), ...(w.def.trigger.type === "schedule" ? { enabled: false } : {}) }));

  const http = setup.tools.filter((t) => t.kind === "http");
  const exportedTools = http.filter((t) => used.has(t.id) && (t.catalogId ? toolPicked(t) : urlGoes(t)));
  const merged = exportedTools.filter((t) => t.catalogId && exportedTools.find((o) => o.catalogId === t.catalogId) !== t);
  const freer = loosened(exportedAgents, exportedTools);
  const needRow = staysAs("rowRefs");
  const byUrl = exportedTools.filter((t) => !t.catalogId);
  const notes = notesOf([
    ...byUrl.map((t) => `“${t.name}” arrives with only the start of its address: enter its full address on its page under Tools`),
    ...freer.map(loosenedLine),
    ...lostRows.map((t) => `“${renamed.get(t.id) ?? t.name}” lost a condition on a chosen row, so it arrives off: choose the row again, then turn it on`),
    ...needRow.map((name) => `“${name}” needs a chosen row, so it stayed behind: make it again here`),
  ]);
  const draft: SetupDraft = {
    business,
    tables: exportedTables.map((t) => tableOut(t, setup.tables)),
    tools: exportedTools.flatMap((t) => (t.catalogId ? [] : [{ name: t.name, url: originOf(t)!, transport: t.transport! }])),
    agents: draftAgents,
    triggers: draftTriggers,
    workflows: draftWorkflows,
    pages: [],
    ...(notes.length ? { notes } : {}),
  };

  const left: Record<LeftBehindKind, string[]> = {
    signIns: names(exportedTools.filter((t) => t.signIn !== "none")),
    renamedTools: exportedTools.flatMap((t) => {
      const entry = merged.includes(t) ? undefined : entryOf(t);
      return entry && entry.name !== t.name ? [`${t.name} (${entry.name})`] : [];
    }),
    renamedTriggers: triggersOut.flatMap((t) => (renamed.has(t.id) ? [`${t.name} → ${renamed.get(t.id)}`] : [])),
    permissions: freer.map(loosenedLine),
    addresses: names(byUrl),
    urlTools: names(http.filter((t) => !t.catalogId && !exportedTools.includes(t))),
    tools: names([...merged, ...http.filter((t) => t.catalogId && !used.has(t.id)), ...setup.tools.filter((t) => t.kind === "runner")]),
    plugins: names(setup.plugins),
    skills: names(setup.skills),
    pages: setup.pages.map((p) => p.title),
    webhooks: staysAs("webhooks"),
    jobTriggers: staysAs("jobTriggers"),
    stem: stem ? [stem.name, ...staysAs("stem")] : [],
    remake: [
      ...staysAs("remake"),
      ...exportedTables.flatMap((t) => {
        const parent = lostParent(t, setup.tables);
        return parent ? [`${t.name} → ${parent.name}`] : [];
      }),
    ],
    rowConditions: names(lostRows),
    rowRefs: needRow,
    nameField: names(exportedTables.filter(({ fields: [first] }) => first?.name !== "Name" || first.type !== "text")),
    // The file makes ordinary tables: one only managers open here would open to everyone there.
    managersOnly: names(exportedTables.filter((t) => t.managersOnly)),
    consults: exportedAgents.flatMap((a) =>
      a.consults
        .filter((c) => !consultsOf(a).includes(c) || looping.some(([asker, asked]) => asker === a.id && asked === c.agentId))
        .map((c) => `${a.name} → ${agentName(c.agentId)}`),
    ),
    escalations: names(exportedAgents.filter((a) => a.escalations.length)),
    models: names(exportedAgents.filter((a) => a.model !== undefined || a.effort !== undefined || a.modelRule)),
    workspaceKeys: names([...triggersOut.filter((t) => picked(t) && t.workspaceKey), ...workflowsOut.filter((w) => picked(w) && w.schedule?.workspaceKey)]),
    workspaceSettings: setup.settings,
    budgets: names(setup.budgets),
    memory: names(setup.memory),
    rows: names(exportedTables.filter((t) => t.rowCount > 0)),
    people: names(setup.people),
    teams: names(setup.teams),
    harnesses: names([...setup.harnesses, ...setup.runners]),
  };
  const kinds = Object.entries(left) as [LeftBehindKind, string[]][];
  const items = itemsOf(setup, { picked, used, own, triggersOut, workflowsOut });
  return { items, draft, loosened: freer, leftBehind: kinds.flatMap(([kind, names]) => (names.length ? [{ kind, names }] : [])) };
}

const KEY_PREFIX = /(?<![A-Za-z0-9])(?:sk-|sk_live_|ghp_|github_pat_|xoxb-|xoxp-|AKIA|AIza|glpat-)[A-Za-z0-9]/;
const looksLikeKey = (text: string) =>
  KEY_PREFIX.test(text) || (text.match(/[A-Za-z0-9_+/=-]{32,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));

/**
 * The origin of a tool's address, all a file holds of it: a path, a query or a user name may hold a key, and nothing tells which
 * do. A sealed address is stored without its secrets, which no origin holds.
 */
function originOf({ url }: Pick<Setup["tools"][number], "url">): string | undefined {
  const origin = URL.parse(url ?? "")?.origin;
  return origin && origin !== "null" ? origin : undefined;
}

/** A row's id inside a text, as `newId` makes them. */
const ROW_IN_TEXT = /(?<![A-Za-z0-9_])row_[0-9A-Z]{26}(?![A-Za-z0-9])/g;

/**
 * Each text of the draft that looks like it holds a key, or names a row. Neither a choice's id, which the app makes and may read as
 * one.
 */
function flagsIn(value: unknown, path: string[] = []): SetupExport["flags"] {
  if (typeof value === "string") {
    if (path[0] === "tables" && path[4] === "choices" && path[6] === "id") return [];
    // A link to a row may be long enough to read as a key: what is left without the id tells.
    const rest = value.replace(ROW_IN_TEXT, "");
    const kind = looksLikeKey(rest) ? "key" : "row";
    return kind === "key" || rest !== value ? [{ path: path.join("."), kind }] : [];
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => flagsIn(inner, [...path, key]));
}

/** The tools a draft adds, each once: its own, and the catalog entries it names. */
function toolCount({ tools, agents, triggers, workflows }: SetupDraft): number {
  const catalog = [
    ...agents.flatMap((a) => a.tools),
    ...triggers.flatMap((t) => (t.config.kind === "poll" && t.config.catalog ? [`catalog:${t.config.catalog}`] : [])),
    ...workflows.flatMap((w) => w.def.steps.flatMap((s) => (s.type === "tool" ? [s.toolId] : []))),
  ].filter((name) => name.startsWith("catalog:"));
  return tools.length + new Set(catalog).size;
}

/** The limits a draft is over: its items counted here, since the reader counts them only once it finds no other problem. */
function limitsOver(draft: SetupDraft, problems: DraftProblem[]): SetupExport["limits"] {
  const { tables, agents, triggers, workflows } = draft;
  const items =
    tables.reduce((n, t) => n + 1 + t.fields.length + Number(t.primitive), 0) + toolCount(draft) + agents.length + triggers.length + workflows.length;
  const bytes = problems.some((p) => p.path === "draft" && p.problem.includes("bytes as JSON"));
  return [...(items > MAX_ITEMS ? ["items" as const] : []), ...(bytes ? ["bytes" as const] : [])];
}

/** The workspace's setup, or the items of it picked, as a setup draft: the inverse of `previewDraft`. */
async function setupExport(caller: PluginContext, { business, pick }: z.infer<typeof ExportInput>): Promise<SetupExport> {
  const out = draftOf(await readSetup(caller), business, pick);
  // Which harness each agent gets is the next workspace's: any one does to check the draft.
  const preview = previewDraft(out.draft, () => "harness");
  const problems = "problems" in preview ? preview.problems : [];
  return { ...out, flags: flagsIn(out.draft), problems, limits: limitsOver(out.draft, problems) };
}

/** `plugins.exportSetup`: a manager takes the workspace's setup out as a draft. A download, and only it, writes an Audit row, of counts. */
export const exportSetup = permittedTo("plugins")
  .input(ExportInput)
  .handler(({ input, context }) =>
    inSpan(traces, "plugins.exportSetup", {}, errorKind, async (span) => {
      const result = await setupExport(context, input);
      const { draft, leftBehind, flags } = result;
      const counts = {
        tables: draft.tables.length,
        tools: toolCount(draft),
        agents: draft.agents.length,
        triggers: draft.triggers.length,
        workflows: draft.workflows.length,
        leftBehind: leftBehind.reduce((n, l) => n + l.names.length, 0),
        flagged: flags.length,
      };
      span.setAttributes(Object.fromEntries(Object.entries(counts).map(([key, n]) => [`dispand.export.${key}`, n])));
      if (input.download)
        await recordAudit(context.db, {
          ...calledBy(context),
          action: "setup.exported",
          resource: { type: "workspace", id: context.access.workspaceId },
          details: counts,
        });
      return result;
    }),
  );
