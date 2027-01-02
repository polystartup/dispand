import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.ts";
import { agents, organizationMembers, runs, workspaces } from "../db/schema.ts";
import { mayOpenLimits } from "../access/limits.ts";
import { authorize, manages } from "../workspace/authorize.ts";

/**
 * Who a run's question goes to: the run's person; for a run with none (an agent's unattended
 * Job), the agent's creator while they may still open the run's workspace, else the
 * organization's owner. Read when the question is made. A run in a conversation asks its
 * conversation's person alone, but for a checkpoint's Approval (`checkpoint`), which moves on while that person is still in the workspace (`leftRoot`). A managers' record outside a
 * conversation (`runs.managers_only`) asks only who manages the workspace; not so a `consult`, whose Job works for this person.
 * A Question only its person or a manager may decide (`decides`: a check's end of tries) goes past its person to its agent's creator
 * only while they manage the workspace. Nobody is asked who can't open every restricted item the run used (`run_limits`), but a conversation's person on its own questions.
 */
export async function addresseeOf(db: Db | Tx, runId: string, { checkpoint = false, consult = false, decides = false } = {}): Promise<string> {
  const conversation = alias(runs, "conversation");
  const [run] = await db
    .select({
      person: conversation.ownerId,
      ownerId: runs.ownerId,
      creator: agents.ownerId,
      workspaceId: runs.workspaceId,
      organizationId: workspaces.organizationId,
      managersOnly: runs.managersOnly,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(eq(runs.id, runId));
  if (!run) throw new Error("no such run");
  // A conversation is its person's alone: its questions never go to anyone else. Its person deleted, it goes with them
  // (`dispand_person_deleted()`), unless it was shared.
  if (run.person && !checkpoint) return run.person;
  // The run's person while they may still open its workspace (an archived or removed one counts as gone).
  // And who may open every restricted item the run used.
  const managersOnly = run.managersOnly && !consult;
  const admits = async (userId: string, managing = managersOnly) =>
    Boolean(await (managing ? manages(db, run.workspaceId, userId) : authorize(db, userId, run.organizationId, run.workspaceId))) &&
    (await mayOpenLimits(db, userId, runId));
  if (run.ownerId && (await admits(run.ownerId))) return run.ownerId;
  if (run.creator && (await admits(run.creator, decides || managersOnly))) return run.creator;
  const [owner] = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, run.organizationId), eq(organizationMembers.role, "owner")));
  if (!owner) throw new Error("an organization has an owner");
  return owner.userId;
}
