import { ORPCError } from "@orpc/server";
import { PluginServer } from "@dispand/runner-protocol";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { plugins as pluginsTable, runners, tools as toolsTable } from "../db/schema.ts";
import { newId } from "../ids.ts";
import type { Admitted, InitialContext } from "../rpc/context.ts";
import { permittedTo } from "../rpc/context.ts";
import { TRANSPORTS } from "../tools/mcp.ts";
import { createTool, Name, nameTaken, recordToolLife, refreshRunnerActions, view as toolView, Url } from "../tools/store.ts";
import { toolName } from "./components.ts";
import { freeName } from "./names.ts";
import { holdPlugin, recordCreated } from "./created.ts";
import type { PluginComponents } from "./read-plugin.ts";
import { message } from "../messages/index.ts";

/**
 * The input of `plugins.addServer`, and of a setup's `plugins_add_server` item: for an HTTP
 * server, the URL and transport the owner reviewed; for a stdio server, the runner it runs on and
 * the digest of the plugin's files the owner reviewed.
 */
export const AddServerInput = z.union([
  z.strictObject({ pluginId: z.string().max(64), server: Name, url: Url, transport: z.enum(TRANSPORTS) }),
  z.strictObject({ pluginId: z.string().max(64), server: Name, runnerId: z.string().max(100), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }),
]);

/**
 * Adds one of a plugin's HTTP servers as a tool, with no credentials: the owner enters its
 * headers, or signs in, on the tool's page, as for any tool added by URL. It is listed in the
 * plugin's `created` and is the owner's: uninstalling the plugin keeps it.
 */
export const addServer = permittedTo("plugins")
  .input(AddServerInput)
  .handler(async ({ input, context }) => {
    const [plugin] = await context.db
      .select({ name: pluginsTable.name, components: pluginsTable.components, digest: pluginsTable.digest })
      .from(pluginsTable)
      .where(and(eq(pluginsTable.id, input.pluginId), eq(pluginsTable.workspaceId, context.access.workspaceId)));
    if (!plugin) throw new ORPCError("NOT_FOUND", message("plugins.notFound"));
    const server = plugin.components.mcpServers.find((s) => s.name === input.server);
    if (!server) throw new ORPCError("BAD_REQUEST", message("plugins.server.notFound", { name: input.server }));
    if ("runnerId" in input) return addRunnerServer(context, input, plugin, server);
    if (server.type !== "http") throw new ORPCError("BAD_REQUEST", message("plugins.server.onRunner", { name: server.name }));
    if (server.settings.length) throw new ORPCError("BAD_REQUEST", message("plugins.server.needsSetting", { name: server.name }));
    // Stored before servers were added from a setup.
    if (!server.transport) throw new ORPCError("BAD_REQUEST", message("plugins.server.updateToAdd", { name: server.name }));
    if (server.url !== input.url || server.transport !== input.transport)
      throw new ORPCError("CONFLICT", message("plugins.server.changed", { name: server.name }));
    return createTool(
      { ...context, pluginRecord: { pluginId: input.pluginId, from: `server:${server.name}` } },
      {
        name: toolName(server.name),
        url: server.url,
        transport: server.transport,
        headers: {},
        plugin: { id: input.pluginId, component: server.name },
      },
    );
  });

type Plugin = { name: string; components: PluginComponents; digest: string | null };

/**
 * Adds a standard plugin's stdio server as a runner tool on one of the owner's runners. It runs
 * nothing yet: the runner starts it only once its own record allows the plugin's digest and
 * entry (`dispand-runner allow-plugin`, shown on the tool's page). On another runner, the same
 * server is another tool, `<name> (<runner>)`, with grants of its own: on another machine it may
 * act with other keys. Once per runner.
 */
async function addRunnerServer(
  context: InitialContext & Admitted,
  input: Extract<z.infer<typeof AddServerInput>, { runnerId: string }>,
  plugin: Plugin,
  server: PluginComponents["mcpServers"][number],
) {
  if (server.type !== "stdio") throw new ORPCError("CONFLICT", message("plugins.server.changed", { name: server.name }));
  if (!server.entry || !plugin.digest) throw new ORPCError("BAD_REQUEST", message("plugins.server.noFiles", { name: server.name }));
  if (!PluginServer.shape.entry.safeParse(server.entry).success)
    throw new ORPCError("BAD_REQUEST", message("plugins.server.entryTooLarge", { name: server.name }));
  // A runner allows only the standard's names; the tool's page writes it into a command to copy.
  if (!PluginServer.shape.plugin.safeParse(plugin.name).success) throw new ORPCError("BAD_REQUEST", message("plugins.server.badName", { name: server.name }));
  if (plugin.digest !== input.digest) throw new ORPCError("CONFLICT", message("plugins.server.changed", { name: server.name }));
  const [runner] = await context.db
    .select({ id: runners.id, name: runners.name })
    .from(runners)
    .where(and(eq(runners.id, input.runnerId), eq(runners.workspaceId, context.access.workspaceId), isNull(runners.revokedAt)));
  if (!runner) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  const row = await context.db.transaction(async (tx) => {
    await holdPlugin(tx, input.pluginId);
    // Read under the plugin's lock, which every tool it adds and every update takes first: the owner added what they reviewed.
    const [now] = await tx
      .select({ digest: pluginsTable.digest, components: pluginsTable.components })
      .from(pluginsTable)
      .where(eq(pluginsTable.id, input.pluginId));
    const same = now?.components.mcpServers.find((s) => s.name === server.name);
    if (now?.digest !== input.digest || !same || same.type !== "stdio" || JSON.stringify(same.entry) !== JSON.stringify(server.entry))
      throw new ORPCError("CONFLICT", message("plugins.server.changed", { name: server.name }));
    const siblings = await tx
      .select({ name: toolsTable.name, runnerId: toolsTable.runnerId, component: toolsTable.pluginComponent, runnerTool: toolsTable.runnerTool })
      .from(toolsTable)
      .where(and(eq(toolsTable.workspaceId, context.access.workspaceId), eq(toolsTable.pluginId, input.pluginId)));
    if (siblings.some((t) => t.component === server.name && t.runnerTool === null && t.runnerId === runner.id))
      throw new ORPCError("CONFLICT", message("tools.alreadyOnRunner"));
    const taken = new Set(siblings.map((t) => t.name.toLowerCase()));
    // Another copy is named for its runner even when the first was renamed.
    if (siblings.some((t) => t.component === server.name && t.runnerTool === null)) taken.add(toolName(server.name).toLowerCase());
    const name = freeName(taken, toolName(server.name), runner.name);
    const [made] = await tx
      .insert(toolsTable)
      .values({
        id: newId("tool"),
        ownerId: context.actorId,
        workspaceId: context.access.workspaceId,
        name,
        kind: "runner",
        runnerId: runner.id,
        pluginId: input.pluginId,
        pluginComponent: server.name,
        upstream: { name },
      })
      .returning()
      .catch((e: unknown) => nameTaken(e, name));
    await recordCreated(tx, input.pluginId, "tool", made!.id, `server:${server.name}`);
    await recordToolLife(tx, context, "tool.created", made!);
    return made!;
  });
  return toolView(context, await refreshRunnerActions(context.db, context.hub, row));
}
