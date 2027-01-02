import { everyone, ownersAlone } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { StorableText } from "../text.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, plugins, tables, tools as toolsTable } from "../db/schema.ts";
import { toolTargets } from "../agents/tool-ask.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { errorKind } from "../log.ts";
import { external, message, say, type Text } from "../messages/index.ts";
import { ModelName } from "../harnesses/procedures.ts";
import { memberProcedure } from "../rpc/context.ts";
import { canonicalHash } from "../platform/canonical.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import type { PluginContext, PluginRow } from "./common.ts";
import { isPending, type PluginDefinitions } from "./definitions.ts";
import { runItemsAsOwner, setupItems } from "./setup.ts";

// A plugin brings templates: any member makes agents from them, as many as they like, each following its template (`agents/template.ts`).

const traces = tracer("agents");
const made = meter("agents").counter("dispand.agent.from_template", { description: "Agents made from a plugin's template, by a person" });

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The plugin's tables a template works on, and those their fields name, that aren't made yet: made with the agent. */
function missingTables(definitions: PluginDefinitions, names: string[], made: (name: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (name: string) => {
    const definition = definitions.primitives.find((p) => same(p.name, name));
    if (!definition || made(definition.name) || out.includes(definition.name)) return;
    out.push(definition.name);
    for (const f of definition.fields) if (f.references) visit(f.references);
  };
  names.forEach(visit);
  return out;
}

const FromTemplate = z.object({
  pluginId: z.string().max(64),
  /** The name of one of the plugin's agent definitions. */
  template: z.string().trim().min(1).max(100),
  name: StorableText(100).trim().min(1),
  /** Left out, the template's. */
  description: StorableText(2000).optional(),
  harnessId: z.string().max(64),
  model: ModelName.nullish(),
  /** A private agent follows no template: the plugin's instructions become its own, its additional instructions after them. */
  access: z.enum(["workspace", "private"]).default("workspace"),
  extraInstructions: StorableText(100_000).optional(),
  /** The `reviewed` of the preview the person read: another plan is refused, to be read again. */
  reviewed: z.string().max(128).optional(),
});

/** What an agent made from a template is given, of what its making's input holds. */
const GRANTED = ["bundles", "dataTables", "toolIds", "skillPackageIds", "consults", "consultMode", "escalateMode", "preferAgents", "selfLearning"];

/** Who a plan is read for: a person, or the Job that proposed it. */
type Caller = { access: { workspaceId: string; role?: string | null }; actorId: string; job?: { runId: string } };

/** The plugin a template is made from, as read for it. */
type TemplatePlugin = { id: string; name: string; definitions: PluginDefinitions; created: PluginRow["created"]; sha: string; contentDigest: string | null };

/**
 * Template `template` of plugin `pluginId`, which agents may be made from now: not a generated plugin's draft, not one an update
 * hasn't brought to every agent of it yet, not from a plugin found to be malware.
 */
async function templateOf(context: Pick<PluginContext, "db" | "access" | "pluginScans">, pluginId: string, template: string) {
  const [plugin] = await context.db
    .select({
      id: plugins.id,
      name: plugins.name,
      source: plugins.source,
      definitions: plugins.definitions,
      created: plugins.created,
      sha: plugins.sha,
      contentDigest: plugins.contentDigest,
    })
    .from(plugins)
    .where(and(eq(plugins.id, pluginId), eq(plugins.workspaceId, context.access.workspaceId)));
  // A generated plugin holds a conversation's drafts, which its setup makes: none is a template.
  if (!plugin || plugin.source === "generated") throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
  const definition = plugin.definitions.agents.find((d) => same(d.name, template));
  if (!definition) throw new ORPCError("NOT_FOUND", message("agent.template.notFound", { template, plugin: plugin.name }));
  // An update hasn't reached every agent of it yet: one made now would start from a version the next update doesn't work from.
  if (isPending(plugin.definitions, definition.name)) throw new ORPCError("CONFLICT", message("agent.template.pending", { template: definition.name }));
  const scan = plugin.contentDigest && context.pluginScans ? await context.pluginScans.scanOf(plugin.contentDigest) : null;
  if (scan?.status === "scanned" && scan.verdict === "malicious") throw new ORPCError("FORBIDDEN", message("agent.template.malware", { plugin: plugin.name }));
  return { plugin: plugin as TemplatePlugin, definition };
}

/**
 * The setup items that make an agent from `definition`, read in `db`: its tables not made yet first (none for a Job, which makes no
 * table here), then the agent; and what it waits for, said of it. A table only managers open is as if not there, by the template's name.
 */
async function templatePlan(
  db: Db | Tx,
  context: Caller,
  { plugin, definition }: Awaited<ReturnType<typeof templateOf>>,
  input: Pick<z.output<typeof FromTemplate>, "name" | "harnessId" | "description" | "model" | "access" | "extraInstructions">,
) {
  const recorded = Object.entries(plugin.created.from ?? {}).flatMap(([key, id]) => (key.startsWith("primitive:") ? [[key.slice(10), id] as const] : []));
  const workspaceTables = await db.select({ id: tables.id, name: tables.name }).from(tables).where(eq(tables.workspaceId, context.access.workspaceId));
  const live = new Set(workspaceTables.map((t) => t.id));
  // One made before that a member can't see now, gone or only managers open, is never made again by them: which of the two isn't
  // theirs to tell apart. A manager makes a gone one again.
  const manages = context.access.role === "owner" || context.access.role === "manager";
  const isMade = (name: string) => recorded.some(([n, id]) => same(n, name) && (live.has(id) || !manages));
  const primitives = !context.job && Array.isArray(definition.tables) ? missingTables(plugin.definitions, definition.tables, isMade) : [];
  const pick = { primitives, agents: [{ name: definition.name, harnessId: input.harnessId, as: input.name }] };
  const own = { description: input.description, model: input.model, access: input.access, extraInstructions: input.extraInstructions };
  // What a table it makes refers to, or the agent works on, by name: one only managers open is as if not there. Only those are
  // asked about: a Job opening another table only managers open is never marked for it here.
  const used = new Set(
    [
      ...(Array.isArray(definition.tables) ? definition.tables : []),
      ...plugin.definitions.primitives
        .filter((p) => primitives.some((n) => same(n, p.name)))
        .flatMap((p) => p.fields.flatMap((f) => (f.references ? [f.references] : []))),
    ].map((n) => n.toLowerCase()),
  );
  const candidates = workspaceTables
    .filter((t) => used.has(t.name.toLowerCase()) || recorded.some(([n, id]) => id === t.id && used.has(n.toLowerCase())))
    .map((t) => t.id);
  const unseen = candidates.length ? await hiddenTables(db, tableCaller(context), candidates) : new Set<string>();
  const { items, waiting } = await setupItems(db, context.access.workspaceId, plugin.id, pick, { template: { ...own, unseen } });
  // A table only managers open, which a manager marked so, is theirs to give: the agent is made without it.
  const item = items.find((i) => i.tool === "agents_create");
  const scope = (item?.input as { dataTables?: unknown } | undefined)?.dataTables;
  const named = Array.isArray(scope) ? scope.filter((t): t is string => typeof t === "string") : [];
  const hidden = new Set(named.filter((t) => unseen.has(t)));
  if (hidden.size) {
    (item!.input as { dataTables: unknown[] }).dataTables = (scope as unknown[]).filter((t) => typeof t !== "string" || !hidden.has(t));
    // Said as a table not there: by the template's name, never what the table is called now, nor that it exists.
    const current = await db
      .select({ id: tables.id, name: tables.name })
      .from(tables)
      .where(inArray(tables.id, [...hidden]));
    const names = Array.isArray(definition.tables) ? definition.tables : [];
    for (const t of current) {
      const name = names.find((n) => recorded.some(([r, id]) => same(r, n) && id === t.id)) ?? names.find((n) => same(n, t.name));
      if (name) waiting.push({ definition: `agent:${definition.name}`, reason: say("plugins.setup.waiting.noTable", { table: name }) });
    }
  }
  // What it waits for, and what a table made for it was made without.
  const ours = (key: string) => key === `agent:${definition.name}` || primitives.some((p) => key === `primitive:${p}` || key.startsWith(`field:${p}.`));
  const given = (item?.input ?? {}) as Record<string, unknown>;
  // Where each of its tools' calls go now, read under a lock as the making writes: a tool retargeted since the person read the preview,
  // or while a Job's Approval waits, is another plan.
  const toolIds = Array.isArray(given.toolIds) ? given.toolIds.filter((v): v is string => typeof v === "string") : [];
  const targets = await toolTargets(db, toolIds);
  // What a person reviews in the preview and confirms at creation (`reviewed`): the version, the template, the tables and fields made, and what
  // the agent is given and where its tools go, whatever its own name, description and additional instructions.
  const granted = Object.fromEntries(GRANTED.map((k) => [k, given[k] ?? null]));
  const setup = items.filter((i) => i.tool !== "agents_create").map((i) => [i.tool, i.input]);
  const review = canonicalHash({ sha: plugin.sha, definition, setup, granted, targets });
  // What a Job's approval binds: what it is given, and where its tools go.
  return {
    items,
    waiting: waiting.filter((w) => ours(w.definition)).map((w) => w.reason),
    tables: primitives,
    grants: canonicalHash({ given: item?.input ?? null, targets }),
    review,
    recorded,
    workspaceTables,
  };
}

/**
 * What an agent would be given, as its approval card says it: what its Jobs may do, the tables its template names (the plugin's words,
 * never a workspace table's name, which the reader may not open), its tools, whom it may consult or escalate to, whether it learns.
 */
export type Grants = {
  bundles: string[];
  tables: string[] | "all";
  /** The tables its template names that it is made without: not set up, or not open to the Job. */
  missingTables: string[];
  tools: string[];
  consultMode: string;
  /** The agents it may consult, by name: the workspace's own agents of the plugin, as the approval binds them. */
  consults: string[];
  escalateMode: string;
  preferAgents: boolean;
  selfLearning: string[];
  /** The skill packages it is given, by id: a community one is flagged on the card as instructions from outside. */
  skillPackageIds: string[];
  /** What it is told, the template's instructions: approved with what it may do, as the create hashes them. */
  instructions: string;
};

/** The tables its template names, by the template's names: those the agent is given, and those it is made without. */
function tablesOf(
  named: string[] | "all" | undefined,
  dataTables: unknown,
  plan: Pick<Awaited<ReturnType<typeof templatePlan>>, "recorded" | "workspaceTables" | "items">,
): Pick<Grants, "tables" | "missingTables"> {
  if (!Array.isArray(named) || !Array.isArray(dataTables)) return { tables: "all", missingTables: [] };
  const given = new Set(dataTables.filter((t): t is string => typeof t === "string"));
  // A table the same setup makes is named by its item (`{ $item }`): given too.
  const made = (dataTables as unknown[]).flatMap((t) => {
    const item = (t as { $item?: unknown } | null)?.$item;
    return typeof item === "number" ? [plan.items[item]?.from] : [];
  });
  const has = (n: string) =>
    plan.recorded.some(([r, id]) => same(r, n) && given.has(id)) ||
    plan.workspaceTables.some((t) => given.has(t.id) && same(t.name, n)) ||
    made.some((from) => from !== undefined && same(from, `primitive:${n}`));
  return { tables: named.filter(has), missingTables: named.filter((n) => !has(n)) };
}

/**
 * What an agent a Job proposes from a template would be given, read now: as the approver reads it (`grants`), and as one hash, which
 * its making compares (`approvedOver`), so a table, tool or agent to consult set up while the Approval waits is never given unseen.
 * Undefined for one not made now.
 */
export async function templateGrants(
  db: Db,
  job: { workspaceId: string; runId: string },
  input: unknown,
): Promise<{ digest: string; grants: Grants } | undefined> {
  const parsed = FromTemplate.safeParse(input);
  if (!parsed.success) return undefined;
  // Read as the Job: a Job caller never reads `actorId` (`tableCaller`), so no person is looked up.
  const caller = { access: { workspaceId: job.workspaceId }, actorId: "", job: { runId: job.runId } };
  const found = await templateOf({ db, access: caller.access }, parsed.data.pluginId, parsed.data.template).catch(() => undefined);
  if (!found) return undefined;
  const plan = await templatePlan(db, caller, found, parsed.data);
  return { digest: plan.grants, grants: await grantsOf(db, found, plan) };
}

/** What the agent of `plan` is given, as a card or the form says it (`Grants`). */
async function grantsOf(db: Db | Tx, found: Awaited<ReturnType<typeof templateOf>>, plan: Awaited<ReturnType<typeof templatePlan>>): Promise<Grants> {
  const given = (plan.items.find((i) => i.tool === "agents_create")?.input ?? {}) as {
    bundles?: string[];
    dataTables?: unknown;
    toolIds?: unknown;
    consults?: unknown[];
    consultMode?: string;
    escalateMode?: string;
    preferAgents?: boolean;
    selfLearning?: string[];
    skillPackageIds?: unknown;
  };
  const toolIds = Array.isArray(given.toolIds) ? given.toolIds.filter((v): v is string => typeof v === "string") : [];
  const tools = toolIds.length
    ? (await db.select({ name: toolsTable.name }).from(toolsTable).where(inArray(toolsTable.id, toolIds)))
        .map((r) => r.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const consultIds = (given.consults ?? []).flatMap((c) => {
    const agentId = (c as { agentId?: unknown } | null)?.agentId;
    return typeof agentId === "string" ? [agentId] : [];
  });
  // Workspace agents only (`templateGrants`): a private one is never named here.
  const consults = consultIds.length
    ? (
        await db
          .select({ name: agents.name })
          .from(agents)
          .where(and(inArray(agents.id, consultIds), everyone("agent")))
      )
        .map((a) => a.name)
        .sort((a, b) => a.localeCompare(b))
    : [];
  const grants: Grants = {
    bundles: given.bundles ?? [],
    ...tablesOf(found.definition.tables, given.dataTables, plan),
    tools,
    consultMode: given.consultMode ?? "disabled",
    consults,
    escalateMode: given.escalateMode ?? "disabled",
    preferAgents: given.preferAgents ?? false,
    selfLearning: given.selfLearning ?? [],
    skillPackageIds: Array.isArray(given.skillPackageIds) ? given.skillPackageIds.filter((v): v is string => typeof v === "string") : [],
    instructions: found.definition.systemPrompt,
  };
  return grants;
}

/**
 * Makes an agent from template `template` of plugin `pluginId`, as `agents.create` makes one, with the plugin's tables it works on
 * that aren't made yet, in one transaction: refused, nothing is made. Its tools are the workspace's shared ones its template names,
 * each starting on Ask; what isn't there yet (a tool, a skill the install didn't import, a table) is in `waiting`, and the agent
 * works without it. Refused for a plugin whose installed version was found to be malware.
 */
export async function createFromTemplate(context: PluginContext, input: z.output<typeof FromTemplate>): Promise<{ id: string; waiting: Text[] }> {
  return inSpan(traces, "agent.createFromTemplate", { "dispand.plugin.id": input.pluginId }, errorKind, async () => {
    // An agent a Job makes is the workspace's: a private one is a person's own.
    if (context.job && ownersAlone(input)) throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
    const found = await templateOf(context, input.pluginId, input.template);
    const { plugin, definition } = found;
    // Approved at the plugin's version then: another version is another proposal (`templateNow`).
    if (context.job && context.approvedOver && context.approvedOver.name !== plugin.sha)
      throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));

    const out = await context.db.transaction(async (tx) => {
      // Made from the version checked above: an update meanwhile waits for it, or went first and this looks again.
      const [held] = await tx
        .select({ sha: plugins.sha, contentDigest: plugins.contentDigest })
        .from(plugins)
        .where(eq(plugins.id, plugin.id))
        .for("no key update");
      if (!held || held.sha !== plugin.sha || held.contentDigest !== plugin.contentDigest)
        throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));
      const { items, waiting, grants, review } = await templatePlan(tx, context, found, input);
      // As the person read it in the preview: an update or a setup meanwhile is read again first.
      if (input.reviewed !== undefined && input.reviewed !== review)
        throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));
      // Approved as it would be given then (`templateGrants`): what was set up since is another proposal.
      if (context.job && context.approvedOver && context.approvedOver.digest !== grants)
        throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));
      // As the caller, already admitted. An approved item's Audit row is the item's own, written once it is made: not each write's.
      const { outcomes } = await runItemsAsOwner({ ...context, db: tx, admitted: { by: context.actorId }, auditCall: undefined }, plugin.id, items, held.sha);
      const refused = outcomes.find((o) => o.outcome === "refused");
      // One refusal undoes all: a table made for an agent that isn't is not left behind.
      if (refused?.error) {
        const error = refused.error;
        throw "key" in error ? new ORPCError("BAD_REQUEST", message(error.key, error.values)) : new ORPCError("BAD_REQUEST", external(error.text));
      }
      const agent = outcomes.find((o) => o.tool === "agents_create" && o.outcome === "made");
      if (!agent?.id) throw new ORPCError("BAD_REQUEST", message("agent.template.notMade", { template: definition.name }));
      // An approved item's Audit row, naming the agent, commits with it.
      await context.auditCall?.(tx, agent.id);
      return { id: agent.id, waiting };
    });
    made.add(1, { "dispand.agent.access": input.access });
    return out;
  });
}

/**
 * The templates of the workspace's installed plugins, each with its instructions, what it names, how many of the workspace's
 * agents follow it, and whether agents can be made from it now (`pending`). Plugin text and counts only: never whose agents.
 */
export const templates = memberProcedure.handler(async ({ context }) => {
  const { workspaceId } = context.access;
  const rows = await context.db
    .select({ id: plugins.id, name: plugins.name, definitions: plugins.definitions })
    .from(plugins)
    .where(and(eq(plugins.workspaceId, workspaceId), ne(plugins.source, "generated")))
    .orderBy(asc(plugins.name), asc(plugins.id));
  const template = sql<string>`lower(${agents.pluginComponent})`;
  const following = await context.db
    .select({ pluginId: agents.pluginId, template, n: count() })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), everyone("agent"), isNotNull(agents.pluginId)))
    .groupBy(agents.pluginId, template);
  return rows.flatMap((p) =>
    p.definitions.agents.map((d) => ({
      pluginId: p.id,
      plugin: p.name,
      name: d.name,
      description: d.description ?? "",
      systemPrompt: d.systemPrompt,
      skills: d.skills,
      tools: d.tools,
      usedBy: following.find((f) => f.pluginId === p.id && f.template === d.name.toLowerCase())?.n ?? 0,
      pending: isPending(p.definitions, d.name),
    })),
  );
});

/** What making an agent from a template would make and leave, read now, nothing made: the tables made with it, and what it waits for. */
export const templatePreview = memberProcedure
  .input(FromTemplate.pick({ pluginId: true, template: true, harnessId: true }))
  .handler(async ({ input, context }) => {
    const found = await templateOf(context, input.pluginId, input.template);
    const plan = await templatePlan(context.db, context, found, { name: found.definition.name, harnessId: input.harnessId, access: "workspace" });
    const { systemPrompt, skills, tools } = found.definition;
    // The template as reviewed: the form shows these, never a list read before, so what it shows is what `reviewed` confirms.
    // What it is given besides, as `reviewed` binds it: what its Jobs may do, the tables it names, whom it asks, whether it learns.
    const grants = await grantsOf(context.db, found, plan);
    return { tables: plan.tables, waiting: plan.waiting, reviewed: plan.review, shown: { systemPrompt, skills, tools }, grants };
  });

/** A member makes an agent from a plugin's template (`createFromTemplate`); a Job, once a person approved it (`agents_create_from_template`): an agent a Job makes is the workspace's. */
export const fromTemplate = memberProcedure.input(FromTemplate).handler(({ input, context }) => createFromTemplate(context, input));
