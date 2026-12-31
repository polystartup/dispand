import { accessible } from "../access/check.ts";
import { opensWorkflow } from "../workflows/names.ts";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  agentSkills,
  agentTables,
  fields,
  pages,
  pageVersions,
  type PluginCreated,
  tables,
  triggers,
  workflows,
  workflowVersions,
  widgets,
} from "../db/schema.ts";
import { type MessageKey, message } from "../messages/index.ts";
import { tableIdsOf as tablesOfPowers } from "../pages/powers.ts";
import { openAgent, openTrigger, type TriggerReader } from "../triggers/access.ts";
import type { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import { tableIdsOf } from "../workflows/data-steps.ts";
import { agentIdsOf, type DataFilter, type DataStep, type Source, stepTable, type WaitStep, type WorkflowDef } from "../workflows/model.ts";
import { HIDDEN_TABLE } from "./fields.ts";
import { hiddenTables, markedTables, type TableCaller, tableCaller } from "./table-access.ts";

// What names a table only managers open: agents by their tables, triggers by what they watch, workflows by their steps, pages
// by their powers, fields by their links. To name one, and to change or delete what does, is a manager's act, whoever made it.

type Context = Parameters<typeof tableCaller>[0] & { approvedBy?: string };

/** Whose act a save is: the person's, or, for a proposal item a Job makes, its approver's. A Job's own call is no manager's, whatever it opens (`refuseNaming`). */
const saverOf = (context: Context): TableCaller =>
  tableCaller(context.job && context.approvedBy ? { ...context, job: undefined, actorId: context.approvedBy } : context);

/**
 * Refuses with `key` a save that names a table the saver may not open, their role read in the transaction that writes (`db`).
 * One deleted since refuses nobody: what still names it reaches nothing, and whoever made it may mend or delete it.
 */
export async function refuseNaming(db: Db | Tx, context: Context, tableIds: string[], key: MessageKey): Promise<void> {
  const marked = await markedTables(db, context.access.workspaceId, tableIds);
  const refused = context.job && !context.approvedBy ? marked.length > 0 : (await hiddenTables(db, saverOf(context), marked)).size > 0;
  if (refused) throw new ORPCError("FORBIDDEN", message(key));
}

/** The tables these agents of the workspace name one by one. */
export async function tablesOfAgents(db: Db | Tx, workspaceId: string, agentIds: string[]): Promise<string[]> {
  if (agentIds.length === 0) return [];
  const named = await db
    .selectDistinct({ id: agentTables.tableId })
    .from(agentTables)
    .innerJoin(agents, eq(agents.id, agentTables.agentId))
    .where(and(inArray(agentTables.agentId, agentIds), eq(agents.workspaceId, workspaceId)));
  return named.map((t) => t.id);
}

/** Refuses a change of agents, triggers or workflows that reach a table the saver may not open: `tableIds`, and those `agentIds` name. */
export async function refuseChange(db: Db | Tx, context: Context, { agentIds, tableIds = [] }: { agentIds: string[]; tableIds?: string[] }): Promise<void> {
  const named = [...tableIds, ...(await tablesOfAgents(db, context.access.workspaceId, agentIds))];
  await refuseNaming(db, context, named, "data.table.managersOnlyUse");
}

/**
 * Refuses a change of a plugin by someone who may not open a table it made, or one its agents or triggers name: whatever the
 * change reaches, a permission over plugins never opens a table only managers open. Read in the transaction that writes, when it has one.
 */
export async function refusePlugin(db: Db | Tx, context: Context, created: PluginCreated): Promise<void> {
  const ids = created.trigger ?? [];
  const watched = ids.length
    ? await db
        .select({ config: triggers.config, doneWhen: triggers.doneWhen })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(inArray(triggers.id, ids), eq(agents.workspaceId, context.access.workspaceId)))
    : [];
  const tableIds = [...(created.table ?? []), ...watched.flatMap((t) => triggerTables(t.config, t.doneWhen))];
  await refuseChange(db, context, { agentIds: created.agent ?? [], tableIds });
}

/**
 * Refuses a change of a skill package enabled on an agent that names a table the saver may not open: its text is part of what that agent is told.
 * `of`: which agents count, all without it.
 */
export async function refuseSkillChange(db: Db | Tx, context: Context, packageId: string, of?: SQL): Promise<void> {
  const enabled = await db
    .select({ id: agentSkills.agentId })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .where(and(eq(agentSkills.packageId, packageId), of));
  await refuseChange(db, context, { agentIds: enabled.map((a) => a.id) });
}

/** The table a trigger watches, if it is one. */
export const watchedTable = (config: TriggerConfig): string[] => (config.kind === "primitive" ? [config.tableId] : []);

/** The tables a trigger names: the one it watches, and the one its Jobs must write in to be done. */
export const triggerTables = (config: TriggerConfig, doneWhen: DoneWhen | null | undefined): string[] => [
  ...watchedTable(config),
  ...(doneWhen?.wroteIn ? [doneWhen.wroteIn] : []),
];

/** A trigger's check as its reader sees it: a table they may not open is `HIDDEN_TABLE`, and conditions on the watched one's fields left out. */
export function shownDoneWhen(doneWhen: DoneWhen | null, config: TriggerConfig, hidden: Set<string>): DoneWhen | null {
  if (!doneWhen) return null;
  const { wroteIn, rowMeets, passes } = doneWhen;
  const closed = config.kind === "primitive" && hidden.has(config.tableId);
  // A check command names no table: shown to whoever reads the trigger.
  return {
    ...(wroteIn ? { wroteIn: hidden.has(wroteIn) ? HIDDEN_TABLE : wroteIn } : {}),
    ...(rowMeets && !closed ? { rowMeets } : {}),
    ...(passes ? { passes } : {}),
  };
}

/** Refuses a workflow's change from `now` (none for a new one) to `next` (none for a deletion) that reaches a table the saver may not open. */
export async function refuseWorkflow(db: Db | Tx, context: Context, now: WorkflowDef | null, next: WorkflowDef | null): Promise<void> {
  if (now) await refuseChange(db, context, { agentIds: agentIdsOf(now), tableIds: tableIdsOf(now) });
  if (!next) return;
  await refuseNaming(db, context, tableIdsOf(next), "data.table.managersOnlyWorkflow");
  await refuseChange(db, context, { agentIds: agentIdsOf(next) });
}

/** A trigger's config as its reader sees it: a table they may not open is `HIDDEN_TABLE`, and its fields and conditions left out. */
export function shownConfig(config: TriggerConfig, hidden: Set<string>): TriggerConfig {
  if (config.kind !== "primitive" || !hidden.has(config.tableId)) return config;
  // A condition names a field and the value it is compared with: both the table's.
  const { fields: _fields, conditions: _conditions, take, ...rest } = config;
  // Take next shows, but not which of the table's fields orders it.
  return { ...rest, tableId: HIDDEN_TABLE, ...(take ? { take: {} } : {}) };
}

/** A workflow as its reader sees it: a data or wait step on a table they may not open names `HIDDEN_TABLE`, without the values it holds. */
export function shownDef(def: WorkflowDef, hidden: Set<string>): WorkflowDef {
  const emptied = (source: Source): Source => (source.type === "value" ? { ...source, value: "" } : source);
  const filters = (step: { filters: DataFilter[] }) => step.filters.map((f) => ({ ...f, ...(f.value ? { value: emptied(f.value) } : {}) }));
  const waiting = (step: WaitStep): WaitStep =>
    step.waitFor === "row"
      ? { ...step, tableId: HIDDEN_TABLE, filters: filters(step), rowId: emptied(step.rowId) }
      : step.waitFor === "event"
        ? { ...step, tableId: HIDDEN_TABLE, filters: filters(step) }
        : step;
  const shown = (step: DataStep): DataStep => {
    if (step.action === "find-rows") return { ...step, tableId: HIDDEN_TABLE, filters: filters(step) };
    const inputs = step.inputs.map((i) => ({ ...i, source: emptied(i.source) }));
    return step.action === "update-row" ? { ...step, tableId: HIDDEN_TABLE, inputs, rowId: emptied(step.rowId) } : { ...step, tableId: HIDDEN_TABLE, inputs };
  };
  return {
    ...def,
    steps: def.steps.map((s) => (!hidden.has(stepTable(s) ?? "") ? s : s.type === "data" ? shown(s) : s.type === "wait" ? waiting(s) : s)),
  };
}

/**
/**
 * What names the table now, for the manager who marks it: ids and names, of what `reader` may open: a page that shows it by its
 * powers or its widgets, as the agents and triggers. Other people's Private workflows are counted.
 */
export async function usesOf(reader: TriggerReader, workspaceId: string, tableId: string) {
  const { db } = reader;
  const naming = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .innerJoin(agentTables, and(eq(agentTables.agentId, agents.id), eq(agentTables.tableId, tableId)))
    .where(and(eq(agents.workspaceId, workspaceId), openAgent(reader)))
    .orderBy(agents.name, agents.id);
  const watching = await db
    .select({ id: triggers.id, name: triggers.name, agentId: triggers.agentId })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        sql`${triggers.config}->>'kind' = 'primitive'`,
        sql`${triggers.config}->>'tableId' = ${tableId}`,
        openTrigger(reader),
      ),
    )
    .orderBy(triggers.name, triggers.id);
  const current = await db
    .select({ id: workflows.id, name: workflows.name, open: opensWorkflow(reader).mapWith(Boolean), def: workflowVersions.def })
    .from(workflows)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
    .where(and(eq(workflows.workspaceId, workspaceId), isNull(workflows.archivedAt)))
    .orderBy(workflows.name, workflows.id);
  const built = await db
    .selectDistinctOn([pages.id], { id: pages.id, name: pages.title, powers: pageVersions.powers })
    .from(pages)
    .innerJoin(pageVersions, eq(pageVersions.pageId, pages.id))
    .where(and(eq(pages.workspaceId, workspaceId), accessible("page", reader, "view")))
    .orderBy(pages.id, desc(pageVersions.version));
  const showing = await db
    .selectDistinct({ id: pages.id, name: pages.title })
    .from(pages)
    .innerJoin(widgets, and(eq(widgets.pageId, pages.id), eq(widgets.tableId, tableId)))
    .where(and(eq(pages.workspaceId, workspaceId), accessible("page", reader, "view")));
  const links = await db
    .select({ id: fields.id, name: fields.name, tableId: tables.id, table: tables.name })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(and(eq(fields.referencesTableId, tableId), eq(tables.workspaceId, workspaceId)))
    .orderBy(tables.name, fields.position);
  return {
    agents: naming,
    triggers: watching,
    workflows: current.flatMap(({ id, name, open, def }) => {
      const steps = def.steps.flatMap((s) => (stepTable(s) === tableId ? [{ id: s.id, name: s.name }] : []));
      return open && steps.length ? [{ id, name, steps }] : [];
    }),
    // Other people's Private workflows on it: how many, never what they are or their steps.
    privateWorkflows: current.filter(({ open, def }) => !open && def.steps.some((s) => stepTable(s) === tableId)).length,
    pages: [...built.filter((p) => tablesOfPowers(p.powers).includes(tableId)).map(({ id, name }) => ({ id, name })), ...showing].filter(
      (p, i, all) => all.findIndex((q) => q.id === p.id) === i,
    ),
    fields: links,
  };
}
