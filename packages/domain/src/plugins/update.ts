import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agentConsults, agents, agentSkills, agentTables, agentTools, fields, skillPackages, skills, tables, tools, triggers } from "../db/schema.ts";
import { inScope, tableMark } from "../data/table-access.ts";
import type { TableScope } from "../platform/bundles.ts";
import { type AgentRow, agentsWithTables } from "../platform/rights.ts";
import { say, type Text } from "../messages/index.ts";
import { catalogEntry } from "../tools/catalog.ts";
import { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import { hasPlaceholder } from "./components.ts";
import { namesOwnTable, unreadTable } from "./fs.ts";
import { fieldNamed } from "./table-merge.ts";
import { definedConsultMode } from "../agents/consults.ts";
import { definedEscalateMode } from "../agents/escalations.ts";
import { type Overrides, sameValue, type Upstream } from "./overrides.ts";
import type { PluginContents } from "./read-plugin.ts";
import type { PluginDefinitions } from "./definitions.ts";
import { byFieldIds, checkByIds, fieldNames } from "./trigger-fields.ts";

// What an update of a plugin does to one element, and what of it its owner must see first. A
// field its owner left alone follows the plugin; how that reads depends on its class. A change
// that lets an agent do more, or with less asking, or moves where a tool's calls go, is
// `widening`: listed, and applied only once confirmed. Text that steers an agent is `wording`:
// confirmed too, on one line. Anything else is `silent`.

export type UpdatableKind = "agent" | "tool" | "trigger";
export type ChangeClass = "widening" | "wording" | "silent";

/** Each field's class when it changes; a `widening` field that only narrows is silent (`classify`). A test holds every overridable field to one. */
export const FIELD_CLASS: Record<UpdatableKind, Record<string, ChangeClass>> = {
  // An agent's name and description are its owner's: no update writes them.
  agent: {
    systemPrompt: "wording",
    bundles: "widening",
    dataTables: "widening",
    selfLearning: "widening",
    skillPackageIds: "widening",
    toolIds: "widening",
    consults: "widening",
    consultMode: "widening",
    escalateMode: "widening",
    preferAgents: "widening",
  },
  tool: { name: "wording", url: "widening", transport: "widening" },
  trigger: { name: "silent", instructions: "wording", config: "widening", concurrency: "widening", rateCap: "widening", doneWhen: "widening" },
};

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const gains = (before: unknown, after: unknown) => list(after).some((entry) => !list(before).includes(entry));

/** Whether a change of a `widening` field gives more: an entry gained, every table, another consult mode, another address, more Jobs. */
function widens(kind: UpdatableKind, field: string, before: unknown, after: unknown, marked: string[]): boolean {
  if (kind === "agent" && field === "dataTables")
    // One that only managers open is no part of "all": named, it is gained.
    return Array.isArray(after)
      ? (after as string[]).some((id) => !inScope(before as TableScope, { id, managersOnly: marked.includes(id) }))
      : Array.isArray(before);
  if (kind === "agent" && field === "consults") {
    const was = new Set(list(before).map((c) => (c as { agentId: string }).agentId));
    return list(after).some((c) => !was.has((c as { agentId: string }).agentId));
  }
  // Either way: a narrower mode may still reach agents the list doesn't, so the owner confirms every change.
  if (kind === "agent" && (field === "consultMode" || field === "escalateMode" || field === "preferAgents")) return true;
  if (kind === "agent") return gains(before, after);
  if (kind === "trigger" && field === "concurrency") return after === "parallel";
  if (kind === "trigger" && field === "rateCap") return Number(after) > Number(before);
  // A tool's address or transport, a trigger's config: any change is somewhere or something else.
  return true;
}

/** How a change of one field reads on the update's screen. `marked`: the tables only managers open. */
export function classify(kind: UpdatableKind, field: string, before: unknown, after: unknown, marked: string[] = []): ChangeClass {
  const of = FIELD_CLASS[kind][field] ?? "widening";
  if (of !== "widening") return of;
  if (widens(kind, field, before, after, marked)) return "widening";
  // A skill taken off an agent takes what it told the agent with it.
  return kind === "agent" && field === "skillPackageIds" ? "wording" : "silent";
}

type At = { key: string; kind: UpdatableKind; id: string; name: string; field: string };
export type UpdateChange = At & { class: ChangeClass; before: unknown; after: unknown };
export type UpdateConflict = At & { old: unknown; mine: unknown; next: unknown };

/**
 * One element's part of an update to `next` (the plugin's new values of its fields): `changes`
 * are the fields its owner left alone, `conflicts` the ones they overrode that the plugin
 * changed, `set` what the update writes and `upstream` what is kept underneath from then on. A
 * field in `take` is one in conflict whose plugin value the owner takes: it follows, as theirs no more.
 */
export function planElement(
  kind: UpdatableKind,
  element: { id: string; name: string },
  overrides: Overrides,
  current: Record<string, unknown>,
  next: Upstream,
  { take = [], marked = [] }: { take?: string[]; marked?: string[] } = {},
) {
  const old = overrides.upstream ?? {};
  const changes: UpdateChange[] = [];
  const conflicts: UpdateConflict[] = [];
  const set: Record<string, unknown> = {};
  for (const field of Object.keys(FIELD_CLASS[kind])) {
    if (!(field in next) || sameValue(kind, field, old[field], next[field])) continue;
    const at = { key: `${kind}:${element.id}:${field}`, kind, id: element.id, name: element.name, field };
    if (overrides.overridden.includes(field) && !take.includes(field)) {
      conflicts.push({ ...at, old: old[field], mine: current[field], next: next[field] });
      continue;
    }
    set[field] = next[field];
    // A field taken back from an override is shown as the conflict it was, not as a change of its own.
    if (!overrides.overridden.includes(field))
      changes.push({ ...at, class: classify(kind, field, current[field], next[field], marked), before: current[field], after: next[field] });
  }
  return { changes, conflicts, set, upstream: { ...old, ...next } };
}

type Plan = ReturnType<typeof planElement>;
export type ElementPlan = {
  kind: UpdatableKind;
  id: string;
  name: string;
  plan: Plan;
  current: Record<string, unknown>;
  /** The plugin's values kept underneath before this update. */ previous: Upstream | null;
  /** What its definition names that only arrives at a later update: said on the screen. */ later: Text[];
  /** An agent's: the template it follows, by its definition's name. */ template?: string;
  /** An agent's: the tables its template gives it in this version, by id; none when they wait or the template gives every table. */ templateTables?: string[];
};

/** An agent's values as `agents.update` takes them, read now. */
export async function agentValues(db: Db | Tx, agent: AgentRow) {
  const [skillIds, toolIds, consults] = await Promise.all([
    // In a fixed order: an update's token and a conflict's hash these lists as read.
    db.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, agent.id)).orderBy(asc(agentSkills.packageId)),
    db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, agent.id)).orderBy(asc(agentTools.toolId)),
    db.select({ agentId: agentConsults.consultedId }).from(agentConsults).where(eq(agentConsults.agentId, agent.id)).orderBy(asc(agentConsults.consultedId)),
  ]);
  return {
    name: agent.name,
    description: agent.description,
    harnessId: agent.harnessId,
    systemPrompt: agent.systemPrompt,
    extraInstructions: agent.extraInstructions,
    ...(agent.model === null ? {} : { model: agent.model }),
    bundles: agent.bundles,
    dataTables: agent.dataTables,
    selfLearning: agent.selfLearning,
    consultMode: agent.consultMode,
    escalateMode: agent.escalateMode,
    preferAgents: agent.preferAgents,
    skillPackageIds: skillIds.map((s) => s.id),
    toolIds: toolIds.map((t) => t.id),
    consults,
  };
}

const lower = (s: string) => s.toLowerCase();

const found = <T>(values: (T | undefined)[]) => values.filter((v): v is T => v !== undefined);

/**
 * A list of an agent's, after its template's change from `previous` to `next`: what the template drops goes, what it adds
 * comes, and what its owner gave or took away of their own stays so.
 */
export function followed<T>(current: T[], previous: T[], next: T[]): T[] {
  const key = (v: T) => JSON.stringify(v);
  const keys = (list: T[]) => new Set(list.map(key));
  const [was, now, has] = [keys(previous), keys(next), keys(current)];
  const added = next.filter((v) => !was.has(key(v)) && !has.has(key(v)));
  // An entry the template names twice comes once.
  return [...current.filter((v) => now.has(key(v)) || !was.has(key(v))), ...added.filter((v, i) => added.findIndex((w) => key(w) === key(v)) === i)];
}
/** A template's change between the installed version and the next, by field: what an agent made from it next would get. */
export type TemplateChange = { template: string; field: string; class: ChangeClass; before: unknown; after: unknown };

/**
 * What each template the installed version has changes in the next: its instructions are wording, a list that gains an entry
 * (or tables that become all) is widening, as is any change of how it consults or escalates. With no agent of it yet, nothing else
 * shows it: an agent a member makes from it next takes it whole.
 */
export function templateChanges(installed: PluginDefinitions["agents"], next: PluginDefinitions["agents"]): TemplateChange[] {
  const out: TemplateChange[] = [];
  const names = (list: string[]) => new Set(list.map(lower));
  const gains = (was: string[], now: string[]) => [...names(now)].some((n) => !names(was).has(n));
  // A tool by its exact name, as setup resolves it: a catalog id and a server differ by case alone.
  const gainsExactly = (was: string[], now: string[]) => now.some((n) => !was.includes(n));
  for (const d of next) {
    const o = installed.find((a) => lower(a.name) === lower(d.name));
    if (!o) continue;
    const at = (field: string, cls: ChangeClass, before: unknown, after: unknown) => out.push({ template: d.name, field, class: cls, before, after });
    if (o.systemPrompt !== d.systemPrompt) at("systemPrompt", "wording", o.systemPrompt, d.systemPrompt);
    const lists: [string, string[], string[]][] = [
      ["bundles", o.bundles ?? [], d.bundles ?? []],
      ["selfLearning", o.selfLearning ?? [], d.selfLearning ?? []],
      ["skills", o.skills, d.skills],
      ["tools", o.tools, d.tools],
      ["consults", o.consults.map((c) => c.agent), d.consults.map((c) => c.agent)],
    ];
    for (const [field, was, now] of lists) if ((field === "tools" ? gainsExactly : gains)(was, now)) at(field, "widening", was, now);
    // A skill it loses takes its instructions away: as a skill package an agent loses, a change of wording.
    if (!gains(o.skills, d.skills) && gains(d.skills, o.skills)) at("skills", "wording", o.skills, d.skills);
    // Tables left out are all of them: null. All of them, then some by name, waits too: a name may be a table only managers open.
    const [wasTables, nowTables] = [o.tables, d.tables];
    if (Array.isArray(wasTables) !== Array.isArray(nowTables) || (Array.isArray(wasTables) && Array.isArray(nowTables) && gains(wasTables, nowTables)))
      at("tables", "widening", Array.isArray(wasTables) ? wasTables : null, Array.isArray(nowTables) ? nowTables : null);
    for (const field of ["consultMode", "escalateMode", "preferAgents"] as const)
      if ((o[field] ?? null) !== (d[field] ?? null)) at(field, "widening", o[field] ?? null, d[field] ?? null);
  }
  return out;
}

const GRANT_LISTS = ["bundles", "selfLearning", "skillPackageIds", "toolIds", "consults"] as const;
const sameSet = (a: unknown[], b: unknown[]) => {
  const keys = new Set(b.map((v) => JSON.stringify(v)));
  return a.length === b.length && a.every((v) => keys.has(JSON.stringify(v)));
};

/** Each list of the agent's in `next`, its template's change applied to what it has (`followed`); what it has already is no change. */
function followTemplate(previous: Upstream, next: Upstream, current: Record<(typeof GRANT_LISTS)[number] | "dataTables", unknown>) {
  for (const field of [...GRANT_LISTS, "dataTables"] as const) {
    const [was, now, has] = [previous[field], next[field], current[field]];
    // "all" on either side of a table scope is a change of kind, not of entries: the template's stands.
    if (!Array.isArray(was) || !Array.isArray(now) || !Array.isArray(has)) continue;
    const merged = followed<unknown>(has, was, now);
    next[field] = sameSet(merged, has) ? was : merged;
  }
}

/**
 * An agent's tables for `names`, as found now. A name the installed version named too (`was`) that finds nothing may be the owner's
 * table they renamed: the owner's tables the plugin's value held, still there and still on the agent, that none of the installed
 * version's names finds now, stay with it. One the owner took off the agent, or the new version stops naming, doesn't come back.
 */
function tablesOf(
  names: string[],
  at: { tableNamed: (name: string) => string | undefined; ownTable: (name: string) => string | undefined; local: { id: string }[] },
  was: unknown,
  upstream: Upstream | null,
  now: unknown,
): string[] {
  const named = found(names.map(at.tableNamed));
  const before = list(was).filter((n): n is string => typeof n === "string");
  if (!names.some((n) => !at.tableNamed(n) && before.some((b) => lower(b) === lower(n)))) return named;
  const stillNamed = found(before.map((n) => at.tableNamed(n) ?? at.ownTable(n)));
  const kept = list(upstream?.dataTables).filter(
    (id): id is string =>
      typeof id === "string" && !stillNamed.includes(id) && !named.includes(id) && at.local.some((t) => t.id === id) && list(now).includes(id),
  );
  return [...named, ...kept];
}

/** An agent's tables from its template, by id, as it found them (`agent_tables.template_name`): one renamed since is still the template's. */
const givenTables = async (db: Db | Tx, agentId: string) =>
  (
    await db
      .select({ id: agentTables.tableId })
      .from(agentTables)
      .where(and(eq(agentTables.agentId, agentId), isNotNull(agentTables.templateName)))
      .orderBy(asc(agentTables.tableId))
  ).map((t) => t.id);

/** A table's fields, for `fieldNamed`. */
const fieldsOf = (db: Db | Tx, tableId: string) =>
  db.select({ id: fields.id, name: fields.name, pluginField: fields.pluginField }).from(fields).where(eq(fields.tableId, tableId));

/** A plugin's table, by its mark and its component, as an update plans with it (`elementPlans`). */
const MARKED_COMPONENT = { ...tableMark, component: tables.pluginComponent };

/** The workspace's own tables, by their mark and their name. */
const ownTables = (db: Db | Tx, workspaceId: string) =>
  db
    .select({ ...tableMark, name: tables.name })
    .from(tables)
    .where(and(eq(tables.workspaceId, workspaceId), isNull(tables.pluginId)));

/** A plugin's triggers but private ones, which follow no update: what would change shows their settings, their owner's alone. */
const openTriggersOf = (pluginId: string) => and(eq(triggers.pluginId, pluginId), eq(triggers.access, "workspace"));

/** What an agent template gives, its names resolved to ids as a setup resolves them. Its tables are left to the caller. */
function templateGrants(
  t: PluginDefinitions["agents"][number],
  names: {
    skillPackageId: string | undefined;
    installed: string[];
    toolNamed: (name: string) => string | undefined;
    agentNamed: (name: string) => string | undefined;
  },
) {
  return {
    bundles: t.bundles ?? [],
    selfLearning: t.selfLearning ?? [],
    skillPackageIds: names.skillPackageId && t.skills.some((s) => names.installed.includes(s)) ? [names.skillPackageId] : [],
    toolIds: found(t.tools.map(names.toolNamed)),
    consults: t.consults.flatMap((c) => {
      const agentId = names.agentNamed(c.agent);
      return agentId ? [{ agentId }] : [];
    }),
    consultMode: definedConsultMode(t),
    escalateMode: definedEscalateMode(t),
    preferAgents: t.preferAgents ?? false,
  };
}

/** Of a plugin's agents: the oldest the workspace shares of a template, as a setup resolves a consult, and the template each follows. */
function followers(rows: { id: string; access: string; createdAt: Date; pluginComponent: string | null }[]) {
  const oldestFirst = rows.filter((a) => a.access === "workspace").sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  return {
    agentNamed: (name: string) => oldestFirst.find((a) => a.pluginComponent !== null && lower(a.pluginComponent) === lower(name))?.id,
    templateOfAgent: (id: string) => rows.find((a) => a.id === id)?.pluginComponent?.toLowerCase(),
  };
}

/**
 * An agent's consults after its template's change from `o` to `d`, by the templates the consulted agents follow; what it has
 * already is no change (`previous`).
 */
function followConsults(
  o: PluginDefinitions["agents"][number],
  d: PluginDefinitions["agents"][number],
  has: { agentId: string }[],
  previous: unknown,
  { templateOfAgent: templateOf, agentNamed }: ReturnType<typeof followers>,
) {
  const [was, now] = [new Set(o.consults.map((c) => lower(c.agent))), new Set(d.consults.map((c) => lower(c.agent)))];
  const kept = has.filter((c) => {
    const t = templateOf(c.agentId);
    return t === undefined || now.has(t) || !was.has(t);
  });
  const added = [...now]
    .filter((t) => !was.has(t) && !kept.some((c) => templateOf(c.agentId) === t))
    .flatMap((t) => {
      const agentId = agentNamed(t);
      return agentId ? [{ agentId }] : [];
    });
  const merged = [...kept, ...added];
  return sameSet(merged, has) ? previous : merged;
}

/**
 * The plan of every agent, tool and trigger of a plugin for an update to `contents`. A
 * definition's names are resolved to ids as a setup resolves them, by what the plugin's elements
 * are called in it; a name that finds nothing is left out, as a setup makes an agent without it.
 * `take`: the keys of the conflicts whose plugin value the owner takes. `added`: the keys (`agent:`, `primitive:`,
 * `server:` and a name) of what this version adds, which a definition may name before it is set up (`later`).
 */
// definitions.ts's `baseline`, here because a value import of definitions.ts closes a cycle through agents/procedures.ts.
const lastTaken = ({ agents, pending = {} }: Pick<PluginDefinitions, "agents" | "pending">) =>
  agents.map((d) => (Object.hasOwn(pending, d.name.toLowerCase()) ? pending[d.name.toLowerCase()]! : d));

export async function elementPlans(
  db: Db | Tx,
  workspaceId: string,
  plugin: { id: string; layout: string; definitions: Pick<PluginDefinitions, "agents" | "pending"> },
  contents: PluginContents,
  take: string[],
  added: string[] = [],
): Promise<ElementPlan[]> {
  // A plugin is one workspace's: its elements are the rows that name it.
  const mine = (t: { pluginId: AnyPgColumn }) => eq(t.pluginId, plugin.id);
  const [agentRows, toolRows, tableRows, triggerRows, [pkg]] = await Promise.all([
    // In a fixed order: the plans follow it into the update's token.
    agentsWithTables(db).where(mine(agents)).orderBy(asc(agents.id)),
    db.select().from(tools).where(mine(tools)).orderBy(asc(tools.id)),
    db.select(MARKED_COMPONENT).from(tables).where(mine(tables)),
    db.select().from(triggers).where(openTriggersOf(plugin.id)).orderBy(asc(triggers.id)),
    db.select({ id: skillPackages.id }).from(skillPackages).where(mine(skillPackages)),
  ]);
  const taken = (kind: UpdatableKind, id: string) => take.filter((k) => k.startsWith(`${kind}:${id}:`)).map((k) => k.slice(`${kind}:${id}:`.length));
  const plans: ElementPlan[] = [];

  for (const tool of toolRows) {
    const server = contents.mcpServers.find((s) => s.name === tool.pluginComponent);
    // A URL holding the owner's settings stays as they filled it.
    if (server?.type !== "http" || tool.url === null || tool.urlSealed !== null || hasPlaceholder(server.url) || !URL.canParse(server.url)) continue;
    const current = { name: tool.name, url: tool.url, transport: tool.transport };
    plans.push({
      kind: "tool",
      id: tool.id,
      name: tool.name,
      current,
      previous: tool.upstream,
      later: [],
      plan: planElement("tool", tool, tool, current, { url: server.url, transport: server.transport }, { take: taken("tool", tool.id) }),
    });
  }

  // What a definition's names stand for, now.
  const local = await ownTables(db, workspaceId);
  const ownTable = (name: string) => local.find((t) => lower(t.name) === lower(name))?.id;
  const marked = [...tableRows, ...local].flatMap((t) => (t.managersOnly ? [t.id] : []));
  const tableNamed = (name: string) =>
    tableRows.find((t) => t.component !== null && lower(t.component) === lower(name))?.id ?? (namesOwnTable(contents, name) ? ownTable(name) : undefined);
  // An agent's tables stay as they are, as a trigger's config does, while one named may be the table of a file that wasn't read,
  // or is the plugin's, not set up yet, and the agent works on the owner's own of that name until then.
  const waits = (name: string, now: unknown) =>
    !tableNamed(name) && (unreadTable(contents, name) !== undefined || list(now).some((id) => id === ownTable(name)));
  const catalog = await db
    .select({ id: tools.id, catalogId: tools.catalogId })
    .from(tools)
    .where(and(eq(tools.workspaceId, workspaceId), isNotNull(tools.catalogId), eq(tools.signInMode, "shared")))
    .orderBy(asc(tools.createdAt));
  const toolNamed = (name: string) =>
    name.startsWith("catalog:") ? catalog.find((t) => t.catalogId === name.slice("catalog:".length))?.id : firstCopy(toolRows, name)?.id;
  const { agentNamed, templateOfAgent } = followers(agentRows);
  const installed = pkg ? (await db.select({ name: skills.name }).from(skills).where(eq(skills.packageId, pkg.id))).map((s) => s.name) : [];
  const adds = new Set(added.map(lower));
  // What a definition names that isn't there yet: a catalog tool the owner lacks, or an element this version adds. Neither is linked until a later update.
  const later = (element: string, toolNames: string[], agentNames: string[], tableNames: string[]): Text[] => [
    ...[...new Set(toolNames)].flatMap((n) => {
      if (toolNamed(n)) return [];
      if (n.startsWith("catalog:")) return [say("plugins.update.laterCatalog", { element, tool: catalogEntry(n.slice(8))?.name ?? n.slice(8) })];
      return adds.has(`server:${lower(n)}`) ? [say("plugins.update.laterAdded", { element, name: n })] : [];
    }),
    ...agentNames.filter((n) => !agentNamed(n) && adds.has(`agent:${lower(n)}`)).map((name) => say("plugins.update.laterAdded", { element, name })),
    ...tableNames.filter((n) => !tableNamed(n) && adds.has(`primitive:${lower(n)}`)).map((name) => say("plugins.update.laterAdded", { element, name })),
  ];

  const at = { tableNamed, ownTable, local };
  const names = { skillPackageId: pkg?.id, installed, toolNamed, agentNamed };
  // What the agents of each template have: its version they last all took.
  const base = { agents: lastTaken(plugin.definitions) };
  const was = (name: string) => base.agents.find((a) => lower(a.name) === lower(name))?.tables;
  const templateOf = (definitions: Pick<PluginDefinitions, "agents">, name: string | null) =>
    definitions.agents.find((a) => name !== null && lower(a.name) === lower(name));
  for (const agent of agentRows) {
    const current = await agentValues(db, agent);
    const imported = contents.agents.find((a) => a.name === agent.pluginComponent);
    const d = templateOf(contents.definitions, agent.pluginComponent);
    // What the installed version gave it, worked out from its template as the new one is: an agent keeps no copy. Its instructions are
    // locked, so they are the installed version's.
    const o = templateOf(base, agent.pluginComponent);
    const previous: Upstream = {
      ...(o ? { ...templateGrants(o, names), dataTables: Array.isArray(o.tables) ? await givenTables(db, agent.id) : "all" } : {}),
      systemPrompt: agent.systemPrompt,
    };
    const waiting = !!d && Array.isArray(d.tables) && d.tables.some((n) => waits(n, current.dataTables));
    const templateTables = d && Array.isArray(d.tables) && !waiting ? tablesOf(d.tables, at, was(d.name), previous, current.dataTables) : undefined;
    const next: Upstream | null = d
      ? { ...templateGrants(d, names), systemPrompt: d.systemPrompt, ...(waiting ? {} : { dataTables: templateTables ?? "all" }) }
      : imported
        ? { systemPrompt: imported.systemPrompt }
        : null;
    if (d && next) {
      followTemplate(previous, next, current);
      // Consults by template: one the template drops goes, whichever agent of it it was given; one it adds goes to the oldest,
      // unless the agent consults one of that template already.
      if (o && Array.isArray(current.consults)) next.consults = followConsults(o, d, current.consults, previous.consults, { templateOfAgent, agentNamed });
    }
    if (next)
      plans.push({
        kind: "agent",
        id: agent.id,
        name: agent.name,
        ...(agent.pluginComponent ? { template: agent.pluginComponent } : {}),
        ...(templateTables ? { templateTables } : {}),
        current,
        previous,
        later: later(agent.name, d?.tools ?? [], d?.consults.map((c) => c.agent) ?? [], d && Array.isArray(d.tables) ? d.tables : []),
        // Nothing of it is overridden: what the plugin locks is the plugin's, and the rest follows its template.
        plan: planElement("agent", agent, { upstream: previous, overridden: [] }, current, next, { marked }),
      });
  }

  for (const trigger of triggerRows) {
    const d = contents.definitions.triggers.find((t) => trigger.pluginComponent !== null && lower(t.name) === lower(trigger.pluginComponent));
    // A definition that names another agent now is another trigger: this one is dropped, not moved.
    if (!d || templateOfAgent(trigger.agentId) !== lower(d.agent)) continue;
    const next: Upstream = { name: d.name, instructions: d.instructions ?? "", concurrency: d.concurrency ?? "parallel", rateCap: d.rateCap ?? 60 };
    let config: unknown = d.config;
    // Its check: none when the definition has none; what can't be resolved now leaves it as it is.
    const wroteIn = d.doneWhen?.wroteIn === undefined ? undefined : tableNamed(d.doneWhen.wroteIn);
    const resolves = d.doneWhen?.wroteIn === undefined || wroteIn !== undefined;
    let check: unknown = !d.doneWhen ? null : resolves ? checkByIds(d.doneWhen, {}, wroteIn, []) : undefined;
    if (d.config.kind === "primitive") {
      const tableId = tableNamed(d.config.table);
      const named = fieldNames(d.config, d.doneWhen);
      const rows = tableId && named.length ? await fieldsOf(db, tableId) : [];
      const ids = named.map((n) => fieldNamed(rows, n)?.id);
      // The config's own fields come first: a check's field not there yet holds back the check only.
      const own = fieldNames(d.config).length;
      config = tableId && found(ids.slice(0, own)).length === own ? byFieldIds(d.config, tableId, ids) : undefined;
      if (d.doneWhen) check = config && resolves && found(ids).length === ids.length ? checkByIds(d.doneWhen, d.config, wroteIn, ids) : undefined;
    } else if (d.config.kind === "poll") {
      const { server, catalog: entry, ...rest } = d.config;
      const toolId = toolNamed(server ?? `catalog:${entry}`);
      config = toolId ? { ...rest, toolId } : undefined;
    }
    // As `triggers.create` stored it: with its defaults. What can't be resolved now leaves the config as it is.
    const parsed = config === undefined ? undefined : TriggerConfig.safeParse(config);
    if (parsed?.success) next.config = parsed.data;
    const parsedCheck = check === undefined ? undefined : DoneWhen.nullable().safeParse(check);
    // A trigger made before plugins carried checks has none underneath: its own check, or none, stays its own.
    if (parsedCheck?.success && ("doneWhen" in (trigger.upstream ?? {}) || (trigger.doneWhen === null && parsedCheck.data !== null)))
      next.doneWhen = parsedCheck.data;
    const current = {
      name: trigger.name,
      instructions: trigger.instructions,
      concurrency: trigger.concurrency,
      rateCap: trigger.rateCap,
      config: trigger.config,
      doneWhen: trigger.doneWhen,
    };
    plans.push({
      kind: "trigger",
      id: trigger.id,
      name: trigger.name,
      current,
      previous: trigger.upstream,
      later: later(
        trigger.name,
        d.config.kind === "poll" ? [d.config.server ?? `catalog:${d.config.catalog}`] : [],
        [],
        [...(d.config.kind === "primitive" ? [d.config.table] : []), ...(d.doneWhen?.wroteIn === undefined ? [] : [d.doneWhen.wroteIn])],
      ),
      plan: planElement("trigger", trigger, trigger, current, next, { take: taken("trigger", trigger.id) }),
    });
  }
  return plans;
}

// shortcut: the plugin's own agents and triggers take its first copy of a server (as set-up does), not their runner's; resolve by the agent's runner if plugins ship agents for several runners.
export function firstCopy<T extends { pluginComponent: string | null; createdAt: Date }>(rows: T[], server: string): T | undefined {
  return rows.filter((t) => t.pluginComponent === server).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
}
