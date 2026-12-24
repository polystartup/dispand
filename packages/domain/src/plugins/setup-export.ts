import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { members } from "../agents/escalations.ts";
import { agents } from "../agents/procedures.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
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
import { tools } from "../tools/procedures.ts";
import { JOB } from "../triggers/model.ts";
import { triggers } from "../triggers/procedures.ts";
import type { WorkflowDef } from "../workflows/model.ts";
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
 * `tools` a runner's, those nothing exported uses, and every other tool of a catalog entry (a draft names an entry once);
 * `jobTriggers` started by other agents' Jobs; `stem` the built-in agent and its triggers (each workspace has its own);
 * `budgets` whose budget or limit per Job a person set; `memory` never anyone's private one; `rows` the tables that hold
 * rows and their files; `people` with their roles and what they approved; `harnesses` with the runners.
 */
type LeftBehindKind =
  "signIns" | "addresses" | "tools" | "skills" | "pages" | "webhooks" | "jobTriggers" | "stem" | "budgets" | "memory" | "rows" | "people" | "harnesses";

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
  return {
    tables: await Promise.all(tableRows.map(async (t) => ({ ...(await call(tables.get, { id: t.id }, at)), rowCount: t.rowCount }))),
    tools: await call(tools.list, undefined, at),
    agents: await Promise.all(agentRows.map((a) => call(agents.get, { id: a.id }, at))),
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

/** The setup's picked items as a draft, and what it leaves behind. Pure. */
function draftOf(setup: Setup, business: string, pick: string[] | undefined): Pick<SetupExport, "draft" | "leftBehind"> {
  const picked = (item: { id: string }) => !pick || pick.includes(item.id);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  // An id that names nothing any more becomes "", which the draft's reader refuses where it stands.
  const nameIn = (rows: Named[]) => (id: string) => rows.find((r) => r.id === id)?.name ?? "";
  const tableName = nameIn(setup.tables);
  const fieldName = nameIn(setup.tables.flatMap((t) => t.fields));
  const agentName = nameIn(setup.agents);
  const byName = <F extends { fieldId: string }>(f: F): F => ({ ...f, fieldId: fieldName(f.fieldId) });

  const used = new Set<string>();
  // A catalog tool unticked goes by its plain name, which the reader doesn't find.
  const toolName = (id: string) => {
    used.add(id);
    const tool = setup.tools.find((t) => t.id === id);
    return tool?.catalogId && picked(tool) ? `catalog:${tool.catalogId}` : (tool?.name ?? "");
  };

  const stem = setup.agents.find((a) => a.builtIn);
  const own = setup.agents.filter((a) => a !== stem);
  const exportedTables = setup.tables.filter(picked);

  const draftTables = exportedTables.map((t): SetupDraft["tables"][number] => ({
    name: t.name,
    primitive: t.primitive,
    // Every table is made with its Name field.
    fields: t.fields
      .filter((f) => !same(f.name, "Name"))
      .map((f) => ({
        name: f.name,
        type: f.type,
        ...(f.choices.length ? { choices: f.choices } : {}),
        ...(f.referencesTableId ? { references: tableName(f.referencesTableId) } : {}),
      })),
    ...(t.parent ? { parent: { field: fieldName(t.parent.fieldId), required: t.parent.required } } : {}),
  }));

  const draftAgents = own.filter(picked).map((a): SetupDraft["agents"][number] => {
    const reaches = setup.tools.filter((t) => t.kind === "http" && a.tools.some((has) => has.toolId === t.id && has.explicit));
    const consulted = own.filter((o) => a.consults.some((c) => c.agentId === o.id && !c.inactive));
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
  /** A trigger's config by names, or null for one a draft can't hold: a webhook's, or on other agents' Jobs. */
  const configOf = (config: Setup["triggers"][number]["config"]): Config | null => {
    if (config.kind === "webhook" || (config.kind === "primitive" && config.tableId === JOB)) return null;
    if (config.kind === "poll") {
      const { toolId, ...rest } = config;
      const name = toolName(toolId);
      return { ...rest, ...(name.startsWith("catalog:") ? { catalog: name.slice("catalog:".length) } : { server: name }) };
    }
    if (config.kind !== "primitive") return config;
    const { tableId, fields, conditions, operations, kind } = config;
    return {
      kind,
      table: tableName(tableId),
      // On a table, a row's operations only (`operationsOf`).
      operations: operations as Extract<Config, { kind: "primitive" }>["operations"],
      ...(fields ? { fields: fields.map(fieldName) } : {}),
      ...(conditions ? { conditions: conditions.map(byName) } : {}),
    };
  };
  // A draft's triggers have one name each, where every agent's chat is "Chat".
  const taken = new Set<string>();
  const draftTriggers = setup.triggers
    .filter((t) => t.agentId !== stem?.id && picked(t))
    .flatMap((t): SetupDraft["triggers"] => {
      const config = configOf(t.config);
      if (!config) return [];
      const name = unusedName(t.name, taken);
      taken.add(name.toLowerCase());
      const { wroteIn, rowMeets } = t.doneWhen ?? {};
      return [
        {
          name,
          agent: agentName(t.agentId),
          instructions: t.instructions,
          concurrency: t.concurrency,
          rateCap: t.rateCap,
          config,
          // One that starts by itself is off once made; a chat or a button is on unless the draft says otherwise.
          ...(t.kind === "manual" && !t.enabled ? { enabled: false } : {}),
          ...(t.doneWhen
            ? { doneWhen: { ...(wroteIn === undefined ? {} : { wroteIn: tableName(wroteIn) }), ...(rowMeets ? { rowMeets: rowMeets.map(byName) } : {}) } }
            : {}),
        },
      ];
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
  const draftWorkflows = setup.workflows.filter(picked).map((w) => ({ name: w.name, def: byNames(w.def) }));

  const http = setup.tools.filter((t) => t.kind === "http" && picked(t));
  const exportedTools = http.filter((t) => used.has(t.id));
  const merged = exportedTools.filter((t) => t.catalogId && exportedTools.find((o) => o.catalogId === t.catalogId) !== t);
  const draft: SetupDraft = {
    business,
    tables: draftTables,
    tools: exportedTools.flatMap((t) => (t.catalogId ? [] : [{ name: t.name, url: t.url!, transport: t.transport! }])),
    agents: draftAgents,
    triggers: draftTriggers,
    workflows: draftWorkflows,
    pages: [],
  };

  const left: Record<LeftBehindKind, string[]> = {
    signIns: names(exportedTools.filter((t) => t.signIn !== "none")),
    addresses: names(exportedTools.filter((t) => t.urlSet)),
    tools: names([...merged, ...http.filter((t) => !used.has(t.id)), ...setup.tools.filter((t) => t.kind === "runner")]),
    skills: names(setup.skills),
    pages: setup.pages.map((p) => p.title),
    webhooks: names(setup.triggers.filter((t) => t.kind === "webhook")),
    jobTriggers: names(setup.triggers.filter((t) => t.agentId !== stem?.id && t.config.kind === "primitive" && t.config.tableId === JOB)),
    stem: stem ? names([stem, ...setup.triggers.filter((t) => t.agentId === stem.id && t.kind !== "webhook")]) : [],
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
const looksLikeKey = (text: string) => KEY_PREFIX.test(text) || (text.match(/[A-Za-z0-9_-]{32,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));

/** The path of each text of `value` that looks like it holds a key. */
function flagsIn(value: unknown, path: string[] = []): { path: string }[] {
  if (typeof value === "string") return looksLikeKey(value) ? [{ path: path.join(".") }] : [];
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
