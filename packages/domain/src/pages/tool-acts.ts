import { call, ORPCError } from "@orpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import { agents, agentSkills, agentTools, skillPackages, tools } from "../db/schema.ts";
import { requiredToolIds } from "../agents/skills-and-tools.ts";
import { Permission, savedPermissions, type StrictTargets, strictTargets } from "../agents/tool-ask.ts";
import { message } from "../messages/index.ts";
import { can } from "../workspace/permissions.ts";
import { enabledActions } from "../tools/catalog.ts";
import { openAccount } from "../tools/access.ts";
import { triggerReader } from "../triggers/access.ts";
import type { PageAct } from "./acts.ts";
import { inReach, manageable } from "./agent-acts.ts";
import type { PageRead } from "./reads.ts";
import { asShown, sameToken, shownToken } from "./shown.ts";

// What a page with manager rights changes of what the workspace's agents may do without asking (`changeToolPermissions`):
// each action of a tool an agent has, Run, Ask or Off, through the agents' own procedure and its checks, as the manager who
// has the page open, on their click. Only the agents a page may manage (`agent-acts.ts`); never a limit by arguments, a
// tool's set-up, its headers, keys or sign-in.

/** Each manageable agent's tools reached by URL or a runner, with each enabled action's permission, as the agent's page shows them. */
export const toolPermissions: PageRead = {
  name: "tool_permissions",
  input: z.object({}),
  output: z.array(
    z.object({
      agentId: z.string(),
      agentName: z.string(),
      tools: z.array(
        z.object({
          toolId: z.string(),
          name: z.string(),
          actions: z.array(
            z.object({
              name: z.string(),
              description: z.string(),
              readOnly: z.boolean(),
              permission: Permission,
              seen: z.string().describe("What the page read of the action and its tool, opaque: give it back to tool_permissions_set"),
            }),
          ),
        }),
      ),
    }),
  ),
  read: async (context) => {
    const { workspaceId } = context.access;
    const found = await context.db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(manageable(workspaceId))
      .orderBy(asc(agents.name), asc(agents.id));
    // shortcut: one set of reads per agent, as its page makes them; one statement once a workspace has hundreds of agents.
    return Promise.all(
      found.map(async (agent) => {
        const chosen = await context.db.select({ id: agentTools.toolId }).from(agentTools).where(eq(agentTools.agentId, agent.id));
        const packages = await context.db
          .select({ requiredToolIds })
          .from(agentSkills)
          .innerJoin(skillPackages, eq(skillPackages.id, agentSkills.packageId))
          .where(and(eq(agentSkills.agentId, agent.id), eq(skillPackages.workspaceId, workspaceId)));
        const ids = [...new Set([...chosen.map((t) => t.id), ...packages.flatMap((p) => p.requiredToolIds)])];
        const toolRows = ids.length
          ? await context.db
              .select()
              .from(tools)
              // An account its person can't use isn't shown: the page acts with their rights.
              .where(
                and(inArray(tools.id, ids), eq(tools.workspaceId, workspaceId), inArray(tools.kind, ["http", "runner"]), openAccount(triggerReader(context))),
              )
          : [];
        const saved = await savedPermissions(context.db, { workspaceId, agentId: agent.id, toolRows });
        const strict = await strictTargets(context.db, workspaceId, agent.id, toolRows);
        return {
          agentId: agent.id,
          agentName: agent.name,
          tools: toolRows
            .map((tool) => {
              const { unasked, denied } = saved.get(tool.id)!;
              return {
                toolId: tool.id,
                name: tool.name,
                actions: enabledActions(tool).map((a) => {
                  const permission: Permission = denied.includes(a.name) ? "off" : unasked.includes(a.name) ? "run" : "ask";
                  return {
                    name: a.name,
                    description: a.description,
                    readOnly: a.readOnly === true,
                    seen: shownToken(context.secrets, "action", tool.id, shownOf(agent.id, tool, a, strict, permission)),
                    permission,
                  };
                }),
              };
            })
            .sort((a, b) => a.name.localeCompare(b.name)),
        };
      }),
    );
  },
};

/**
 * What a page read of an action: all of it as its tool lists it now (its description, whether it only reads, its input and
 * output), the tool's revision, which a repoint moves, and with strict permissions what a Run is given for (`strictTargets`:
 * the plugin's commit, the skills' files, the agent's revision), and its permission as shown. A Run is given only for the action
 * and target the manager saw, over the decision they saw.
 */
const shownOf = (
  agentId: string,
  tool: Parameters<StrictTargets>[0] & { permissionRevision: number },
  action: object,
  strict: StrictTargets | null,
  permission: Permission,
) => ({ agentId, action, revision: tool.permissionRevision, target: strict?.(tool) ?? null, permission });

/** The permission an action's token was shown with, read as it is now; refused when it holds none of the three (`pages.toolMoved`). */
async function shownAs(context: Parameters<PageAct["act"]>[0], input: { agentId: string; toolId: string; action: string; seen: string }): Promise<Permission> {
  const [tool] = await context.db
    .select()
    .from(tools)
    .where(and(eq(tools.id, input.toolId), eq(tools.workspaceId, context.access.workspaceId)));
  const action = tool && enabledActions(tool).find((a) => a.name === input.action);
  const strict = tool ? await strictTargets(context.db, context.access.workspaceId, input.agentId, [tool]) : null;
  const found =
    action &&
    Permission.options.find((p) => sameToken(shownToken(context.secrets, "action", tool.id, shownOf(input.agentId, tool, action, strict, p)), input.seen));
  if (!found) throw new ORPCError("CONFLICT", message("pages.toolMoved"));
  return found;
}

/** One action of one of an agent's tools set to Run, Ask or Off, as the agent's page sets it. */
const toolPermissionsSet: PageAct = {
  name: "tool_permissions_set",
  applies: "token",
  input: z.object({ agentId: z.string().max(64), toolId: z.string().max(64), action: z.string().max(200), permission: Permission, seen: z.string().max(128) }),
  act: async (context, { seen, ...input }: { agentId: string; toolId: string; action: string; permission: Permission; seen: string }, page) => {
    const { workspaceId } = context.access;
    await inReach(context.db, workspaceId, input.agentId);
    const { router } = await import("../rpc/router.ts");
    // Which permission the page showed, of the three its token can hold: the write holds to it under its locks (`permissionSeen`).
    const seenAs = await shownAs(context, { ...input, seen });
    const pageAct = async (tx: Tx, id: string) => {
      await page.hold(tx);
      // Read in the save's transaction, after its lock: one made private or given to a plugin meanwhile is out of reach.
      await inReach(tx, workspaceId, id);
      // The procedure admits a member: whoever has the page open still holds the power's permission, read with the save's locks held.
      if (!(await can(tx, workspaceId, context.actorId, "settings"))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
      // The action, its tool and its strict target as the page read them: a repoint, a plugin update, or any change of what it lists of the action since, is refused.
      const [tool] = await tx.select().from(tools).where(eq(tools.id, input.toolId)).for("share");
      const action = tool && enabledActions(tool).find((a) => a.name === input.action);
      if (!action) throw new ORPCError("CONFLICT", message("pages.toolMoved"));
      // The target the Run was just written for, read in the same transaction (`runOn`): a plugin updated since is refused.
      const strict = await strictTargets(tx, workspaceId, id, [tool]);
      asShown(context.secrets, { kind: "action", id: tool.id, value: shownOf(id, tool, action, strict, seenAs) }, seen, "pages.toolMoved");
      await page.ok(tx, null, { agentId: id, toolId: input.toolId, action: input.action, decision: input.permission });
    };
    await call(router.agents.setToolPermission as never, input as never, {
      context: { ...context, pageAct, permissionSeen: seenAs } as never,
      path: ["agents", "setToolPermission"],
    });
    // shortcut: told committed once the procedure returns, as an agent's change is (`agent-acts.ts`).
    page.committed();
    return { ok: true };
  },
};

export const TOOL_ACTS: PageAct[] = [toolPermissionsSet];
