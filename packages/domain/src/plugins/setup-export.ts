import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { members } from "../agents/escalations.ts";
import { agents } from "../agents/procedures.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { ROW_ID } from "../data/fields.ts";
import { tables, unusedName } from "../data/tables.ts";
import { workspaces } from "../db/schema.ts";
import { harnesses } from "../harnesses/procedures.ts";
import { errorKind } from "../log.ts";
import { memoriesRouter } from "../memory/procedures.ts";
import { pages } from "../pages/procedures.ts";
import { MAX_ITEMS } from "../platform/proposals.ts";
import { managerProcedure } from "../rpc/context.ts";
import { runners } from "../runners/procedures.ts";
import { skills } from "../skills/procedures.ts";
import { agentLimitsOf, DEFAULT_JOB_LIMIT_CENTS, limitsOf, triggerLimitsOf } from "../spending/limits.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { catalogEntry, declaredActions, defaultDisabled, defaultUnasked } from "../tools/catalog.ts";
import { pollableNames } from "../tools/pollable.ts";
import { tools } from "../tools/procedures.ts";
import { JOB } from "../triggers/model.ts";
import { triggers } from "../triggers/procedures.ts";
import { agentIdsOf, dataSources, type WorkflowDef } from "../workflows/model.ts";
import { workflows } from "../workflows/procedures.ts";
import type { PluginContext } from "./common.ts";
import { type DraftProblem, previewDraft, SetupDraft } from "./setup-draft.ts";

// The way out of a workspace's setup: `readSetup` reads it, `draftOf` writes it as the draft
// `previewDraft` reads, with names where the workspace has ids. What a draft has no place for is
// listed by name, never dropped in silence.

const traces = tracer("plugins");

/**
 * What an export doesn't carry:
 * `signIns` the exported tools to sign in to, or give a key, again; `addresses` those whose address lost its secret part;
 * `renamedTools` those of the catalog, which come back under the catalog's name; `permissions` the agents and tools whose
 * choices (Run, Ask or Off, an action turned off, what polls may read) aren't the defaults they come back with;
 * `urlTools` added by URL, that nothing exported uses; `tools` the catalog's likewise, a runner's, and every other tool of a
 * catalog entry (a draft names an entry once);
 * `jobTriggers` started by other agents' Jobs; `stem` the built-in agent, its triggers and the workflows that use it (each
 * workspace has its own); `remake` the triggers and workflows whose tool or table wouldn't take them there as the setup is
 * applied; `rowRefs` those that name a row by its id: a trigger goes out without that condition, off, anything else stays;
 * `nameField` the tables whose first field isn't the Name text field every table is made with; `consults` those that close a loop;
 * `budgets` whose budget or limit per Job a person set; `memory` never anyone's private one; `rows` the tables that hold
 * rows and their files; `people` with their roles and what they approved; `harnesses` with the runners.
 */
type LeftBehindKind =
  | "signIns"
  | "addresses"
  | "renamedTools"
  | "permissions"
  | "urlTools"
  | "tools"
  | "skills"
  | "pages"
  | "webhooks"
  | "jobTriggers"
  | "stem"
  | "remake"
  | "rowRefs"
  | "nameField"
  | "consults"
  | "budgets"
  | "memory"
  | "rows"
  | "people"
  | "harnesses";

export type SetupExport = {
  draft: SetupDraft;
  leftBehind: { kind: LeftBehindKind; names: string[] }[];
  /** Where in the draft a text looks like it holds a key: never the text itself. */
  flags: { path: string }[];
  /** `previewDraft`'s own, on this draft. */
  problems: DraftProblem[];
  /** The draft's limits it is over. */
  limits: ("items" | "bytes")[];
};

const ExportInput = z.object({
  business: SetupDraft.shape.business,
  /** The ids of the tables, tools, agents, triggers and workflows to export; all of them when left out. */
  pick: z.array(z.string().max(64)).max(2000).optional(),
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
  return {
    tables: await Promise.all(tableRows.map(async (t) => ({ ...(await call(tables.get, { id: t.id }, at)), rowCount: t.rowCount }))),
    tools: await Promise.all(
      toolRows.map(async (t) => ({ ...t, polled: (await call(tools.pollable, { id: t.id }, at)).flatMap((a) => (a.allowed ? [a.name] : [])) })),
    ),
    agents: await Promise.all(
      agentRows.map(async (a) => ({ ...(await call(agents.get, { id: a.id }, at)), permissions: await call(agents.toolAsk, { id: a.id }, at) })),
    ),
    triggers: triggerRows,
    workflows: await Promise.all(asMade(await call(workflows.list, undefined, at)).map((w) => call(workflows.get, { id: w.id }, at))),
    harnesses: await call(harnesses.list, undefined, at),
    runners: await call(runners.list, undefined, at),
    skills: (await call(skills.list, undefined, at)).filter((s) => !s.builtIn),
    pages: await call(pages.list, undefined, at),
    memory: (await Promise.all(scopes.map((where) => call(memoriesRouter.list, where, at)))).flatMap((m) => m.entries),
    budgets: [
      ...(limits.budgetSet || limits.jobLimitCents !== DEFAULT_JOB_LIMIT_CENTS ? [workspace!] : []),
      ...(await limited(agentRows, (id) => agentLimitsOf(db, workspaceId, id))),
      ...(await limited(triggerRows, (id) => triggerLimitsOf(db, workspaceId, id, new Date()))),
    ],
    people: await members(db, workspaceId),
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

/** Whether two lists hold the same names. */
const sameNames = (a: string[], b: string[]) => a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

type Trigger = Setup["triggers"][number];
type Workflow = Setup["workflows"][number];

/** Why a trigger or a workflow stays behind, as the kind it is listed under, or null when it goes out. */
function staying(setup: Setup) {
  const stem = setup.agents.find((a) => a.builtIn);
  const entryNamed = (toolId: string) => entryOf(setup.tools.find((t) => t.id === toolId));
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
      return !reads(config.tableId) || onRetyped(config.conditions) || onRetyped(doneWhen?.rowMeets) ? "remake" : null;
    }
    if (config.kind !== "poll") return null;
    // As `pollProblem` refuses it of a tool just added from the catalog, given to the agent with its defaults.
    const entry = entryNamed(config.toolId);
    const tool = entry && { catalogId: entry.id, actions: declaredActions(entry), disabled: defaultDisabled(entry), pollable: entry.pollable ?? null };
    const holds = agent.tools.some((t) => t.toolId === config.toolId && t.explicit);
    if (!tool || !holds || !pollableNames(tool).includes(config.action) || !defaultUnasked(tool).includes(config.action)) return "remake";
    return namesRow(config.arguments) ? "rowRefs" : null;
  };

  const workflow = ({ def }: Workflow): LeftBehindKind | null => {
    if (stem && agentIdsOf(def).includes(stem.id)) return "stem";
    for (const s of def.steps) {
      if (s.type === "tool" && s.toolId && !entryNamed(s.toolId)?.actions.some((a) => a.name === s.action)) return "remake";
      if (s.type === "data" && onRetyped(s.action === "find-rows" ? s.filters : s.inputs)) return "remake";
    }
    // Without its row, a step would write or find other rows than it does here: the whole workflow stays.
    const sources = def.steps.flatMap((s) => (s.type === "data" ? dataSources(s) : s.type === "tool" ? s.inputs : []).map((i) => i.source));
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

/** The exported agents and tools whose choices about actions aren't those an applied setup gives them. */
function permissionsSet(agents: Setup["agents"], tools: Setup["tools"]): string[] {
  const differs = (a: Setup["agents"][number]) =>
    a.permissions.some(({ toolId, actions }) => {
      const tool = tools.find((t) => t.id === toolId);
      if (!tool || !a.tools.some((t) => t.toolId === toolId && t.explicit)) return false;
      const unasked = defaultUnasked(tool);
      return actions.some((x) => x.permission !== (unasked.includes(x.name) ? "run" : "ask"));
    });
  const changed = (t: Setup["tools"][number]) => {
    const entry = entryOf(t);
    return (
      !sameNames(t.disabled, defaultDisabled(entry ?? {})) || !sameNames(t.polled, pollableNames({ pollable: entry?.pollable ?? null, actions: t.actions }))
    );
  };
  return names([...agents.filter(differs), ...tools.filter(changed)]);
}

/**
 * A table as a draft has it: its fields but Name, which every table is made with. Its parent field comes first of those
 * naming the same table, as a setup's parent is the first that does.
 */
function tableOut({ name, primitive, fields, parent }: Setup["tables"][number], tableName: (id: string) => string): SetupDraft["tables"][number] {
  const out = fields.filter((f) => !same(f.name, "Name"));
  // None for a Name field made into a reference: it comes back as text.
  const held = parent && out.find((f) => f.id === parent.fieldId);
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

/** The setup's picked items as a draft, and what it leaves behind. Pure. */
function draftOf(setup: Setup, business: string, pick: string[] | undefined): Pick<SetupExport, "draft" | "leftBehind"> {
  const picked = (item: { id: string }) => !pick || pick.includes(item.id);
  // An id that names nothing any more becomes "", which the draft's reader refuses where it stands.
  const nameIn = (rows: Named[]) => (id: string) => rows.find((r) => r.id === id)?.name ?? "";
  const tableName = nameIn(setup.tables);
  const fieldName = nameIn(setup.tables.flatMap((t) => t.fields));
  const agentName = nameIn(setup.agents);
  const byName = <F extends { fieldId: string }>(f: F): F => ({ ...f, fieldId: fieldName(f.fieldId) });

  // A catalog entry's tools go out as one: any of them picked, all are.
  const toolPicked = (t: Setup["tools"][number]) => picked(t) || setup.tools.some((o) => t.catalogId !== null && o.catalogId === t.catalogId && picked(o));
  const used = new Set<string>();
  // A catalog tool unticked goes by its plain name, which the reader doesn't find.
  const toolName = (id: string) => {
    used.add(id);
    const tool = setup.tools.find((t) => t.id === id);
    return tool?.catalogId && toolPicked(tool) ? `catalog:${tool.catalogId}` : (tool?.name ?? "");
  };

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
    const reaches = setup.tools.filter((t) => t.kind === "http" && a.tools.some((has) => has.toolId === t.id && has.explicit));
    const consulted = own.filter((o) => consultsOf(a).some((c) => c.agentId === o.id) && !looping.some(([asker, asked]) => asker === a.id && asked === o.id));
    const harness = setup.harnesses.find((h) => h.id === a.harnessId)?.type;
    return {
      name: a.name,
      description: a.description,
      systemPrompt: a.systemPrompt,
      ...(a.bundles.length ? { bundles: a.bundles } : {}),
      ...(a.selfLearning.length ? { selfLearning: a.selfLearning } : {}),
      tables: a.dataTables === "all" ? "all" : setup.tables.filter((t) => a.dataTables.includes(t.id)).map((t) => t.name),
      tools: [...new Set(reaches.map((t) => toolName(t.id)))],
      consults: consulted.map((o) => ({ agent: o.name })),
      consultMode: a.consultMode,
      escalateMode: a.escalateMode,
      preferAgents: a.preferAgents,
      ...(harness ? { harness } : {}),
      communitySkills: [],
    };
  });

  type Config = SetupDraft["triggers"][number]["config"];
  const withoutRows = <F extends { value?: string }>(filters: F[] | undefined) => filters?.filter((f) => !namesRow(f.value));
  /** A trigger's config by names. */
  const configOf = (config: Exclude<Trigger["config"], { kind: "webhook" }>): Config => {
    if (config.kind === "poll") {
      const { toolId, ...rest } = config;
      const name = toolName(toolId);
      return { ...rest, ...(name.startsWith("catalog:") ? { catalog: name.slice("catalog:".length) } : { server: name }) };
    }
    if (config.kind !== "primitive") return config;
    const { tableId, fields, operations, kind } = config;
    const conditions = withoutRows(config.conditions);
    return {
      kind,
      table: tableName(tableId),
      // On a table, a row's operations only (`operationsOf`).
      operations: operations as Extract<Config, { kind: "primitive" }>["operations"],
      ...(fields ? { fields: fields.map(fieldName) } : {}),
      ...(conditions?.length ? { conditions: conditions.map(byName) } : {}),
    };
  };
  // A draft's triggers have one name each, where every agent's chat is "Chat".
  const taken = new Set<string>();
  const lostRows = triggersOut.filter((t) => picked(t) && namesRow([t.config.kind === "primitive" && t.config.conditions, t.doneWhen?.rowMeets]));
  const draftTriggers = triggersOut.filter(picked).map((t): SetupDraft["triggers"][number] => {
    const name = unusedName(t.name, taken);
    taken.add(name.toLowerCase());
    const wroteIn = t.doneWhen?.wroteIn;
    const rowMeets = withoutRows(t.doneWhen?.rowMeets);
    return {
      name,
      agent: agentName(t.agentId),
      instructions: t.instructions,
      concurrency: t.concurrency,
      rateCap: t.rateCap,
      // A webhook's never goes out (`staying`).
      config: configOf(t.config as Parameters<typeof configOf>[0]),
      // Off here, or without a condition it had here, which it would start more often without. On here, the draft doesn't
      // say: one that starts by itself is off once made by a Job.
      ...(t.enabled && !lostRows.includes(t) ? {} : { enabled: false }),
      ...(wroteIn !== undefined || rowMeets?.length
        ? { doneWhen: { ...(wroteIn === undefined ? {} : { wroteIn: tableName(wroteIn) }), ...(rowMeets?.length ? { rowMeets: rowMeets.map(byName) } : {}) } }
        : {}),
    };
  });

  const byNames = ({ trigger, steps, edges }: WorkflowDef): WorkflowDef => ({
    trigger: trigger.field.type === "chat" ? { type: "manual", field: { ...trigger.field, agentId: agentName(trigger.field.agentId) } } : trigger,
    steps: steps.map((s) => {
      if (s.type === "agent") return { ...s, agentId: agentName(s.agentId) };
      if (s.type === "tool") return { ...s, toolId: toolName(s.toolId) };
      if (s.type !== "data") return s;
      const tableId = tableName(s.tableId);
      return s.action === "find-rows" ? { ...s, tableId, filters: s.filters.map(byName) } : { ...s, tableId, inputs: s.inputs.map(byName) };
    }),
    edges,
  });
  const draftWorkflows = workflowsOut
    .filter(picked)
    .map((w) => ({ name: w.name, def: byNames(w.def), ...(w.schedule && !w.schedule.enabled ? { enabled: false } : {}) }));

  const http = setup.tools.filter((t) => t.kind === "http");
  const exportedTools = http.filter((t) => used.has(t.id) && toolPicked(t));
  const merged = exportedTools.filter((t) => t.catalogId && exportedTools.find((o) => o.catalogId === t.catalogId) !== t);
  const unused = http.filter((t) => !used.has(t.id));
  const draft: SetupDraft = {
    business,
    tables: exportedTables.map((t) => tableOut(t, tableName)),
    tools: exportedTools.flatMap((t) => (t.catalogId ? [] : [{ name: t.name, url: t.url!, transport: t.transport! }])),
    agents: draftAgents,
    triggers: draftTriggers,
    workflows: draftWorkflows,
    pages: [],
  };

  const left: Record<LeftBehindKind, string[]> = {
    signIns: names(exportedTools.filter((t) => t.signIn !== "none")),
    addresses: names(exportedTools.filter((t) => t.urlSet)),
    renamedTools: exportedTools.flatMap((t) => {
      const entry = merged.includes(t) ? undefined : entryOf(t);
      return entry && entry.name !== t.name ? [`${t.name} (${entry.name})`] : [];
    }),
    permissions: permissionsSet(exportedAgents, exportedTools),
    urlTools: names(unused.filter((t) => !t.catalogId)),
    tools: names([...merged, ...unused.filter((t) => t.catalogId), ...setup.tools.filter((t) => t.kind === "runner")]),
    skills: names(setup.skills),
    pages: setup.pages.map((p) => p.title),
    webhooks: staysAs("webhooks"),
    jobTriggers: staysAs("jobTriggers"),
    stem: stem ? [stem.name, ...staysAs("stem")] : [],
    remake: staysAs("remake"),
    rowRefs: [...names(lostRows), ...staysAs("rowRefs")],
    nameField: names(exportedTables.filter(({ fields: [first] }) => first?.name !== "Name" || first.type !== "text")),
    consults: looping.map(([asker, asked]) => `${agentName(asker)} → ${agentName(asked)}`),
    budgets: names(setup.budgets),
    memory: names(setup.memory),
    rows: names(exportedTables.filter((t) => t.rowCount > 0)),
    people: names(setup.people),
    harnesses: names([...setup.harnesses, ...setup.runners]),
  };
  const kinds = Object.entries(left) as [LeftBehindKind, string[]][];
  return { draft, leftBehind: kinds.flatMap(([kind, names]) => (names.length ? [{ kind, names }] : [])) };
}

const KEY_PREFIX = /(?<![A-Za-z0-9])(?:sk-|sk_live_|ghp_|github_pat_|xoxb-|xoxp-|AKIA|AIza|glpat-)[A-Za-z0-9]/;
const looksLikeKey = (text: string) =>
  KEY_PREFIX.test(text) || (text.match(/[A-Za-z0-9_+/=-]{32,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));

/** Whether a segment of the URL's path reads as a token: 16 characters or more, letters and digits. Its query's secrets never go out. */
const tokenInPath = (url: string) =>
  (URL.parse(url)?.pathname ?? "").split("/").some((part) => /^[\w~.%+=-]{16,}$/.test(part) && /[A-Za-z]/.test(part) && /\d/.test(part));

/** The path of each text of `value` that looks like it holds a key. */
function flagsIn(value: unknown, path: string[] = []): { path: string }[] {
  const address = path[0] === "tools" && path[2] === "url";
  if (typeof value === "string") return looksLikeKey(value) || (address && tokenInPath(value)) ? [{ path: path.join(".") }] : [];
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
  const { draft, leftBehind } = draftOf(await readSetup(caller), business, pick);
  // Which harness each agent gets is the next workspace's: any one does to check the draft.
  const preview = previewDraft(draft, () => "harness");
  const problems = "problems" in preview ? preview.problems : [];
  return { draft, leftBehind, flags: flagsIn(draft), problems, limits: limitsOver(draft, problems) };
}

/** `plugins.exportSetup`: a manager takes the workspace's setup out as a draft. It changes nothing but its Audit row, of counts. */
export const exportSetup = managerProcedure.input(ExportInput).handler(({ input, context }) =>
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
    await recordAudit(context.db, {
      ...calledBy(context),
      action: "setup.exported",
      resource: { type: "workspace", id: context.access.workspaceId },
      details: counts,
    });
    return result;
  }),
);
