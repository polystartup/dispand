import { ORPCError } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { StorableText } from "../text.ts";
import { plugins, tables } from "../db/schema.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { errorKind } from "../log.ts";
import { external, message, say, type Text } from "../messages/index.ts";
import { ModelName } from "../harnesses/procedures.ts";
import { memberProcedure } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import type { PluginContext } from "./common.ts";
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
});

/**
 * Makes an agent from template `template` of plugin `pluginId`, as `agents.create` makes one, with the plugin's tables it works on
 * that aren't made yet, in one transaction: refused, nothing is made. Its tools are the workspace's shared ones its template names,
 * each starting on Ask; what isn't there yet (a tool, a skill the install didn't import, a table) is in `waiting`, and the agent
 * works without it. Refused for a plugin whose installed version was found to be malware.
 */
export async function createFromTemplate(context: PluginContext, input: z.output<typeof FromTemplate>): Promise<{ id: string; waiting: Text[] }> {
  return inSpan(traces, "agent.createFromTemplate", { "dispand.plugin.id": input.pluginId }, errorKind, async () => {
    // An agent a Job makes is the workspace's: a private one is a person's own.
    if (context.job && input.access === "private") throw new ORPCError("FORBIDDEN", message("auth.personOnly"));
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
      .where(and(eq(plugins.id, input.pluginId), eq(plugins.workspaceId, context.access.workspaceId)));
    // A generated plugin holds a conversation's drafts, which its setup makes: none is a template.
    if (!plugin || plugin.source === "generated") throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
    const definition = plugin.definitions.agents.find((d) => same(d.name, input.template));
    if (!definition) throw new ORPCError("NOT_FOUND", message("agent.template.notFound", { template: input.template, plugin: plugin.name }));
    // An update hasn't reached every agent of it yet: one made now would start from a version the next update doesn't work from.
    if (isPending(plugin.definitions, definition.name)) throw new ORPCError("CONFLICT", message("agent.template.pending", { template: definition.name }));
    const scan = plugin.contentDigest && context.pluginScans ? await context.pluginScans.scanOf(plugin.contentDigest) : null;
    if (scan?.status === "scanned" && scan.verdict === "malicious")
      throw new ORPCError("FORBIDDEN", message("agent.template.malware", { plugin: plugin.name }));

    const recorded = Object.entries(plugin.created.from ?? {}).flatMap(([key, id]) => (key.startsWith("primitive:") ? [[key.slice(10), id] as const] : []));
    const live = recorded.length
      ? new Set((await context.db.select({ id: tables.id }).from(tables).where(eq(tables.workspaceId, context.access.workspaceId))).map((t) => t.id))
      : new Set<string>();
    const isMade = (name: string) => recorded.some(([n, id]) => same(n, name) && live.has(id));
    // Approved at the plugin's version then: another version is another proposal (`templateNow`).
    if (context.job && context.approvedOver && context.approvedOver.name !== plugin.sha)
      throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));
    // A Job makes no table here: what the template works on that isn't there waits for a person to make it.
    const primitives = !context.job && Array.isArray(definition.tables) ? missingTables(plugin.definitions, definition.tables, isMade) : [];
    const pick = { primitives, agents: [{ name: definition.name, harnessId: input.harnessId, as: input.name }] };
    const own = { description: input.description, model: input.model, access: input.access, extraInstructions: input.extraInstructions };

    const out = await context.db.transaction(async (tx) => {
      // Made from the version checked above: an update meanwhile waits for it, or went first and this looks again.
      const [held] = await tx
        .select({ sha: plugins.sha, contentDigest: plugins.contentDigest })
        .from(plugins)
        .where(eq(plugins.id, plugin.id))
        .for("no key update");
      if (!held || held.sha !== plugin.sha || held.contentDigest !== plugin.contentDigest)
        throw new ORPCError("CONFLICT", message("agent.template.changed", { plugin: plugin.name }));
      // What a table it makes refers to, or the agent works on, by name: one only managers open is as if not there.
      const unseen = await hiddenTables(tx, tableCaller(context));
      const { items, waiting } = await setupItems(tx, context.access.workspaceId, plugin.id, pick, { template: { ...own, unseen } });
      // A table only managers open, which a manager marked so, is theirs to give: the agent is made without it.
      const item = items.find((i) => i.tool === "agents_create");
      const scope = (item?.input as { dataTables?: unknown } | undefined)?.dataTables;
      const named = Array.isArray(scope) ? scope.filter((t): t is string => typeof t === "string") : [];
      const hidden = new Set(named.filter((t) => unseen.has(t)));
      if (hidden.size) {
        (item!.input as { dataTables: unknown[] }).dataTables = (scope as unknown[]).filter((t) => typeof t !== "string" || !hidden.has(t));
        // Said as a table not there: by the template's name, never what the table is called now, nor that it exists.
        const current = await tx
          .select({ id: tables.id, name: tables.name })
          .from(tables)
          .where(inArray(tables.id, [...hidden]));
        const names = Array.isArray(definition.tables) ? definition.tables : [];
        for (const t of current) {
          const name = names.find((n) => recorded.some(([r, id]) => same(r, n) && id === t.id)) ?? names.find((n) => same(n, t.name));
          if (name) waiting.push({ definition: `agent:${definition.name}`, reason: say("plugins.setup.waiting.noTable", { table: name }) });
        }
      }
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
      // What it waits for, and what a table made for it was made without.
      const ours = (key: string) => key === `agent:${definition.name}` || primitives.some((p) => key === `primitive:${p}` || key.startsWith(`field:${p}.`));
      return { id: agent.id, waiting: waiting.filter((w) => ours(w.definition)).map((w) => w.reason) };
    });
    made.add(1, { "dispand.agent.access": input.access });
    return out;
  });
}

/** A member makes an agent from a plugin's template (`createFromTemplate`); a Job, once a person approved it (`agents_create_from_template`): an agent a Job makes is the workspace's. */
export const fromTemplate = memberProcedure.input(FromTemplate).handler(({ input, context }) => createFromTemplate(context, input));
