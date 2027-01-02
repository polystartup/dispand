import { everyone, restrictedAt } from "../access/kinds.ts";
import { and, eq, exists, isNull, ne, notExists, or, type SQL } from "drizzle-orm";
import { accessible } from "../access/check.ts";
import type { Db, Tx } from "../db/client.ts";
import { skillsAndTools } from "../agents/skills-and-tools.ts";
import { unaskedByAgent } from "../agents/tool-ask.ts";
import { isServed } from "../git/actions.ts";
import { agents, runners, tools, triggers } from "../db/schema.ts";
import { type Message, say, stored } from "../messages/index.ts";

// Polls only read: the scheduler calls a tool outside any Job, so an action it may
// call is one the workspace lets polls read, and never one an agent must ask before using. On a tool of private
// accounts it is also one the tool marks read-only, whatever the workspace lets: a colleague may change what a poll calls there.

/** The actions polls may read: the owner's choice, or the ones the server marks read-only until there is one. */
export const pollableNames = (tool: Pick<typeof tools.$inferSelect, "pollable" | "actions">) =>
  tool.pollable ?? tool.actions.flatMap((a) => (a.readOnly ? [a.name] : []));

/** Whether a poll may call the action whoever chose it: on a tool of private accounts, only one the tool marks read-only. */
const onlyReads = (tool: Pick<typeof tools.$inferSelect, "signInMode" | "actions">, action: string) =>
  tool.signInMode !== "private" || tool.actions.some((a) => a.name === action && a.readOnly === true);

/**
 * Each of the tool's actions, whether a poll may read it now, and the agents that must ask before using it: the workspace's, and `agentId`, the
 * one whose poll it is. Someone's private agent holds back no other's poll, and is told of nowhere here.
 */
export async function pollableActions(db: Db | Tx, workspaceId: string, toolId: string, agentId?: string) {
  const [tool] = await db
    .select()
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.workspaceId, workspaceId)));
  if (!tool) return null;
  // Every agent that holds the tool, chosen or through a skill that requires it; one without a
  // choice of its own asks before every action.
  const owned = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), or(everyone("agent"), agentId === undefined ? undefined : eq(agents.id, agentId))));
  // Under strict permissions, only the grants that still hold, as in its Jobs.
  const chosen = await unaskedByAgent(db, workspaceId, tool);
  const holders: { name: string; unasked: string[] }[] = [];
  for (const agent of owned) {
    const mine = chosen.get(agent.id);
    if (mine) holders.push({ name: agent.name, unasked: mine });
    else if ((await skillsAndTools(db, agent.id)).tools.some((t) => t.toolId === toolId)) holders.push({ name: agent.name, unasked: [] });
  }
  const allowed = new Set(pollableNames(tool));
  // Dispand's own actions (`git/actions.ts`) each work for an agent's Job only, so a poll is never offered one.
  return tool.actions
    .filter((a) => !isServed(tool.catalogId, a.name))
    .map((a) => {
      const askedBy = holders.filter((h) => !h.unasked.includes(a.name)).map((h) => h.name);
      return {
        name: a.name,
        readOnly: a.readOnly === true,
        allowed: allowed.has(a.name),
        askedBy,
        pollable: !tool.disabled.includes(a.name) && allowed.has(a.name) && askedBy.length === 0 && onlyReads(tool, a.name),
        ...(tool.disabled.includes(a.name) ? { disabled: true as const } : {}),
      };
    });
}

/** Whether a poll may call `action` of the tool now (checked at a trigger's creation and at every dispatch). */
export async function isPollable(db: Db | Tx, workspaceId: string, toolId: string, action: string, agentId?: string): Promise<boolean> {
  return (await pollableActions(db, workspaceId, toolId, agentId))?.find((a) => a.name === action)?.pollable === true;
}

/**
 * Why a poll of `agentId` may not call `action` of the tool now, or null when it may: the tool is
 * of the agent's workspace, the agent holds it, and the action is pollable. A tool on a runner, only one that may serve the
 * poll: a Workspace runner, whose registrant may open the agent and its trigger `triggerId` (`runners/serves.ts`), as they hold the machine that reads it. Checked when a poll trigger is
 * made or changed, before each call, before each Job, and before each start of a poll Job's session.
 */
export async function pollProblem(
  db: Db | Tx,
  agentId: string,
  toolId: string,
  action: string,
  { jobWorkspaceId, triggerId }: { jobWorkspaceId?: string; triggerId?: string } = {},
): Promise<Message | null> {
  const [agent] = await db.select({ workspaceId: agents.workspaceId }).from(agents).where(eq(agents.id, agentId));
  if (!agent) return say("tools.poll.agentLacks");
  const placed = exists(
    db
      .select({ id: runners.id })
      .from(runners)
      .where(
        and(
          eq(runners.id, tools.runnerId),
          eq(runners.workspaceId, agent.workspaceId),
          isNull(runners.revokedAt),
          jobWorkspaceId ? eq(runners.workspaceId, jobWorkspaceId) : undefined,
        ),
      ),
  );
  const registrant = { db, ownerId: runners.ownerId };
  const mayOpen = db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), accessible("agent", registrant, "view")));
  const mayOpenTrigger =
    triggerId &&
    db
      .select({ id: triggers.id })
      .from(triggers)
      .where(and(eq(triggers.id, triggerId), accessible("trigger", registrant, "view")));
  // Only of a tool placed in the agent's workspace: any other is gone, as `toolPollProblem` says.
  const [unserved] = await db
    .select({ id: runners.id })
    .from(tools)
    .innerJoin(runners, eq(runners.id, tools.runnerId))
    .where(
      and(
        eq(tools.id, toolId),
        eq(tools.kind, "runner"),
        eq(tools.workspaceId, agent.workspaceId),
        placed,
        or(restrictedAt(runners.access), notExists(mayOpen), mayOpenTrigger ? notExists(mayOpenTrigger) : undefined),
      ),
    );
  if (unserved) return say("tools.poll.notServed");
  return toolPollProblem(db, agent.workspaceId, toolId, action, async () => (await skillsAndTools(db, agentId)).tools.some((t) => t.toolId === toolId), {
    placed,
    agentId,
  });
}

/** `pollProblem` as the stored message a record keeps (a skipped poll's or item's reason). */
export async function pollProblemText(db: Db | Tx, agentId: string, toolId: string, action: string, triggerId?: string): Promise<string | null> {
  const problem = await pollProblem(db, agentId, toolId, action, triggerId ? { triggerId } : {});
  return problem && stored(problem.key, problem.values);
}

/** A poll calls a tool its agent has: why it can't when the agent doesn't (`holds`), or null. */
export const holdsProblem = (holds: boolean): Message | null => (holds ? null : say("tools.poll.agentLacks"));

/** `pollProblem` for an agent that isn't made yet: `holds` says whether it will have the tool. */
export async function toolPollProblem(
  db: Db | Tx,
  workspaceId: string,
  toolId: string,
  action: string,
  holds: () => boolean | Promise<boolean>,
  { placed, agentId }: { placed?: SQL; agentId?: string } = {},
): Promise<Message | null> {
  const [tool] = await db
    .select({ id: tools.id, disabled: tools.disabled, signInMode: tools.signInMode, actions: tools.actions })
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.workspaceId, workspaceId), placed && or(ne(tools.kind, "runner"), placed)));
  if (!tool) return say("tools.poll.gone");
  if (tool.disabled.includes(action)) return say("tools.poll.disabled");
  const lacks = holdsProblem(await holds());
  if (lacks) return lacks;
  if (!onlyReads(tool, action)) return say("tools.poll.onlyReads");
  if (!(await isPollable(db, workspaceId, toolId, action, agentId))) return say("tools.poll.notReadable");
  return null;
}
