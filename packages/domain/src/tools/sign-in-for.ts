import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, tools, toolSignIns, user, workspaces } from "../db/schema.ts";
import { type MessageKey, type MessageValues, stored } from "../messages/index.ts";
import { ownWork } from "../runners/grants.ts";
import { authorize } from "../workspace/authorize.ts";

// Which credential a call of a tool uses: the one choice every call goes through. A shared account is its tool's own. On the tool
// of private accounts, it is the sign-in of the person whose own, private work the call is (`ownWork`), read at each call, or
// none: never another person's, nor a shared one.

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
/** None: why, as a stored sentence. `missing`: its person has none that works; `refused`: no private account may serve this work. */
export type NoSignIn = { tool: ToolRow; refused: string; kind: "missing" | "refused" };

/** The credential a call of `tool` for `work` uses now, or why it has none. */
export async function signInFor(db: Db | Tx, tool: ToolRow, work: Work): Promise<SignIn | NoSignIn> {
  if (tool.signInMode !== "private") return { tool, mine: null };
  const none = (kind: NoSignIn["kind"], key: MessageKey, values: MessageValues = {}): NoSignIn => ({
    tool,
    refused: stored(key, { name: tool.name, ...values }),
    kind,
  });
  // A poll reads for its trigger, in no one's conversation.
  const own = "triggerId" in work ? { person: null, shared: false } : await ownWork(db, work.runId);
  // Everyone in the workspace reads what a shared conversation says, and what it consulted.
  if (own.shared) return none("refused", "tools.fail.ownShared");
  if ("triggerId" in work || !own.person) return none("refused", "tools.fail.ownNobody");
  const [found] = await db
    .select({ name: user.name, mine: toolSignIns, organizationId: workspaces.organizationId, conversationId: runs.conversationId })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .innerJoin(user, eq(user.id, own.person))
    .leftJoin(toolSignIns, and(eq(toolSignIns.userId, user.id), eq(toolSignIns.toolId, tool.id)))
    .where(eq(runs.id, work.runId));
  const mine = found?.mine;
  // One who may no longer open the workspace has none there, whatever row is left.
  if (!mine || mine.oauthStatus === "authorize" || !(await authorize(db, own.person, found.organizationId, tool.workspaceId)))
    // Said to its person in their conversation; by a consulted agent, to the one that asked it.
    return found?.conversationId === work.runId
      ? none("missing", "tools.fail.ownMissing")
      : none("missing", "tools.fail.ownMissingOf", { person: found?.name ?? "" });
  if (mine.oauthStatus === "reauthorize") return none("missing", "tools.fail.reauthorize");
  return { tool, mine };
}
