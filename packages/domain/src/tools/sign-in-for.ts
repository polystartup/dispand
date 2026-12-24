import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, stepRuns, tools, toolSignInAgents, toolSignIns, user, workspaces } from "../db/schema.ts";
import { CLOUD_SOURCE } from "../engine/harness.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { type MessageKey, type MessageValues, stored } from "../messages/index.ts";
import { ownTrigger, ownWork } from "../runners/grants.ts";
import { authorize } from "../workspace/authorize.ts";

// Which credential a call of a tool uses: the one choice every call goes through. A shared account is its tool's own. On the tool
// of private accounts, it is the sign-in of the person whose own, private work the call is (`ownWork`), read at each call, or
// none: never another person's, nor a shared one.

type ToolRow = typeof tools.$inferSelect;

/**
 * Whose work a call is: a run's, made by its agent `agentId` (null for a workflow's Tool step, which no agent makes), or a
 * poll's own call for its trigger, before any Job, which its owner set and no agent makes.
 */
export type Work = { runId: string; agentId: string | null } | { triggerId: string };

/**
 * The credential chosen: the tool's own, or `mine`, a person's sign-in, for a call of the agent `agentId`: `asks` while that
 * person hasn't allowed the agent to use it, so the call asks them first (`keepApproved`).
 */
export type SignIn = { tool: ToolRow; mine: null; asks?: undefined } | { tool: ToolRow; mine: typeof toolSignIns.$inferSelect; agentId: string; asks: boolean };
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
  // A Tool step works for its workflow, no one's own.
  const run = "runId" in work ? work : null;
  if (run?.agentId === null) return none("refused", "tools.fail.ownNobody");
  // A poll reads for its trigger: its owner's, while its private use holds.
  const trigger = "triggerId" in work ? await ownTrigger(db, work.triggerId) : null;
  const own = run ? await ownWork(db, run.runId) : { person: trigger?.person ?? null, shared: false };
  const agentId = run?.agentId ?? trigger?.agentId;
  // Everyone in the workspace reads what a shared conversation says, and what it consulted.
  if (own.shared) return none("refused", "tools.fail.ownShared");
  if (!own.person || !agentId) return none("refused", "tools.fail.ownNobody");
  const [found] = await db
    .select({
      name: user.name,
      mine: toolSignIns,
      allowed: toolSignInAgents.agentId,
      organizationId: workspaces.organizationId,
      conversationId: runs.conversationId,
    })
    .from(workspaces)
    .innerJoin(user, eq(user.id, own.person))
    .leftJoin(runs, eq(runs.id, run?.runId ?? ""))
    .leftJoin(toolSignIns, and(eq(toolSignIns.userId, user.id), eq(toolSignIns.toolId, tool.id)))
    .leftJoin(toolSignInAgents, and(eq(toolSignInAgents.signInId, toolSignIns.id), eq(toolSignInAgents.agentId, agentId)))
    .where(eq(workspaces.id, tool.workspaceId));
  const mine = found?.mine;
  // One who may no longer open the workspace has none there, whatever row is left.
  if (!mine || mine.oauthStatus === "authorize" || !(await authorize(db, own.person, found.organizationId, tool.workspaceId)))
    // Said to its person in their conversation; by a consulted agent, to the one that asked it.
    return !run || found?.conversationId === run.runId
      ? none("missing", "tools.fail.ownMissing")
      : none("missing", "tools.fail.ownMissingOf", { person: found?.name ?? "" });
  if (mine.oauthStatus === "reauthorize") return none("missing", "tools.fail.reauthorize");
  // The agent makes no call of a poll's: its owner chose what it reads, and is asked as the agent first calls the tool itself.
  return { tool, mine, agentId, asks: !!run && found.allowed === null };
}

/**
 * The person answered a first-use question of theirs (`takeApproval`, `approvedBy`): they allow its agent to use their sign-in, until
 * they remove it or the sign-in ends. Nothing for one that ended meanwhile.
 */
export async function keepApproved(tx: Tx, chosen: SignIn): Promise<void> {
  if (!chosen.asks) return;
  const [held] = await tx.select({ id: toolSignIns.id }).from(toolSignIns).where(eq(toolSignIns.id, chosen.mine.id)).for("key share");
  if (held) await tx.insert(toolSignInAgents).values({ signInId: held.id, agentId: chosen.agentId }).onConflictDoNothing();
}

/** No conversation's `runs.share_version`: a session marked with it is behind, however the conversation is shared since. */
const BEHIND = -1;

/**
 * What a person allowed on the tool ended, for one agent or for all (another account, or none), for one person or for everyone: each live
 * CLI chat of theirs with it starts a new session at their next message, as one shared does (`Chats.chatInput`). The session under way got the
 * actions that run without asking as it started, so it would never ask, and its calls are refused. A cloud session lists them anew by itself, and
 * a shared conversation uses no private account. Called once the change committed, holding no lock: chats lock theirs in another order.
 */
export async function renewChats(db: Db, of: { toolId: string; userId?: string; agentId?: string }): Promise<void> {
  const chats = db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.conversationId, runs.id),
        isNull(runs.sharedAt),
        of.userId === undefined ? undefined : eq(runs.ownerId, of.userId),
        of.agentId === undefined ? undefined : eq(runs.agentId, of.agentId),
        sql`${runs.snapshot} -> 'tools' @> ${JSON.stringify([{ toolId: of.toolId }])}::jsonb`,
      ),
    );
  await db
    .update(stepRuns)
    .set({ shareVersion: BEHIND })
    .where(and(inArray(stepRuns.runId, chats), inArray(stepRuns.status, ACTIVE_STEP), isNotNull(stepRuns.sessionId), ne(stepRuns.runnerId, CLOUD_SOURCE)));
}
