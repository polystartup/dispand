import { and, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, questions, roots, runs } from "../db/schema.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { runBound } from "../engine/views.ts";
import { runReader } from "../triggers/access.ts";
import { readableRun } from "../workspace/access.ts";

/** The most items an agent's inbox gives, newest first. */
export const MAX_LISTED = 50;

/**
 * The pending items of the calling Job's agent's own inbox (or the one item `questionId`), newest
 * first; null once that Job is over. One predicate: addressed to the Job's agent, asked in the
 * Job's workspace, asked by a Job the calling one may read (`readableRun`: never from a conversation
 * with another agent) and, in no conversation, of the calling one's person: every Job reads the
 * workspace's runs, but answers only what its own person's ask; its root going (an item held at a checkpoint is invisible), the asking Job and
 * the calling one on the same side of `configure` by their snapshots, never by their agents' current
 * settings, not asked by a steered Job, no decision (`decides`), and not the Job started for it, whose end is its answer.
 */
export async function ownInbox(db: Db | Tx, runId: string, questionId?: string) {
  const [caller] = await db
    .select({ agentId: runs.agentId, ownerId: runs.ownerId, workspaceId: runs.workspaceId, snapshot: runs.snapshot, status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!caller?.agentId || !["running", "waiting"].includes(caller.status)) return null;
  // A Job whose person was deleted reads no run.
  const { agentId, workspaceId } = caller;
  const ownerId = caller.ownerId ?? "";
  const configure = caller.snapshot?.bundles?.includes("configure") ?? false;
  const items = await db
    .select({ q: questions, agentId: runs.agentId, agentName: jobAgentNameFor(runReader(db, { id: runId, ownerId })), conversationId: runs.conversationId })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .innerJoin(roots, eq(roots.id, runs.rootId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(
      and(
        eq(questions.addresseeAgentId, caller.agentId),
        eq(questions.status, "pending"),
        eq(runs.workspaceId, caller.workspaceId),
        readableRun({ db, ownerId, job: { runId, agentId, ownerId, workspaceId } }),
        or(isNotNull(runs.conversationId), eq(runs.ownerId, ownerId)),
        eq(roots.state, "going"),
        sql`coalesce(${runs.snapshot}->'bundles', '[]'::jsonb) @> '["configure"]'::jsonb = ${configure}`,
        or(isNull(questions.consultRunId), ne(questions.consultRunId, runId)),
        // A steered Job's question only the Job made for it answers: that one starts steered (`Consulting.openConsult`).
        isNull(runs.steeredAt),
        // A decision only the Job made for it decides, with `decide_check` (`engine/check-decider.ts`).
        isNull(questions.decides),
        questionId ? eq(questions.id, questionId) : undefined,
      ),
    )
    .orderBy(desc(questions.createdAt), desc(questions.id))
    .limit(MAX_LISTED);
  // Joined on its run: never an item with none.
  return items.map((item) => ({ ...item, q: runBound(item.q) }));
}
