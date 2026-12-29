import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agents as agentsTable,
  agentTables,
  agentSkills,
  agentTools,
  fields as fieldsTable,
  plugins as pluginsTable,
  skillPackages,
  skillPackageTools,
  skillFileUpstream,
  tables as tablesTable,
  tools as toolsTable,
  triggers as triggersTable,
} from "../db/schema.ts";
import { beforeRemoval, recordAgentUpdated } from "../agents/audit.ts";
import { endRunsLostIn } from "../agents/tool-ask.ts";
import { calledBy } from "../audit/record.ts";
import { returnAttachments } from "../data/files.ts";
import { refuseIfTablesWatched } from "../data/tables.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { message } from "../messages/index.ts";
import { lockConsults } from "../engine/consults.ts";
import { lockAgents, lockTables, lockTriggers } from "../engine/step-rows.ts";
import { memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { type Tx } from "../skills/procedures.ts";
import { recordToolUpdated } from "../tools/procedures.ts";
import { managing, recordTrigger } from "../triggers/procedures.ts";
import { checkChoices, type Element, inUse, privatelyUsed } from "./closure.ts";
import { freeName } from "./names.ts";
import { forgetConflicts } from "./conflicts.ts";
import { runnerTarget } from "./runner-servers.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { canonicalHash } from "../platform/approvals.ts";
import { refusePlugin } from "../data/managers-only.ts";
import { acted, Id, type PluginContext, PluginRow, findPlugin, recordPluginLife } from "./common.ts";
import { UNLINKED } from "../agents/template.ts";

/**
 * Locks every element row of the plugin, as their own writes lock them, before a removal works
 * out what is in use: an override, a row of its tables, or a new use of its skills or tools
 * (which share-locks them) waits for the removal instead of landing between the check and the
 * deletion. In the order the writes take them (the consult lock, its tables by id, agents, triggers, then
 * their skills and tools). `leaving`: which of its elements (`<kind>:<id>`) leave it, all by default.
 */
export async function lockElements(tx: Tx, workspaceId: string, pluginId: string, leaving: (key: string) => boolean = () => true) {
  // The consult lock first, as an agent's edit and its deletion take it before the agent's row.
  await lockConsults(tx, workspaceId);
  await lockTables(tx, eq(tablesTable.pluginId, pluginId), "update");
  // Its agents before their triggers, by id (`lockAgents`). A table it deletes takes no other agent: their
  // `agent_tables` rows go by cascade.
  const agents = await lockAgents(tx, eq(agentsTable.pluginId, pluginId));
  // The plugin's triggers, and every trigger of its agents that leave (a person's own on them too) in the same pass,
  // which their deletion or detaching takes again (`lockTriggers`).
  const gone = agents.map((a) => a.id).filter((id) => leaving(`agent:${id}`));
  await lockTriggers(tx, or(eq(triggersTable.pluginId, pluginId), gone.length ? inArray(triggersTable.agentId, gone) : undefined));
  await tx.select({ id: skillPackages.id }).from(skillPackages).where(eq(skillPackages.pluginId, pluginId)).for("update");
  await tx.select({ id: toolsTable.id }).from(toolsTable).where(eq(toolsTable.pluginId, pluginId)).for("update");
}

export const removalReview = (elements: Element[]) => canonicalHash(elements);

/**
 * What removing the plugin would ask about: each of its elements with why (its owner changed
 * it, it holds rows, memory or a running Job, something that stays uses it) and the other
 * elements it needs if kept. `reviewed` binds the removal to this list.
 */
export const uninstallPreview = memberProcedure
  .use(notJob)
  .input(Id)
  .handler(async ({ input, context }) => {
    const row = await findPlugin(context.db, context.access.workspaceId, input.id);
    const manages = await managing(context, "plugins");
    const elements = await inUse(context.db, context.access.workspaceId, row.id, manages, { hidden: await hiddenTables(context.db, tableCaller(context)) });
    const used = manages ? await privatelyUsed(context.db, context.access.workspaceId, elements) : null;
    return { elements, reviewed: removalReview(elements), ...(used ? { privateTriggers: used } : {}) };
  });

/** Deletes the chats, schedules and other triggers an update dropped from agents that stay, each with its Audit row. */
async function dropTriggers(tx: Tx, context: PluginContext, ids: string[]) {
  const dropped = await tx.select().from(triggersTable).where(inArray(triggersTable.id, ids)).orderBy(asc(triggersTable.id));
  await deleteTriggers(tx, context.access.workspaceId, ids);
  for (const t of dropped) await recordTrigger(tx, context, "trigger.deleted", t);
}

/**
 * Removes a plugin's elements that leave (all of them at an uninstall, the ones its new version
 * drops at an update), in the order agents, skills, tools, triggers, then tables: one kept
 * (`keep`) becomes its owner's own, with the values it has (a tool or a table under a free
 * name); any other goes, and what used it loses it, which its Audit row says. The choices were checked (`checkChoices`).
 * `uninstalled`: the plugin goes too, and with it what it was granted natively.
 */
export async function removeElements(
  tx: Tx,
  context: PluginContext,
  row: PluginRow,
  elements: Element[],
  choices: Record<string, "keep" | "delete">,
  uninstalled = false,
) {
  const { workspaceId } = context.access;
  const of = (kind: Element["kind"], keep: boolean) => elements.filter((e) => e.kind === kind && (choices[e.key] === "keep") === keep).map((e) => e.id);

  const gone = (kind: Element["kind"]) => of(kind, false);
  const recordLoss = await beforeRemoval(tx, {
    agents: gone("agent"),
    skills: gone("skill"),
    tools: gone("tool"),
    tables: gone("table"),
    nativePlugins: uninstalled ? [row.id] : [],
  });

  // What leaves the plugin, kept or gone, has no conflict left: its own, and its agents' triggers'.
  const agentIds = elements.filter((e) => e.kind === "agent").map((e) => e.id);
  const agentTriggers = agentIds.length ? await tx.select({ id: triggersTable.id }).from(triggersTable).where(inArray(triggersTable.agentId, agentIds)) : [];
  await forgetConflicts(tx, [...elements.map((e) => e.id), ...agentTriggers.map((t) => t.id)]);
  // Agents first, so what still uses a skill or a tool afterwards is what stays.
  // The dropped triggers of agents that stay too, so every run of both is locked in one sorted pass.
  const out = await context.engine.deleteAgents(tx, calledBy(context), of("agent", false), of("trigger", false));
  for (const id of of("agent", true)) {
    await tx.update(agentsTable).set(UNLINKED).where(eq(agentsTable.id, id));
    await recordAgentUpdated(tx, calledBy(context), id, { instructions: "changed", reason: "unlinked" });
    await tx.update(triggersTable).set({ pluginId: null, pluginComponent: null, upstream: null, overridden: [] }).where(eq(triggersTable.agentId, id));
  }
  for (const id of of("skill", false)) {
    await tx.delete(agentSkills).where(eq(agentSkills.packageId, id));
    await tx.delete(skillPackages).where(eq(skillPackages.id, id));
  }
  for (const id of of("skill", true)) {
    await tx.update(skillPackages).set({ pluginId: null }).where(eq(skillPackages.id, id));
    await tx.delete(skillFileUpstream).where(eq(skillFileUpstream.packageId, id));
  }
  const names = async (table: typeof toolsTable | typeof tablesTable) =>
    new Set(
      (
        await tx
          .select({ name: table.name })
          .from(table)
          .where(and(eq(table.workspaceId, workspaceId), sql`${table.pluginId} is null`))
      ).map((t) => t.name.toLowerCase()),
    );
  for (const id of of("tool", false)) {
    await tx.delete(agentTools).where(eq(agentTools.toolId, id));
    // The packages' rows that require it before its delete's cascades, as a package's save takes them before the tool (`skills.update`).
    await tx.delete(skillPackageTools).where(eq(skillPackageTools.toolId, id));
    await tx.delete(toolsTable).where(eq(toolsTable.id, id));
  }
  const toolNames = await names(toolsTable);
  for (const id of of("tool", true)) {
    const [tool] = await tx.select().from(toolsTable).where(eq(toolsTable.id, id));
    const started = tool!.kind === "runner" ? await runnerTarget(tx, tool!) : null;
    await tx
      .update(toolsTable)
      .set({ name: freeName(toolNames, tool!.name, row.name), pluginId: null, pluginComponent: null, upstream: null, overridden: [] })
      .where(eq(toolsTable.id, id));
    // The plugin's own server on a runner: nothing starts it any more.
    if (started && typeof started !== "string" && !("error" in started)) await recordToolUpdated(tx, context, id, { content: "changed" });
  }
  // An agent that stays lost the tools its skills that went brought.
  await endRunsLostIn(tx, workspaceId);
  // A trigger dropped while its agent stays: kept as the owner's own, or gone, before the tables it may watch.
  for (const id of of("trigger", true))
    await tx.update(triggersTable).set({ pluginId: null, pluginComponent: null, upstream: null, overridden: [] }).where(eq(triggersTable.id, id));
  await dropTriggers(tx, context, gone("trigger"));
  // Every table to delete at once: they may name each other's rows, and no table that stays names theirs (`checkChoices`).
  const goneTables = gone("table");
  if (goneTables.length) {
    // A trigger that stays, a kept agent's included.
    await refuseIfTablesWatched(tx, goneTables);
    // The agents' rows naming them first, as a table's own deletion takes them, before the delete's cascade reaches
    // their files' organization row.
    await tx.delete(agentTables).where(inArray(agentTables.tableId, goneTables));
    await tx.delete(fieldsTable).where(and(inArray(fieldsTable.tableId, goneTables), sql`${fieldsTable.referencesTableId} is not null`));
    await returnAttachments(tx, goneTables);
    await tx.delete(tablesTable).where(inArray(tablesTable.id, goneTables));
  }
  const tableNames = await names(tablesTable);
  for (const id of of("table", true)) {
    const [table] = await tx.select({ name: tablesTable.name }).from(tablesTable).where(eq(tablesTable.id, id));
    await tx
      .update(tablesTable)
      .set({ name: freeName(tableNames, table!.name, row.name), pluginId: null, pluginComponent: null, definition: null })
      .where(eq(tablesTable.id, id));
    await tx.update(fieldsTable).set({ pluginField: null }).where(eq(fieldsTable.tableId, id));
  }
  await recordLoss(calledBy(context));
  // What left is no longer the plugin's: its setup record forgets it, so a definition of that name can be set up again.
  const left = new Set(elements.map((e) => e.id));
  const [plugin] = await tx.select({ created: pluginsTable.created }).from(pluginsTable).where(eq(pluginsTable.id, row.id));
  if (plugin) {
    const { from = {}, ...kinds } = plugin.created;
    const created = {
      ...Object.fromEntries(Object.entries(kinds).map(([kind, ids]) => [kind, (ids ?? []).filter((id) => !left.has(id))])),
      from: Object.fromEntries(Object.entries(from).filter(([, id]) => !left.has(id))),
    };
    await tx.update(pluginsTable).set({ created }).where(eq(pluginsTable.id, row.id));
  }
  return out;
}

export const Choices = z.record(z.string().max(100), z.enum(["keep", "delete"])).refine((c) => Object.keys(c).length <= 1000, "Too many choices");

/**
 * Removes the plugin and its elements, in the order agents, skills, tools, tables. An element
 * kept (`keep`) becomes its owner's own, with the values it has; any other goes, and what used
 * it loses it. Only what `uninstallPreview` showed is applied (`reviewed`), and the choices are
 * checked as a whole first (`checkChoices`).
 */
export const uninstall = permittedTo("plugins")
  .use(notJob)
  .input(Id.extend({ reviewed: z.string().length(64), choices: Choices }))
  .handler(({ input, context }) =>
    acted("uninstall", input.id, async () => {
      const out = await context.db.transaction(async (tx) => {
        const row = await findPlugin(tx, context.access.workspaceId, input.id, true);
        await refusePlugin(tx, context, row.created);
        await lockElements(tx, row.workspaceId, row.id);
        const elements = await inUse(tx, context.access.workspaceId, row.id, true);
        if (removalReview(elements) !== input.reviewed) throw new ORPCError("CONFLICT", message("plugins.uninstall.changed", { plugin: row.name }));
        checkChoices(elements, input.choices);
        const out = await removeElements(tx, context, row, elements, input.choices, true);
        // One row for all that left, before the plugin's own: counts, never names or content (its agents' and triggers' rows come with them).
        const left = (kind: Element["kind"]) => elements.filter((e) => e.kind === kind && input.choices[e.key] !== "keep").length;
        await recordPluginLife(tx, context, "plugin.uninstalled", row.id, {
          skills: left("skill"),
          tools: left("tool"),
          agents: left("agent"),
          tables: left("table"),
          triggers: left("trigger"),
          kept: elements.filter((e) => input.choices[e.key] === "keep").length,
        });
        await tx.delete(pluginsTable).where(eq(pluginsTable.id, row.id));
        await context.pageAct?.(tx, row.id);
        return out;
      });
      context.engine.settled(out);
      await context.engine.narrowWorkspaceSessions(context.access.workspaceId, context.db);
      // An update's Approval whose items all left with the plugin left the Inbox.
      context.engine.questionChanged(context.access.workspaceId);
    }),
  );
