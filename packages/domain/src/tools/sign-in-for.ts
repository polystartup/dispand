import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, stepRuns, tools, toolSignInAgents, toolSignIns, user, workspaces } from "../db/schema.ts";
import { CLOUD_SOURCE } from "../engine/harness.ts";
import { ACTIVE_STEP } from "../engine/step-status.ts";
import { type MessageKey, type MessageValues, stored } from "../messages/index.ts";
import { covers, ownedTrigger, ownWork } from "../runners/grants.ts";
import { authorize } from "../workspace/authorize.ts";

// Which credential a call of a tool uses: the one choice every call goes through. A shared account is its tool's own. On the tool
// of private accounts, it is the sign-in of the person whose own, private work the call is (`ownWork`), read at each call, or
// none: never another person's, nor a shared one.

type ToolRow = typeof tools.$inferSelect;

/**
 * Whose work a call is: a run's, made by its agent `agentId` (null for a workflow's Tool step, which no agent makes), or a
 * poll's own call for its trigger, before any Job, which its owner set and no agent makes.
 */
/** `previewer`: who reads an unsaved poll (or another's) before it is saved: its account is checked for them (`usableFor`). */
export type Work = { runId: string; agentId: string | null } | { triggerId: string; previewer?: string };

/**
 * The credential chosen: the tool's own, or `mine`, a person's sign-in, for a call of the agent `agentId`: `asks` while that
 * person hasn't allowed the agent to use it, so the call asks them first (`keepApproved`). `later`: it is a trigger's Job's, which
 * doesn't wait for their answer (`tools/ask-later.ts`).
 */
export type SignIn =
  | { tool: ToolRow; mine: null; asks?: undefined; later?: undefined }
  | { tool: ToolRow; mine: typeof toolSignIns.$inferSelect; agentId: string; asks: boolean; later?: true };
/** None: why, as a stored sentence. `missing`: its person has none that works; `refused`: no private account may serve this work, whether they have one or not. */
export type NoSignIn = { tool: ToolRow; refused: string; kind: "missing" | "refused"; later?: true };

/** Whether what a person answered about an agent lets it use their sign-in. */
const allows = (pair: { removed: boolean; declined: boolean }) => !pair.removed && !pair.declined;

/** The credential a call of `tool` for `work` uses now, or why it has none. */
export async function signInFor(db: Db | Tx, tool: ToolRow, work: Work): Promise<SignIn | NoSignIn> {
  if (tool.signInMode !== "private") return { tool, mine: null };
  let later: { later?: true } = {};
  const none = (kind: NoSignIn["kind"], key: MessageKey, values: MessageValues = {}): NoSignIn => ({
    tool,
    refused: stored(key, { name: tool.name, ...values }),
    kind,
    ...later,
  });
  // A Tool step works for its workflow, no one's own.
  const run = "runId" in work ? work : null;
  if (run?.agentId === null) return none("refused", "tools.fail.ownNobody");
  // A poll reads for its trigger: its owner's, while its private use holds.
  const trigger = "triggerId" in work ? await ownedTrigger(db, work.triggerId) : null;
  const own: Awaited<ReturnType<typeof ownWork>> = run
    ? await ownWork(db, run.runId)
    : trigger?.opened
      ? { person: trigger.person, openedFor: trigger.openedFor, shared: false }
      : { person: null, shared: false, unopened: trigger?.person };
  const agentId = run?.agentId ?? trigger?.agentId;
  if (own.fired) later = { later: true };
  // Everyone in the workspace reads what a shared conversation says, and what it consulted.
  if (own.shared) return none("refused", "tools.fail.ownShared");
  const person = own.person ?? own.unopened;
  if (!person || !agentId) return none("refused", "tools.fail.ownNobody");
  const [found] = await db
    .select({
      name: user.name,
      mine: toolSignIns,
      pair: toolSignInAgents,
      organizationId: workspaces.organizationId,
      conversationId: runs.conversationId,
    })
    .from(workspaces)
    .innerJoin(user, eq(user.id, person))
    .leftJoin(runs, eq(runs.id, run?.runId ?? ""))
    .leftJoin(toolSignIns, and(eq(toolSignIns.userId, user.id), eq(toolSignIns.toolId, tool.id)))
    .leftJoin(toolSignInAgents, and(eq(toolSignInAgents.signInId, toolSignIns.id), eq(toolSignInAgents.agentId, agentId)))
    .where(eq(workspaces.id, tool.workspaceId));
  const mine = found?.mine;
  // Their trigger wasn't opened, or was for other tools, or for another of theirs here, which ended: this one isn't its to use. Said only once they
  // have one that works: before, what is wanted of them is to connect it.
  const covered = !!own.person && (!own.openedFor || covers(own.openedFor, tool.id, mine));
  const lacking = covered ? "missing" : "refused";
  // One who may no longer open the workspace has none there, whatever row is left.
  if (!mine || mine.oauthStatus === "authorize" || !(await authorize(db, person, found.organizationId, tool.workspaceId)))
    // Said to its person in their conversation; by a consulted agent, to the one that asked it.
    return run && found?.conversationId === run.runId
      ? none(lacking, "tools.fail.ownMissing")
      : none(lacking, "tools.fail.ownMissingOf", { person: found?.name ?? "" });
  if (mine.oauthStatus === "reauthorize") return none(lacking, "tools.fail.reauthorize");
  if (!covered) return none("refused", "tools.fail.ownNobody");
  // The agent makes no call of a poll's: its owner chose what it reads, and is asked as the agent first calls the tool itself. But one they
  // removed from the account is told nothing more of it.
  if (!run && found.pair?.removed) return none("refused", "tools.fail.ownPollEnded");
  return { tool, mine, agentId, asks: !!run && !(found.pair && allows(found.pair)), ...later };
}

/**
 * The person answered a first-use question of theirs (`takeApproval`, `approvedBy`): they allow its agent to use their sign-in, until
 * they remove it or the sign-in ends. Nothing for one that ended meanwhile.
 */
export async function keepApproved(tx: Tx, chosen: SignIn): Promise<void> {
  if (!chosen.asks) return;
  await keepAnswer(tx, chosen.mine.id, chosen.agentId, true);
}

/** Keeps what a person answered about this agent using their sign-in, while both are there. */
export async function keepAnswer(tx: Tx, signInId: string, agentId: string, allowed: boolean): Promise<void> {
  const [agent] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("key share");
  const [held] = await tx.select({ id: toolSignIns.id }).from(toolSignIns).where(eq(toolSignIns.id, signInId)).for("key share");
  if (!held || !agent) return;
  // A no leaves a removal as it is.
  const answer = allowed ? { removed: false, declined: false } : { declined: true };
  await tx
    .insert(toolSignInAgents)
    .values({ signInId, agentId, ...answer })
    .onConflictDoUpdate({ target: [toolSignInAgents.signInId, toolSignInAgents.agentId], set: answer });
}

/** Whether the person removed the agent from this sign-in of theirs, and hasn't allowed it again. */
export async function removedFrom(db: Db | Tx, signInId: string, agentId: string): Promise<boolean> {
  const [pair] = await db
    .select({ removed: toolSignInAgents.removed })
    .from(toolSignInAgents)
    .where(and(eq(toolSignInAgents.signInId, signInId), eq(toolSignInAgents.agentId, agentId)));
  return !!pair?.removed;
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
