import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { publishedBranches, runs, stagedPushes } from "../db/schema.ts";
import { newId } from "../ids.ts";

// The branches Dispand published (`published_branches`): what it last pushed to each, and whose Job did. Written once a push
// lands, with its staging gone in the same transaction, so a branch Dispand published always has its record.

type Staged = Pick<typeof stagedPushes.$inferSelect, "id" | "runId" | "workspaceId" | "toolId" | "repository" | "branch" | "newSha">;

/** Records that the pushes `landed` landed together, and drops their stagings: each branch is now at its commit, published by its Job's agent. */
export async function recordPublished(db: Db, landed: Staged[]): Promise<void> {
  await db.transaction(async (tx) => {
    for (const staged of landed) {
      const [run] = await tx.select({ agentId: runs.agentId }).from(runs).where(eq(runs.id, staged.runId));
      const agentId = run?.agentId ?? null;
      await tx
        .insert(publishedBranches)
        .values({
          id: newId("pubbr"),
          workspaceId: staged.workspaceId,
          toolId: staged.toolId,
          repository: staged.repository,
          branch: staged.branch,
          agentId,
          runId: staged.runId,
          sha: staged.newSha,
        })
        .onConflictDoUpdate({
          target: [publishedBranches.toolId, publishedBranches.repository, publishedBranches.branch],
          // Published again: by this Job's agent now. A pull request opened before stays the branch's.
          set: { agentId, runId: staged.runId, sha: staged.newSha, updatedAt: sql`now()` },
        });
      await tx.delete(stagedPushes).where(eq(stagedPushes.id, staged.id));
    }
  });
}

/** Records the pull request Dispand opened from a branch it published. */
export async function recordPullRequest(db: Db, branch: { toolId: string; repository: string; branch: string }, number: number): Promise<void> {
  await db
    .update(publishedBranches)
    .set({ pullRequest: number, updatedAt: sql`now()` })
    .where(and(eq(publishedBranches.toolId, branch.toolId), eq(publishedBranches.repository, branch.repository), eq(publishedBranches.branch, branch.branch)));
}

/**
 * Whether the agent `agentId` may replace `branch` with a push that isn't a fast-forward: only a branch Dispand published with
 * this tool for that agent, while the host still has it at the commit Dispand pushed. Else why not, for the agent; null for a
 * branch Dispand never published with this tool, which is refused as any push that isn't a fast-forward.
 */
export async function mayReplace(
  db: Db,
  branch: { toolId: string; repository: string; branch: string },
  agentId: string,
  tip: string,
): Promise<{ pullRequest: number | null } | { refused: string } | null> {
  const [row] = await db
    .select({ agentId: publishedBranches.agentId, sha: publishedBranches.sha, pullRequest: publishedBranches.pullRequest })
    .from(publishedBranches)
    .where(and(eq(publishedBranches.toolId, branch.toolId), eq(publishedBranches.repository, branch.repository), eq(publishedBranches.branch, branch.branch)));
  if (!row) return null;
  if (row.agentId !== agentId)
    return { refused: "The push isn't a fast-forward of the branch, which another agent published: push your work to a new branch." };
  if (row.sha !== tip) return { refused: `Someone else pushed to ${branch.branch} since Dispand published it: fetch it, rebase onto it and push again.` };
  return { pullRequest: row.pullRequest };
}
