import { openToAllAt, ownersAlone } from "../access/kinds.ts";
import type { PluginContext } from "./common.ts";
import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import type { Tx } from "../skills/procedures.ts";
import {
  agents as agentsTable,
  fields as fieldsTable,
  harnesses as harnessesTable,
  plugins,
  skillPackages,
  skills as skillsTable,
  tables as tablesTable,
  tools as toolsTable,
  triggers as triggersTable,
  type ProposalItem,
} from "../db/schema.ts";
import { agents } from "../agents/procedures.ts";
import { fields, tables } from "../data/tables.ts";
import { logError } from "../log.ts";
import { message, type MessageKey, type MessageValues, reasonOf, say, type Text } from "../messages/index.ts";
import { CREATES, parseWithRefs, resolveRefs, snapshotToolPermissions } from "../platform/proposals.ts";
import { emitLog, meter, recordError, tracer } from "../telemetry/index.ts";
import { catalogEntry } from "../tools/catalog.ts";
import { tools } from "../tools/procedures.ts";
import { pollProblem, toolPollProblem } from "../tools/pollable.ts";
import { triggers as triggerProcedures } from "../triggers/procedures.ts";
import { type AgentDefinition, isPending, type PluginDefinitions, type PrimitiveDefinition, type TriggerDefinition } from "./definitions.ts";
import { namesOwnTable, unreadTable } from "./fs.ts";
import { fieldNamed } from "./table-merge.ts";
import { definedConsultMode } from "../agents/consults.ts";
import { definedEscalateMode } from "../agents/escalations.ts";
import type { PluginComponents } from "./read-plugin.ts";
import { addServer } from "./servers.ts";
import { byFieldIds, checkByIds, fieldNames } from "./trigger-fields.ts";

// Setting a workspace up from a plugin's definitions: `setupItems` turns the definitions picked
// into the items a proposal lists (`{ "$item": n }` where an id goes), and `runItemsAsOwner` makes
// them for the owner, through the same procedures. What each item makes is recorded in the
// plugin's `created`, and under its definition in `created.from`: a run stopped on the way is
// resumed from there, by id, never by a name.

const Name = z.string().trim().min(1).max(100);

/**
 * What the owner picks to set up: definitions by name, each agent with the harness it runs on (a template may be picked several
 * times, each agent with its own name, `as`, else the template's), and servers to add as tools (triggers come later).
 */
export const SetupPick = z.object({
  primitives: z.array(Name).max(100).optional(),
  agents: z
    .array(z.object({ name: Name, harnessId: z.string().max(64), as: Name.optional() }))
    .max(100)
    .optional(),
  triggers: z.array(Name).max(100).optional(),
  servers: z
    .array(z.object({ name: Name, runnerId: z.string().max(64).optional() }))
    .max(100)
    .optional(),
});
export type SetupPick = z.infer<typeof SetupPick>;

/**
 * A member's agent made from a template (`agents.createFromTemplate`), in place of a manager's setup: no tool is added (what isn't one
 * yet waits), a table it names that isn't made doesn't hold it back, its tools start on Ask, and these are its own.
 */
export type FromTemplate = {
  description?: string;
  model?: string | null;
  access?: "workspace" | "private";
  extraInstructions?: string;
  /** The workspace's tables the member doesn't open (only managers do): named, each is as if not there. */
  unseen?: Set<string>;
};

/** A definition that can't be made yet, and why. */
export type Waiting = { definition: string; reason: Text };

function refuse(key: MessageKey, values?: MessageValues): never {
  throw new ORPCError("BAD_REQUEST", message(key, values));
}

/** The procedures a setup's items call, by tool name, and each one's path for its span. */
const PROCEDURES = {
  tables_create: { procedure: tables.create, path: ["tables", "create"] },
  fields_create: { procedure: fields.create, path: ["fields", "create"] },
  tables_set_primitive: { procedure: tables.setPrimitive, path: ["tables", "setPrimitive"] },
  agents_create: { procedure: agents.create, path: ["agents", "create"] },
  triggers_create: { procedure: triggerProcedures.create, path: ["triggers", "create"] },
  plugins_add_server: { procedure: addServer, path: ["plugins", "addServer"] },
  tools_add_from_catalog: { procedure: tools.addFromCatalog, path: ["tools", "addFromCatalog"] },
} as const;
type SetupTool = keyof typeof PROCEDURES;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** An id or a reference to an item, as one comparable string. */
const canonicalRef = (ref: string | { $item: number }) => (typeof ref === "string" ? ref : `$item:${ref.$item}`);
type Ref = string | { $item: number };

/** The owner's own tables of these names (in lower case): another plugin's table of that name isn't the workspace's. */
async function ownTables(db: Db | Tx, workspaceId: string, names: string[], unseen?: Set<string>) {
  if (!names.length) return [];
  const rows = await db
    .select({ id: tablesTable.id, name: tablesTable.name })
    .from(tablesTable)
    .where(and(eq(tablesTable.workspaceId, workspaceId), isNull(tablesTable.pluginId), inArray(sql`lower(${tablesTable.name})`, names)));
  return unseen ? rows.filter((t) => !unseen.has(t.id)) : rows;
}

/**
 * The items that set up the definitions picked, in order: every table first, then every field,
 * then what makes a table primitive, so a reference or a parent always names a table already
 * made. A definition this plugin made before is reused by its recorded id while that row exists,
 * whatever it is called now; a table or field that is gone is made again. A table name that isn't
 * one of the plugin's definitions names a table of the workspace. Agents come last, each made from
 * its definition and following it (`agents/template.ts`); with `template`, one agent a member makes
 * from it (`plugins/from-template.ts`). Each item is parsed with its procedure's input, as a proposal's is.
 */
export async function setupItems(
  db: Db | Tx,
  workspaceId: string,
  pluginId: string,
  pick: SetupPick,
  { fromInstall = false, template }: { fromInstall?: boolean; template?: FromTemplate } = {},
): Promise<{ items: ProposalItem[]; waiting: Waiting[]; sha: string | null }> {
  const [plugin] = await db
    .select({
      sha: plugins.sha,
      definitions: plugins.definitions,
      created: plugins.created,
      components: plugins.components,
      digest: plugins.digest,
      workspaceId: plugins.workspaceId,
      source: plugins.source,
      notImported: plugins.notImported,
    })
    .from(plugins)
    .where(and(eq(plugins.id, pluginId), eq(plugins.workspaceId, workspaceId)));
  if (!plugin) throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
  // A generated plugin's draft that must run code (`agents_draft`) goes on a CLI only: a cloud model has no shell.
  if (plugin.source === "generated") {
    const cli = plugin.definitions.agents.filter((d) => d.harness === "cli");
    const picked = (pick.agents ?? []).filter((p) => cli.some((d) => same(d.name, p.name)));
    const rows = picked.length
      ? await db
          .select({ id: harnessesTable.id, type: harnessesTable.type })
          .from(harnessesTable)
          .where(
            and(
              eq(harnessesTable.workspaceId, workspaceId),
              inArray(
                harnessesTable.id,
                picked.map((p) => p.harnessId),
              ),
            ),
          )
      : [];
    const cloud = picked.find((p) => rows.find((h) => h.id === p.harnessId)?.type !== "cli");
    if (cloud) refuse("plugins.setup.needsCli", { name: cloud.name });
  }
  const { primitives } = plugin.definitions;
  const from = plugin.created.from ?? {};
  const waiting: Waiting[] = [];
  /** Why what names a table waits, when the plugin's own file of that table may be one that wasn't read. */
  const unread = (table: string) => {
    const file = unreadTable(plugin, table);
    return file ? say("plugins.setup.waiting.tableUnread", { table, file }) : undefined;
  };

  const picked: PrimitiveDefinition[] = [];
  for (const name of pick.primitives ?? []) {
    const definition = primitives.find((p) => same(p.name, name));
    if (!definition) refuse("plugins.setup.notTable", { name });
    if (!picked.includes(definition)) picked.push(definition);
  }

  // What this plugin made before, still there: its tables (picked or not) and the picked ones' fields.
  const recordedTables = primitives.flatMap((p) => from[`primitive:${p.name}`] ?? []);
  const tableRows = recordedTables.length
    ? await db
        .select({ id: tablesTable.id, primitive: tablesTable.primitive, parentFieldId: tablesTable.parentFieldId })
        .from(tablesTable)
        .where(and(inArray(tablesTable.id, recordedTables), eq(tablesTable.workspaceId, workspaceId)))
    : [];
  const recordedFields = picked.flatMap((p) => p.fields.flatMap((f) => from[`field:${p.name}.${f.name}`] ?? []));
  const fieldRows = recordedFields.length
    ? await db
        .select({ id: fieldsTable.id, tableId: fieldsTable.tableId })
        .from(fieldsTable)
        .where(
          and(
            inArray(fieldsTable.id, recordedFields),
            inArray(fieldsTable.tableId, db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.workspaceId, workspaceId))),
          ),
        )
    : [];
  const existing = (p: PrimitiveDefinition) => tableRows.find((t) => t.id === from[`primitive:${p.name}`]);

  const items: ProposalItem[] = [];
  // Each plugin table this setup can name: made before, or by an item of this one.
  const tableOf = new Map<string, Ref>();
  for (const p of primitives) {
    const row = existing(p);
    if (row) tableOf.set(p.name.toLowerCase(), row.id);
    else if (picked.includes(p)) {
      tableOf.set(p.name.toLowerCase(), { $item: items.length });
      items.push({ tool: "tables_create", input: { name: p.name }, from: `primitive:${p.name}` });
    }
  }
  const pluginTable = (name: string, by: PrimitiveDefinition): Ref =>
    tableOf.get(name.toLowerCase()) ?? refuse("plugins.setup.pickTable", { table: by.name, name });
  // Making an agent from a template: a plugin table it names that is gone, or only managers open, is as if not there.
  const shownTable = (name: string): Ref | undefined => {
    const ref = tableOf.get(name.toLowerCase());
    return typeof ref === "string" && template?.unseen?.has(ref) ? undefined : ref;
  };

  // Tables of the workspace a field names, by name: those that aren't the plugin's own.
  const outside = [
    ...new Set(
      picked.flatMap((p) =>
        p.fields.flatMap((f) => (f.references && !primitives.some((d) => same(d.name, f.references!)) ? [f.references.toLowerCase()] : [])),
      ),
    ),
  ];
  const workspace = await ownTables(db, workspaceId, outside, template?.unseen);

  for (const p of picked) {
    const table = tableOf.get(p.name.toLowerCase())!;
    for (const f of p.fields) {
      const key = `field:${p.name}.${f.name}`;
      // Kept while it is still a field of the table it was made in.
      if (typeof table === "string" && fieldRows.some((r) => r.id === from[key] && r.tableId === table)) continue;
      // Every table is made with its Name field.
      if (same(f.name, "Name")) {
        waiting.push({ definition: key, reason: say("plugins.setup.waiting.nameField") });
        continue;
      }
      let references: Ref | undefined;
      if (f.references !== undefined) {
        if (primitives.some((d) => same(d.name, f.references!))) {
          references = template ? shownTable(f.references) : pluginTable(f.references, p);
          if (!references) {
            waiting.push({ definition: key, reason: say("plugins.setup.waiting.noTable", { table: f.references }) });
            continue;
          }
        } else {
          const why = unread(f.references);
          references = why ? undefined : workspace.find((t) => same(t.name, f.references!))?.id;
          if (!references) {
            waiting.push({ definition: key, reason: why ?? say("plugins.setup.waiting.noWorkspaceTable", { table: f.references }) });
            continue;
          }
        }
      }
      const input = {
        tableId: table,
        name: f.name,
        type: f.type,
        ...(f.choices ? { choices: f.choices } : {}),
        ...(references === undefined ? {} : { referencesTableId: references }),
      };
      items.push({ tool: "fields_create", input, from: key });
    }
  }

  for (const p of picked) {
    if (!p.primitive && !p.parent) continue;
    const row = existing(p);
    // A table made before keeps how the owner has it, unless it lacks what the definition sets.
    if (row && row.primitive === p.primitive && (!p.parent || row.parentFieldId !== null)) continue;
    let parent: { tableId: Ref; required: boolean } | undefined;
    if (p.parent) {
      const field = p.fields.find((f) => same(f.name, p.parent!.field))!;
      const to = template ? shownTable(field.references!) : pluginTable(field.references!, p);
      if (!to) {
        waiting.push({ definition: `primitive:${p.name}`, reason: say("plugins.setup.waiting.noTable", { table: field.references! }) });
        continue;
      }
      parent = { tableId: to, required: p.parent.required };
    }
    items.push({ tool: "tables_set_primitive", input: { id: tableOf.get(p.name.toLowerCase())!, primitive: p.primitive, ...(parent ? { parent } : {}) } });
  }

  const agentItems = await agentSetup(db, {
    workspaceId: plugin.workspaceId,
    pluginId,
    definitions: plugin.definitions,
    unread,
    ownName: (table: string) => namesOwnTable(plugin, table),
    servers: plugin.components.mcpServers,
    digest: plugin.digest,
    from,
    pick,
    tableOf,
    prior: items,
    fromInstall,
    template,
    generated: plugin.source === "generated",
  });
  items.push(...agentItems.items);
  waiting.push(...agentItems.waiting);

  // Parsed as each procedure takes it, references standing for ids, as a proposal's items are.
  // `workspaceId` is the plugin's (found there above), as the agents it creates get.
  for (const [i, item] of items.entries()) {
    const parsed = parseWithRefs(PROCEDURES[item.tool as SetupTool].procedure["~orpc"].inputSchema!, item.input);
    if ("error" in parsed) refuse("plugins.setup.item", { number: i + 1, tool: item.tool, reason: parsed.error });
    item.input = parsed.data;
    const prepared = await snapshotToolPermissions(db, workspaceId, items.slice(0, i), item);
    if (typeof prepared === "string") refuse("plugins.setup.item", { number: i + 1, tool: item.tool, reason: prepared });
    items[i] = prepared;
  }
  return { items, waiting, sha: plugin.sha };
}

/** The workspace's tools a plugin's agents may get: never one of private accounts, each person's own. */
const sharedIn = (workspaceId: string) => and(eq(toolsTable.workspaceId, workspaceId), eq(toolsTable.signInMode, "shared"));

/**
 * The workspace's agents that follow the plugin's templates, oldest first, with the template each follows. Never a private agent:
 * none follows a template. A generated plugin's drafts are linked to nothing: those it made are the agents its `from` records.
 */
async function followingAgents(db: Db | Tx, workspaceId: string, pluginId: string, from: Record<string, string>, generated: boolean) {
  const recorded = new Map(Object.entries(from).flatMap(([key, id]) => (key.startsWith("agent:") ? [[id, key.slice("agent:".length)] as const] : [])));
  return generated
    ? (
        await db
          .select({ id: agentsTable.id, name: agentsTable.name })
          .from(agentsTable)
          .where(and(inArray(agentsTable.id, [...recorded.keys(), ""]), eq(agentsTable.workspaceId, workspaceId), openToAllAt(agentsTable.access)))
          .orderBy(asc(agentsTable.createdAt), asc(agentsTable.id))
      ).map((a) => ({ ...a, template: recorded.get(a.id) ?? null }))
    : await db
        .select({ id: agentsTable.id, template: agentsTable.pluginComponent, name: agentsTable.name })
        .from(agentsTable)
        .where(and(eq(agentsTable.pluginId, pluginId), eq(agentsTable.workspaceId, workspaceId), openToAllAt(agentsTable.access)))
        .orderBy(asc(agentsTable.createdAt), asc(agentsTable.id));
}

/**
 * The `agents_create` items of the agents picked, numbered from `first`: each with its definition's
 * prompt, description, bundles and self-learning, the harness picked, its tables (the plugin's,
 * made before or by this setup, else the workspace's of that name), the plugin's skill package when
 * it lists a skill installed in it, the tools already added for what it names, and the agents it
 * consults among those this plugin made or this setup makes. An agent made before is reused by its
 * recorded id. Each server of the plugin and catalog entry a new agent names, or the owner picked,
 * that isn't a tool yet is added by an item placed before the agents. What it names that isn't
 * there yet is listed in `waiting`: a missing table holds the agent back (its tables are what it
 * works on), a missing skill, tool or consult doesn't.
 */
async function agentSetup(
  db: Db | Tx,
  {
    workspaceId,
    pluginId,
    definitions: { agents: definitions, triggers: triggerDefinitions, pending: updating },
    unread,
    ownName,
    servers,
    digest,
    from,
    pick,
    tableOf,
    prior,
    fromInstall,
    template,
    generated,
  }: {
    workspaceId: string;
    pluginId: string;
    definitions: PluginDefinitions;
    unread: (table: string) => Text | undefined;
    /** For a template's agent: whether a table it names may be the workspace's own, never one the plugin defines or an unread file may. */
    ownName: (table: string) => boolean;
    servers: PluginComponents["mcpServers"];
    /** The digest of the plugin's kept files: what a stdio server's runner tool is added with. */
    digest: string | null;
    from: Record<string, string>;
    pick: SetupPick;
    tableOf: Map<string, Ref>;
    prior: ProposalItem[];
    /** Run from the install, which shows no items: no server it didn't tick is added, and every tool given starts on Ask. */
    fromInstall: boolean;
    template: FromTemplate | undefined;
    /** A generated plugin's drafts are linked to nothing: those it made are the agents its `from` records. */
    generated: boolean;
  },
): Promise<{ items: ProposalItem[]; waiting: Waiting[] }> {
  const first = prior.length;
  const picked: { definition: AgentDefinition; harnessId: string; name: string; named: boolean }[] = [];
  for (const p of pick.agents ?? []) {
    // An update hasn't reached every agent of it yet: none is made from it until it has.
    if (isPending({ pending: updating }, p.name)) refuse("agent.template.pending", { template: p.name });
    const definition = definitions.find((d) => same(d.name, p.name));
    if (!definition) refuse("plugins.setup.notAgent", { name: p.name });
    picked.push({ definition, harnessId: p.harnessId, name: p.as ?? definition.name, named: p.as !== undefined });
  }
  for (const p of pick.servers ?? []) if (!servers.some((s) => s.name === p.name)) refuse("plugins.setup.notServer", { name: p.name });
  const triggers: TriggerDefinition[] = [];
  for (const name of pick.triggers ?? []) {
    const definition = triggerDefinitions.find((t) => same(t.name, name));
    if (!definition) refuse("plugins.setup.notTrigger", { name });
    if (!triggers.includes(definition)) triggers.push(definition);
  }
  if (!picked.length && !pick.servers?.length && !triggers.length) return { items: [], waiting: [] };

  // What a consult or a trigger names goes to the first agent made from that template here, else to the oldest one that follows it.
  const following = await followingAgents(db, workspaceId, pluginId, from, generated);
  const agentOf = new Map<string, Ref>();
  for (const a of following) if (a.template && !agentOf.has(a.template.toLowerCase())) agentOf.set(a.template.toLowerCase(), a.id);
  const madeHere = new Set<string>();
  // An agent of the template is the one an earlier setup made, whatever the owner renamed it, which a setup cut short resumes
  // from; picked under a name of its own, only the one by that name, so a second of the same template is another agent.
  // A member's agent made from a template is always a new one.
  const already = (p: (typeof picked)[number]) =>
    template ? undefined : following.find((a) => a.template !== null && same(a.template, p.definition.name) && (!p.named || same(a.name, p.name)));
  for (const p of picked) {
    const found = already(p);
    if (found && !madeHere.has(p.definition.name.toLowerCase())) {
      agentOf.set(p.definition.name.toLowerCase(), found.id);
      madeHere.add(p.definition.name.toLowerCase());
    }
  }

  // The plugin's skill package and the skills installed in it.
  const [pkg] = await db
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(eq(skillPackages.pluginId, pluginId), eq(skillPackages.workspaceId, workspaceId)));
  const installed = pkg ? (await db.select({ name: skillsTable.name }).from(skillsTable).where(eq(skillsTable.packageId, pkg.id))).map((s) => s.name) : [];

  // The tables named that are neither the plugin's set up nor made now: the workspace's, by name. From a template, which makes none
  // for a Job, never in place of one the plugin defines.
  const named = [
    ...picked.flatMap((a) => (Array.isArray(a.definition.tables) ? a.definition.tables : [])),
    ...triggers.flatMap((t) => (t.config.kind === "primitive" ? [t.config.table] : [])),
    ...triggers.flatMap((t) => (t.doneWhen?.wroteIn === undefined ? [] : [t.doneWhen.wroteIn])),
  ];
  const outside = [...new Set(named.map((n) => n.toLowerCase()).filter((n) => !tableOf.has(n)))];
  const workspace = await ownTables(db, workspaceId, outside, template?.unseen);
  const tableNamed = (name: string): Ref | undefined =>
    tableOf.get(name.toLowerCase()) ?? ((template ? ownName(name) : !unread(name)) ? workspace.find((t) => same(t.name, name))?.id : undefined);
  const noTable = (table: string) => unread(table) ?? say("plugins.setup.waiting.noTable", { table });

  // An agent comes after the ones it consults, so it can name them; in a loop, the first one placed waits for its consult.
  const pending = picked.filter((p) => !already(p));
  const ordered: typeof pending = [];
  while (pending.length) {
    const ready = pending.find((a) => a.definition.consults.every((c) => !pending.some((o) => o !== a && same(o.definition.name, c.agent))));
    const next = ready ?? pending[0]!;
    ordered.push(next);
    pending.splice(pending.indexOf(next), 1);
  }

  const items: ProposalItem[] = [];
  const waiting: Waiting[] = [];

  // The tools the new agents name and the servers picked: added already (for the plugin's servers, or from the catalog entries named), else by an item here.
  const pollTool = (t: TriggerDefinition) => (t.config.kind === "poll" ? [t.config.server ?? `catalog:${t.config.catalog}`] : []);
  const toolNames = [...new Set([...(pick.servers ?? []).map((s) => s.name), ...ordered.flatMap((a) => a.definition.tools), ...triggers.flatMap(pollTool)])];
  const catalogIds = toolNames.filter((t) => t.startsWith("catalog:")).map((t) => t.slice("catalog:".length));
  const toolRows = await db
    .select({ id: toolsTable.id, pluginId: toolsTable.pluginId, component: toolsTable.pluginComponent, catalogId: toolsTable.catalogId })
    .from(toolsTable)
    .where(
      and(
        sharedIn(workspaceId),
        catalogIds.length ? or(eq(toolsTable.pluginId, pluginId), inArray(toolsTable.catalogId, catalogIds)) : eq(toolsTable.pluginId, pluginId),
      ),
    )
    .orderBy(asc(toolsTable.createdAt));
  // The plugin's first copy of a server: copies on other runners serve the owner's own agents (`addRunnerServer`).
  const toolOf = new Map<string, Ref>();
  for (const name of toolNames) {
    const id = name.startsWith("catalog:") ? name.slice("catalog:".length) : null;
    const row = id === null ? toolRows.find((t) => t.pluginId === pluginId && t.component === name) : toolRows.find((t) => t.catalogId === id);
    if (row) {
      toolOf.set(name, row.id);
      continue;
    }
    const definition = `tool:${name}`;
    // A member's agent gets the tools there are: adding one is a manager's.
    if (template) continue;
    if (id !== null) {
      const entry = catalogEntry(id);
      if (entry?.kind !== "http") {
        waiting.push({ definition, reason: entry ? say("plugins.setup.waiting.onMachine", { name: entry.name }) : say("plugins.setup.waiting.notInCatalog") });
        continue;
      }
      toolOf.set(name, { $item: first + items.length });
      items.push({ tool: "tools_add_from_catalog", input: { catalogId: id }, from: `catalog:${id}` });
      continue;
    }
    const server = servers.find((s) => s.name === name);
    if (!server) continue;
    if (server.type === "stdio" && !fromInstall) {
      // On the runner the owner picked for it, where it runs only once that machine allows it.
      const runnerId = pick.servers?.find((s) => s.name === name)?.runnerId;
      if (!server.entry || !digest) waiting.push({ definition, reason: say("plugins.setup.waiting.noFiles") });
      else if (!runnerId) waiting.push({ definition, reason: say("plugins.setup.waiting.onRunner") });
      else {
        toolOf.set(name, { $item: first + items.length });
        items.push({ tool: "plugins_add_server", input: { pluginId, server: name, runnerId, digest }, from: `server:${name}` });
      }
      continue;
    }
    const reason = fromInstall
      ? say("plugins.setup.waiting.notTicked")
      : server.type !== "http"
        ? say("plugins.setup.waiting.onRunner")
        : server.settings.length
          ? say("plugins.setup.waiting.needsSetting")
          : !server.transport
            ? say("plugins.setup.waiting.updateToAdd")
            : null;
    if (reason) {
      waiting.push({ definition, reason });
      continue;
    }
    toolOf.set(name, { $item: first + items.length });
    items.push({ tool: "plugins_add_server", input: { pluginId, server: name, url: server.url, transport: server.transport }, from: `server:${name}` });
  }

  for (const { definition: d, harnessId, name } of ordered) {
    const key = `agent:${d.name}`;
    // Written out even when the definition leaves it out (`agents.create` takes all then), so the owner reads the grant.
    let dataTables: Ref[] | "all" = "all";
    if (Array.isArray(d.tables)) {
      const missing = d.tables.filter((n) => tableNamed(n) === undefined);
      // A manager's setup waits for the tables it works on; a member's agent is made without them, which a manager gives later.
      if (missing.length && !template) {
        waiting.push({ definition: key, reason: noTable(missing[0]!) });
        continue;
      }
      for (const table of missing) waiting.push({ definition: key, reason: noTable(table) });
      dataTables = d.tables.flatMap((n) => tableNamed(n) ?? []);
    }
    for (const s of d.skills.filter((s) => !installed.includes(s)))
      waiting.push({ definition: key, reason: say("plugins.setup.waiting.noSkill", { skill: s }) });
    const toolIds: Ref[] = [];
    for (const t of new Set(d.tools)) {
      const tool = toolOf.get(t);
      if (tool && !toolIds.some((id) => canonicalRef(id) === canonicalRef(tool))) toolIds.push(tool);
      else
        waiting.push({
          definition: key,
          reason: t.startsWith("catalog:")
            ? say("plugins.setup.waiting.noCatalogTool", { tool: catalogEntry(t.slice(8))?.name ?? t.slice(8) })
            : say("plugins.setup.waiting.noTool", { tool: t }),
        });
    }
    const consults: { agentId: Ref }[] = [];
    for (const c of d.consults) {
      const agent = agentOf.get(c.agent.toLowerCase());
      if (agent) consults.push({ agentId: agent });
      else waiting.push({ definition: key, reason: say("plugins.setup.waiting.noConsult", { agent: c.agent }) });
    }
    // A private agent follows no template: it takes the plugin's instructions as its own, its additional ones after them.
    const own = ownersAlone({ access: template?.access ?? "workspace" });
    if (!own && !madeHere.has(d.name.toLowerCase())) {
      agentOf.set(d.name.toLowerCase(), { $item: first + items.length });
      madeHere.add(d.name.toLowerCase());
    }
    const extra = template?.extraInstructions ?? "";
    const input = {
      name,
      description: template?.description ?? d.description,
      harnessId,
      systemPrompt: own && extra ? `${d.systemPrompt}\n\n${extra}` : d.systemPrompt,
      ...(extra && !own ? { extraInstructions: extra } : {}),
      ...(template?.model !== undefined ? { model: template.model } : {}),
      ...(template?.access ? { access: template.access } : {}),
      ...(d.bundles ? { bundles: d.bundles } : {}),
      ...(d.selfLearning ? { selfLearning: d.selfLearning } : {}),
      dataTables,
      skillPackageIds: pkg && d.skills.some((s) => installed.includes(s)) ? [pkg.id] : [],
      toolIds,
      ...((fromInstall || template) && toolIds.length ? { toolPermissions: toolIds.map((toolId) => ({ toolId, unasked: [] })) } : {}),
      consultMode: definedConsultMode(d),
      // A plugin names no people: on whitelist, the list starts empty for a person to fill.
      escalateMode: definedEscalateMode(d),
      preferAgents: d.preferAgents ?? false,
      ...(consults.length ? { consults } : {}),
    };
    // `from` names its template, which links it (`runItemsAsOwner`); a private one is linked to nothing.
    items.push({ tool: "agents_create", input, ...(own ? {} : { from: key }) });
  }

  // Triggers last, each on its agent: made before, or by an item above. A trigger made before is reused by its recorded id.
  const made = triggers.flatMap((t) => from[`trigger:${t.name}`] ?? []);
  const triggerRows = made.length
    ? await db
        .select({ id: triggersTable.id })
        .from(triggersTable)
        .where(
          and(
            inArray(triggersTable.id, made),
            // Still the plugin's: one its agent's unlink took along is no longer a trigger of it to reuse.
            eq(triggersTable.pluginId, pluginId),
            inArray(triggersTable.agentId, db.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.workspaceId, workspaceId))),
          ),
        )
    : [];
  for (const t of triggers) {
    const key = `trigger:${t.name}`;
    if (triggerRows.some((r) => r.id === from[key])) continue;
    const wait = (reason: Text) => waiting.push({ definition: key, reason });
    const agentId = agentOf.get(t.agent.toLowerCase());
    if (!agentId) {
      wait(say("plugins.setup.waiting.noAgent", { agent: t.agent }));
      continue;
    }
    // Its check's table, by name: the plugin's as made here, else the workspace's.
    const wroteIn = t.doneWhen?.wroteIn === undefined ? undefined : tableNamed(t.doneWhen.wroteIn);
    if (t.doneWhen?.wroteIn !== undefined && wroteIn === undefined) {
      wait(say("plugins.setup.waiting.noTable", { table: t.doneWhen.wroteIn }));
      continue;
    }
    let fieldIds: Ref[] = [];
    let config: Record<string, unknown>;
    if (t.config.kind === "primitive") {
      const tableId = tableNamed(t.config.table);
      if (tableId === undefined) {
        wait(noTable(t.config.table));
        continue;
      }
      const found = await fieldRefs(db, workspaceId, prior, tableId, fieldNames(t.config, t.doneWhen));
      if (!Array.isArray(found)) {
        wait(say("plugins.setup.waiting.noField", { field: found.missing }));
        continue;
      }
      fieldIds = found;
      config = byFieldIds(t.config, tableId, fieldIds);
    } else if (t.config.kind === "poll") {
      const { server, catalog, ...rest } = t.config;
      const name = server ?? `catalog:${catalog}`;
      const toolId = toolOf.get(name);
      if (toolId === undefined) {
        wait(say("plugins.setup.waiting.noPollTool", { tool: name }));
        continue;
      }
      // A server added by this setup lists its actions only once it is added (and signed in): its poll comes afterwards.
      if (typeof toolId !== "string" && server !== undefined) {
        wait(say("plugins.setup.waiting.addedBySetup", { tool: name }));
        continue;
      }
      // An agent the install makes asks before every action: a poll, which runs its action unasked, would be refused.
      if (fromInstall && typeof agentId !== "string") {
        wait(say("plugins.setup.waiting.pollUnasked", { action: t.config.action, agent: t.agent }));
        continue;
      }
      // What `triggers.create` would refuse, said now: the setup doesn't stop on it.
      if (typeof toolId === "string") {
        // An agent this setup makes will hold the tools its definition names.
        const problem =
          typeof agentId === "string"
            ? await pollProblem(db, agentId, toolId, t.config.action)
            : await toolPollProblem(db, workspaceId, toolId, t.config.action, () => definitions.some((d) => same(d.name, t.agent) && d.tools.includes(name)));
        if (problem) {
          wait(problem);
          continue;
        }
      }
      config = { ...rest, toolId };
    } else config = t.config;
    const { agent: _agent, config: _config, doneWhen, ...fields } = t;
    const check = doneWhen && checkByIds(doneWhen, t.config.kind === "primitive" ? t.config : {}, wroteIn, fieldIds);
    items.push({ tool: "triggers_create", input: { agentId, ...fields, config, ...(check ? { doneWhen: check } : {}) }, from: key });
  }
  return { items, waiting };
}

/**
 * The ids of a table's fields by name, in order: the workspace's field, else the item of this setup that makes it.
 * The first name that is neither, when one isn't.
 */
async function fieldRefs(db: Db | Tx, workspaceId: string, prior: ProposalItem[], tableId: Ref, named: string[]): Promise<Ref[] | { missing: string }> {
  if (named.length === 0) return [];
  const rows =
    typeof tableId === "string"
      ? await db
          .select({ id: fieldsTable.id, name: fieldsTable.name, pluginField: fieldsTable.pluginField })
          .from(fieldsTable)
          .where(
            and(
              eq(fieldsTable.tableId, tableId),
              inArray(fieldsTable.tableId, db.select({ id: tablesTable.id }).from(tablesTable).where(eq(tablesTable.workspaceId, workspaceId))),
            ),
          )
      : [];
  const ids: Ref[] = [];
  for (const name of named) {
    const row = fieldNamed(rows, name);
    // A field this setup makes is named by its item.
    const item = prior.findIndex(
      (i) =>
        i.tool === "fields_create" &&
        same((i.input as { name: string }).name, name) &&
        canonicalRef((i.input as { tableId: Ref }).tableId) === canonicalRef(tableId),
    );
    if (row) ids.push(row.id);
    else if (item >= 0) ids.push({ $item: item });
    else return { missing: name };
  }
  return ids;
}

/** How each item of a setup ended. */
export type ItemOutcome = { $item: number; tool: string; from?: string; outcome: "made" | "refused" | "not made"; id?: string; error?: Text };

const traces = tracer("plugins");
const counts = meter("plugins");

/** The id a create returned. */
const idOf = (output: unknown): string | null => {
  const id = (output as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
};

/**
 * Makes a setup's items in order, as the owner (their own context, through each item's
 * procedure), references replaced by what earlier items created. Stops at the first refusal:
 * nothing is undone, and the next setup resumes from what the plugin recorded.
 */
export function runItemsAsOwner(
  context: PluginContext,
  pluginId: string,
  items: ProposalItem[],
  /** The commit the items were read at (`setupItems`): what each create checks again with the plugin held. */ sha?: string | null,
): Promise<{ outcomes: ItemOutcome[] }> {
  return traces.startActiveSpan("plugins.setup", { attributes: { "dispand.plugin.id": pluginId, "dispand.setup.items": items.length } }, async (span) => {
    let result = "done";
    try {
      const [plugin] = await context.db.select({ definitions: plugins.definitions, source: plugins.source }).from(plugins).where(eq(plugins.id, pluginId));
      /** What an item makes from a definition is the plugin's from its insert, under its name there; a generated plugin only lists what it made (its drafts'). */
      const elementOf = (item: ProposalItem) => {
        if (plugin?.source === "generated") return undefined;
        if (!item.from || !/^(primitive|field|agent|trigger):/.test(item.from)) return undefined;
        // An agent's own name may be another: it follows the template its `from` names.
        const component = item.from.startsWith("agent:") ? item.from.slice("agent:".length) : (item.input as { name: string }).name;
        const definition = item.from.startsWith("primitive:") ? plugin?.definitions.primitives.find((p) => p.name === component) : undefined;
        return { pluginId, component, ...(definition ? { definition } : {}) };
      };
      const made: ProposalItem[] = [];
      const outcomes: ItemOutcome[] = [];
      for (const [index, item] of items.entries()) {
        const at = { $item: index, tool: item.tool, ...(item.from ? { from: item.from } : {}) };
        if (result === "stopped") {
          outcomes.push({ ...at, outcome: "not made" });
          made.push(item);
          continue;
        }
        const input = resolveRefs(made, { ...(item.input as object), ...(item.toolPermissions ? { toolPermissions: item.toolPermissions } : {}) });
        let error: Text | null = input === null ? say("plugins.setup.noRef") : null;
        let output: unknown;
        if (input !== null) {
          const { procedure, path } = PROCEDURES[item.tool as SetupTool];
          try {
            const permissions = item.toolPermissions
              ? (resolveRefs(made, item.toolPermissions) as { toolId: string; target: string; strictTarget?: string }[])
              : undefined;
            const pluginElement = elementOf(item);
            output = await call(procedure as never, input as never, {
              context: {
                ...context,
                approvedToolTargets: permissions,
                ...(pluginElement ? { pluginElement } : {}),
                ...(item.from ? { pluginRecord: { pluginId, from: item.from, ...(sha ? { sha } : {}) } } : {}),
              } as never,
              path: [...path],
            });
          } catch (err) {
            if (err instanceof ORPCError) error = err.code === "NOT_FOUND" ? say("plugins.setup.notFound") : reasonOf(err);
            else {
              logError("plugin setup item failed", err, { ref: `${pluginId}:${item.tool}` });
              error = say("plugins.setup.failed");
            }
          }
        }
        if (error !== null) {
          result = "stopped";
          outcomes.push({ ...at, outcome: "refused", error });
          made.push(item);
          continue;
        }
        const kind = CREATES[item.tool];
        const id = kind ? idOf(output) : null;
        made.push(id ? { ...item, createdId: id } : item);
        outcomes.push({ ...at, outcome: "made", ...(id ? { id } : {}) });
      }
      const count = outcomes.filter((o) => o.outcome === "made").length;
      span.setAttribute("dispand.setup.made", count);
      if (result === "stopped") {
        recordError(span, "stopped");
        emitLog("plugins", "info", "plugin setup stopped", { "dispand.plugin.id": pluginId, "dispand.setup.items": items.length, "dispand.setup.made": count });
      }
      return { outcomes };
    } catch (err) {
      result = "failed";
      throw err;
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.plugins.setups").add(1, { "dispand.result": result });
      span.end();
    }
  });
}
