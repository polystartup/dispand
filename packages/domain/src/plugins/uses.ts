import { everyone } from "../access/kinds.ts";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  agentConsults,
  agents,
  agentSkills,
  agentTables,
  agentTools,
  fields,
  pages,
  pageVersions,
  skillPackages,
  skillPackageTools,
  tables,
  tools,
  triggers,
  widgets,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { tableIdsOf as pageTableIds } from "../pages/powers.ts";
import { tableIdsOf } from "../workflows/data-steps.ts";
import { agentIdsOf } from "../workflows/model.ts";
import { toolIdsOf } from "../workflows/tool-steps.ts";

// What in a workspace refers to what an update of a plugin changes: the list a reader of the
// plugin's release notes judges, never more. Every reference the schema holds is followed: a
// foreign key to an element (`REFERENCES` in `closure.ts`, its `needs`) or an id held in JSON (a
// trigger's config, a workflow's nodes, a page's powers). A test holds the schema to this list.

/** The foreign keys to an element this follows: every `needs` of `REFERENCES`, and a trigger's agent. */
export const FOLLOWED = [
  "agent_consults.consulted_id",
  "agent_skills.package_id",
  "agent_tables.table_id",
  "agent_tools.tool_id",
  "fields.references_table_id",
  "skill_package_tools.tool_id",
  "triggers.agent_id",
  "widgets.table_id",
  "widgets.trigger_id",
];

export type UseKind = "agent" | "trigger" | "workflow" | "table" | "skill" | "page";

/** One thing of the workspace that refers to a changed element (`<kind>:<id>`), through `via`. */
export type PluginUse = {
  element: string;
  use: { kind: UseKind; id: string; name: string; ownerId: string | null };
  via: string;
  /** It is one of the plugin's own elements whose owner changed some of its fields: it doesn't follow the plugin whole. */
  edited: boolean;
};

/** What `pluginUses` reads of an update's plan: its changes and conflicts by element, and its tables' differences. */
export type UsesPlan = {
  /** `removed`: a file of a skill its owner removed, which reaches no agent. */
  changes: { kind: string; id: string; removed?: boolean }[];
  conflicts: { kind: string; id: string }[];
  tables: { tableId: string; changes: { field?: string }[]; fields: { id: string; pluginField: string | null }[] }[];
};

/**
 * Every use, in this workspace, of what the plan changes: its agents, triggers, skill package and
 * tables with a difference, and all its tools, since a tool's server can change while its files
 * don't. An element with a conflict is left out: that has its own flow on the update's screen. So
 * is a use that is one of the plugin's own elements its owner left alone: it follows the plugin.
 */
export async function pluginUses(db: Db | Tx, workspaceId: string, pluginId: string, plan: UsesPlan): Promise<PluginUse[]> {
  const conflicted = new Set(plan.conflicts.map((c) => `${c.kind}:${c.id}`));
  const changed = (kind: string) =>
    [...new Set(plan.changes.filter((c) => c.kind === kind && !c.removed).map((c) => c.id))].filter((id) => !conflicted.has(`${kind}:${id}`));
  const agentIds = changed("agent");
  const skillIds = changed("skill");
  const triggerIds = changed("trigger");
  const pluginTools = await db.select({ id: tools.id }).from(tools).where(eq(tools.pluginId, pluginId));
  const toolIds = [...new Set([...pluginTools.map((t) => t.id), ...changed("tool")])].filter((id) => !conflicted.has(`tool:${id}`));
  const tablePlans = plan.tables.filter((t) => t.changes.length && !conflicted.has(`table:${t.tableId}`));
  const tableIds = tablePlans.map((t) => t.tableId);

  const out: PluginUse[] = [];
  /** A use, unless it is the plugin's own and left alone: an agent made from its template is its owner's in its additional instructions. */
  const add = (
    element: string,
    kind: UseKind,
    row: { id: string; name: string; ownerId: string | null; pluginId?: string | null; overridden?: string[]; extraInstructions?: string },
    via: string,
  ) => {
    const own = row.pluginId === pluginId;
    const edited = own && ((row.overridden?.length ?? 0) > 0 || !!row.extraInstructions);
    if (own && !edited) return;
    out.push({ element, use: { kind, id: row.id, name: row.name, ownerId: row.ownerId }, via, edited });
  };
  const agentCols = { id: agents.id, name: agents.name, ownerId: agents.ownerId, pluginId: agents.pluginId, extraInstructions: agents.extraInstructions };

  // Someone's private agent or trigger is its owner's alone to read and change, and follows no update.
  const open = everyone("agent");
  // Agents: by their skill packages, tools, tables and consults.
  if (skillIds.length)
    for (const r of await db
      .select({ ...agentCols, to: agentSkills.packageId })
      .from(agentSkills)
      .innerJoin(agents, eq(agents.id, agentSkills.agentId))
      .where(and(inArray(agentSkills.packageId, skillIds), open)))
      add(`skill:${r.to}`, "agent", r, "skillPackageIds");
  if (toolIds.length)
    for (const r of await db
      .select({ ...agentCols, to: agentTools.toolId })
      .from(agentTools)
      .innerJoin(agents, eq(agents.id, agentTools.agentId))
      .where(and(inArray(agentTools.toolId, toolIds), open)))
      add(`tool:${r.to}`, "agent", r, "toolIds");
  // An agent on every table names none: what changes in one is no edit of its own.
  if (tableIds.length)
    for (const r of await db
      .select({ ...agentCols, to: agentTables.tableId })
      .from(agentTables)
      .innerJoin(agents, eq(agents.id, agentTables.agentId))
      .where(and(inArray(agentTables.tableId, tableIds), open)))
      add(`table:${r.to}`, "agent", r, "dataTables");
  if (agentIds.length)
    for (const r of await db
      .select({ ...agentCols, to: agentConsults.consultedId })
      .from(agentConsults)
      .innerJoin(agents, eq(agents.id, agentConsults.agentId))
      .where(and(inArray(agentConsults.consultedId, agentIds), open)))
      add(`agent:${r.to}`, "agent", r, "consults");

  // A skill package that requires a tool: a Private one is named to nobody but its owner, so to none here.
  if (toolIds.length)
    for (const r of await db
      .select({
        id: skillPackages.id,
        name: skillPackages.name,
        ownerId: skillPackages.ownerId,
        pluginId: skillPackages.pluginId,
        to: skillPackageTools.toolId,
      })
      .from(skillPackageTools)
      .innerJoin(skillPackages, eq(skillPackages.id, skillPackageTools.packageId))
      .where(and(inArray(skillPackageTools.toolId, toolIds), everyone("skill"))))
      add(`tool:${r.to}`, "skill", r, "requiredTools");

  // Triggers: the agent they start, the tool a poll calls, the table and fields a table change watches.
  const triggerRows = await db
    .select({
      id: triggers.id,
      name: triggers.name,
      ownerId: triggers.ownerId,
      pluginId: triggers.pluginId,
      overridden: triggers.overridden,
      agentId: triggers.agentId,
      config: triggers.config,
    })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(agents.workspaceId, workspaceId), everyone("trigger")));
  for (const t of triggerRows) {
    if (agentIds.includes(t.agentId)) add(`agent:${t.agentId}`, "trigger", t, "agentId");
    if (t.config.kind === "poll" && toolIds.includes(t.config.toolId)) add(`tool:${t.config.toolId}`, "trigger", t, "config.toolId");
    const watched = t.config.kind === "primitive" ? tablePlans.find((p) => p.tableId === (t.config as { tableId: string }).tableId) : undefined;
    if (watched) {
      // The plugin's fields this update changes, by the ids this table gives them.
      const names = new Set(watched.changes.flatMap((c) => (c.field ? [c.field.toLowerCase()] : [])));
      const ids = new Set(watched.fields.filter((f) => f.pluginField !== null && names.has(f.pluginField.toLowerCase())).map((f) => f.id));
      const named = (t.config as { fields?: string[] }).fields ?? [];
      add(`table:${watched.tableId}`, "trigger", t, named.some((id) => ids.has(id)) ? "config.fields" : "config.tableId");
    }
  }

  // Workflows, as their current version names them: agents (steps and a chat start), tools and tables. A Private one, as a private agent, follows no update.
  if (agentIds.length || toolIds.length || tableIds.length) {
    const current = await db
      .select({ id: workflows.id, name: workflows.name, ownerId: workflows.ownerId, def: workflowVersions.def })
      .from(workflows)
      .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt), everyone("workflow")))
      .orderBy(asc(workflows.id));
    for (const w of current) {
      for (const id of agentIdsOf(w.def)) if (agentIds.includes(id)) add(`agent:${id}`, "workflow", w, "step");
      for (const id of toolIdsOf(w.def)) if (toolIds.includes(id)) add(`tool:${id}`, "workflow", w, "step");
      for (const id of tableIdsOf(w.def)) if (tableIds.includes(id)) add(`table:${id}`, "workflow", w, "step");
    }
  }

  // Another table's field that names a changed table's rows. On the plugin's own table, one its owner added is their edit.
  if (tableIds.length)
    for (const r of await db
      .select({
        id: tables.id,
        name: tables.name,
        ownerId: tables.ownerId,
        pluginId: tables.pluginId,
        overridden: sql<string[]>`case when ${fields.pluginField} is null then '["fields"]'::jsonb else '[]'::jsonb end`,
        to: fields.referencesTableId,
      })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(inArray(fields.referencesTableId, tableIds)))
      if (r.id !== r.to) add(`table:${r.to}`, "table", r, "field");

  // Pages: a widget's trigger or table, and what the latest approved version's powers name.
  if (triggerIds.length || tableIds.length) {
    const pageCols = { id: pages.id, name: pages.title, ownerId: pages.ownerId };
    for (const r of await db
      .select({ ...pageCols, triggerId: widgets.triggerId, tableId: widgets.tableId })
      .from(widgets)
      .innerJoin(pages, eq(pages.id, widgets.pageId))
      .where(eq(pages.workspaceId, workspaceId))) {
      if (r.triggerId && triggerIds.includes(r.triggerId)) add(`trigger:${r.triggerId}`, "page", r, "widget");
      if (r.tableId && tableIds.includes(r.tableId)) add(`table:${r.tableId}`, "page", r, "widget");
    }
    const versions = await db
      .select({ ...pageCols, powers: pageVersions.powers })
      .from(pageVersions)
      .innerJoin(pages, eq(pages.id, pageVersions.pageId))
      .where(eq(pages.workspaceId, workspaceId))
      .orderBy(asc(pages.id), desc(pageVersions.version));
    const latest = versions.filter((v, i) => i === 0 || versions[i - 1]!.id !== v.id);
    for (const p of latest) {
      for (const id of p.powers.startAgents ?? []) if (triggerIds.includes(id)) add(`trigger:${id}`, "page", p, "powers");
      for (const id of pageTableIds(p.powers)) if (tableIds.includes(id)) add(`table:${id}`, "page", p, "powers");
    }
  }

  const seen = new Set<string>();
  return out
    .filter((u) => {
      const key = `${u.element}|${u.use.kind}:${u.use.id}|${u.via}`;
      return !seen.has(key) && seen.add(key);
    })
    .sort((a, b) => `${a.element}|${a.use.kind}:${a.use.id}|${a.via}`.localeCompare(`${b.element}|${b.use.kind}:${b.use.id}|${b.via}`));
}
