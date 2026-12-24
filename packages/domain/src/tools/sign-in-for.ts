import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, tools, toolSignIns, triggers, user, workspaces } from "../db/schema.ts";
import { type MessageKey, type MessageValues, stored } from "../messages/index.ts";
import { ownWork, RUN_FACTS } from "../runners/grants.ts";
import { authorize } from "../workspace/authorize.ts";

// Which credential a call of a tool uses: the one choice every call goes through. A tool with one account (`shared`) uses its
// own; one where each person signs in (`each`), the sign-in of the person whose own work the call is, read at each call, or
// none: never another person's, nor the tool's.

type ToolRow = typeof tools.$inferSelect;

/**
 * Whose work a call is: a run's, made by its agent `agentId` (null for a workflow's Tool step, which no agent makes), or a
 * poll's own call for its trigger, before any Job.
 */
export type Work = { runId: string; agentId: string | null } | { triggerId: string };

/** The credential chosen: the tool's own, or `mine`, a person's sign-in. */
export type SignIn = {
  tool: ToolRow;
  mine: typeof toolSignIns.$inferSelect | null;
};
/** None: why, as a stored sentence. `missing`: its person has none that works; `refused`: theirs may not serve this work. */
export type NoSignIn = { tool: ToolRow; refused: string; kind: "missing" | "refused" };

/** What `signInFor` needs to know of the work: its person, where, and how it started. */
type Origin = { person: string | null; workspaceId: string; organizationId: string; chat: boolean; byTrigger: boolean; shared: boolean };

async function originOf(db: Db | Tx, work: Work): Promise<Origin | undefined> {
  if ("triggerId" in work) {
    const [found] = await db
      .select({ person: triggers.ownerId, workspaceId: agents.workspaceId, organizationId: workspaces.organizationId })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
      .where(eq(triggers.id, work.triggerId));
    return found && { ...found, chat: false, byTrigger: true, shared: false };
  }
  const conversation = alias(runs, "conversation");
  const [found] = await db
    .select({ run: RUN_FACTS, organizationId: workspaces.organizationId, conversationId: runs.conversationId, sharedAt: conversation.sharedAt })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(eq(runs.id, work.runId));
  if (!found) return undefined;
  const own = await ownWork(db, found.run);
  return {
    person: own?.person ?? null,
    workspaceId: found.run.workspaceId,
    organizationId: found.organizationId,
    chat: found.conversationId === work.runId,
    byTrigger: own?.how === "trigger",
    shared: found.sharedAt !== null,
  };
}

/** The credential a call of `tool` for `work` uses now, or why it has none. */
export async function signInFor(db: Db | Tx, tool: ToolRow, work: Work): Promise<SignIn | NoSignIn> {
  if (tool.signInMode !== "each") return { tool, mine: null };
  const none = (kind: NoSignIn["kind"], key: MessageKey, values: MessageValues = {}): NoSignIn => ({
    tool,
    refused: stored(key, { name: tool.name, ...values }),
    kind,
  });
  const origin = await originOf(db, work);
  // Everyone in the workspace reads what a shared conversation says, and what it consulted.
  if (origin?.shared) return none("refused", "tools.fail.ownShared");
  if (!origin?.person) return none("refused", "tools.fail.ownNobody");
  const [found] = await db
    .select({ name: user.name, mine: toolSignIns })
    .from(user)
    .leftJoin(toolSignIns, and(eq(toolSignIns.userId, user.id), eq(toolSignIns.toolId, tool.id)))
    .where(eq(user.id, origin.person));
  const mine = found?.mine;
  const person = found?.name ?? "";
  // One who may no longer open the workspace has none there, whatever row is left.
  if (!mine || mine.oauthStatus === "authorize" || !(await authorize(db, origin.person, origin.organizationId, origin.workspaceId)))
    return origin.chat ? none("missing", "tools.fail.ownMissing") : none("missing", "tools.fail.ownMissingOf", { person });
  if (origin.byTrigger && !mine.forTriggers) return none("refused", "tools.fail.ownNotForTriggers", { person });
  if (mine.oauthStatus === "reauthorize") return none("missing", "tools.fail.reauthorize");
  return { tool, mine };
}
