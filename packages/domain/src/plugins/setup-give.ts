import { everyone } from "../access/check.ts";
import { call, ORPCError } from "@orpc/server";
import { and, asc, eq } from "drizzle-orm";
import { agents as agentProcedures, READ_FIELDS } from "../agents/procedures.ts";
import type { Db } from "../db/client.ts";
import { agents, plugins, type ProposalItem } from "../db/schema.ts";
import { message, reasonOf, type Text } from "../messages/index.ts";
import { agentsWithTables } from "../platform/rights.ts";
import type { PluginContext } from "./common.ts";
import type { ItemOutcome } from "./setup.ts";
import { agentValues } from "./update.ts";

// A tool a template asks for that wasn't set up when an agent was made from it joins that agent only when a manager gives it:
// the plugin's Set up, which adds the tool, offers it to the agents of the templates that ask for it, each named.

/** The tool's name as a template names it: a server of the plugin by its name, a catalog tool as `catalog:<id>`. */
const toolName = (from: string | undefined) => (from?.startsWith("server:") ? from.slice("server:".length) : from?.startsWith("catalog:") ? from : undefined);

/** A setup's items that add a tool, by the name a template gives it. */
const addedTools = (items: { tool: string; from?: string }[]) =>
  items.flatMap((item, at) => {
    const name = item.tool === "plugins_add_server" || item.tool === "tools_add_from_catalog" ? toolName(item.from) : undefined;
    return name ? [{ at, name }] : [];
  });

/**
 * For each tool a setup's `items` add, the workspace's agents made from a template of the plugin that names it: what its Set up
 * offers to give the tool to. Never a private agent: none follows a template.
 */
export async function toolOffers(db: Db, workspaceId: string, pluginId: string, items: ProposalItem[]) {
  const added = addedTools(items);
  if (!added.length) return [];
  const [plugin] = await db.select({ definitions: plugins.definitions }).from(plugins).where(eq(plugins.id, pluginId));
  const following = await db
    .select({ id: agents.id, name: agents.name, template: agents.pluginComponent })
    .from(agents)
    .where(and(eq(agents.pluginId, pluginId), eq(agents.workspaceId, workspaceId), everyone("agent")))
    .orderBy(asc(agents.name), asc(agents.id));
  // A tool by its exact name, as setup resolves it: a catalog id and a server may differ by case alone.
  const asks = (template: string | null, tool: string) =>
    plugin?.definitions.agents.some((d) => template !== null && d.name.toLowerCase() === template.toLowerCase() && d.tools.includes(tool)) ?? false;
  return added.flatMap(({ name }) => {
    const to = following.filter((a) => asks(a.template, name)).map(({ id, name }) => ({ id, name }));
    return to.length ? [{ tool: name, agents: to }] : [];
  });
}

/**
 * Gives each tool a setup just added to the agents `give` pairs it with, as its Set up offered, through the save their own edit
 * goes through, as the manager: each action starts on Ask, as a tool an install gives. The save resubmits the agent as read
 * here and is refused if any of it changed since: it adds the tool and nothing else. One refused is said; the others are given.
 * `give` holds only pairs `offers` names (`setUp` checks it first).
 */
export async function giveTools(
  context: PluginContext,
  pluginId: string,
  offers: Awaited<ReturnType<typeof toolOffers>>,
  outcomes: ItemOutcome[],
  give: { tool: string; agentId: string }[],
): Promise<{ agentId: string; toolId: string; refused?: Text }[]> {
  const out: { agentId: string; toolId: string; refused?: Text }[] = [];
  for (const offer of offers) {
    const made = outcomes.find((o) => o.outcome === "made" && o.id && toolName(o.from) === offer.tool);
    if (!made?.id) continue;
    const picked = (id: string) => give.some((g) => g.agentId === id && g.tool === offer.tool);
    for (const agent of offer.agents.filter((a) => picked(a.id))) {
      try {
        const [row] = await agentsWithTables(context.db).where(and(eq(agents.id, agent.id), eq(agents.pluginId, pluginId)));
        if (!row) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
        const now = await agentValues(context.db, row);
        if (now.toolIds.includes(made.id)) continue;
        await call(
          agentProcedures.update,
          {
            ...now,
            id: agent.id,
            toolIds: [...now.toolIds, made.id],
            toolPermissions: [{ toolId: made.id, unasked: [] }],
            read: Object.fromEntries(READ_FIELDS.filter((f) => f in now).map((f) => [f, now[f as keyof typeof now]])),
          } as never,
          { context: context as never },
        );
        out.push({ agentId: agent.id, toolId: made.id });
      } catch (err) {
        if (!(err instanceof ORPCError)) throw err;
        out.push({ agentId: agent.id, toolId: made.id, refused: reasonOf(err) });
      }
    }
  }
  return out;
}
