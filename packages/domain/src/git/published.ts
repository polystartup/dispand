import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, type JobPublishedProof, publishedBranches, runs, stagedPushes } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { addProof } from "../jobs/proof.ts";

// The branches Dispand published (`published_branches`): what it last pushed to each, and whose Job did. Written once a push
// lands, with its staging gone in the same transaction, so a branch Dispand published always has its record.

type Staged = Pick<typeof stagedPushes.$inferSelect, "id" | "runId" | "workspaceId" | "toolId" | "repository" | "branch" | "newSha">;

/**
 * Records that the pushes `landed` landed together, and drops their stagings: each branch is now at its commit, published by
 * its Job's agent. Its Job's proof gets each commit in the same transaction, unconfirmed until the host is read back
 * (`confirmPublished`): a push that landed always has its proof.
 */
export async function recordPublished(db: Db, landed: Staged[], at: string): Promise<void> {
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
    }
    // Then its runs, after the records that lock their agents (agents before runs, as an agent's deletion takes them), and
    // only then its stagings (runs before stagings, as a push staged again takes them, `push.ts`).
    for (const staged of landed)
      await addProof(tx, staged.runId, [{ kind: "published", repository: staged.repository, branch: staged.branch, sha: staged.newSha, confirmed: false, at }]);
    for (const staged of landed) await tx.delete(stagedPushes).where(eq(stagedPushes.id, staged.id));
  });
}

/**
 * Marks confirmed the proof entries `recordPublished` wrote at `at` for `confirmed`: each the repository, branch and commit
 * the host, read back, has. Matched on all of them, so a read-back confirms only the push it saw.
 */
export async function confirmPublished(
  db: Db,
  runId: string,
  at: string,
  confirmed: Pick<JobPublishedProof, "repository" | "branch" | "sha">[],
): Promise<void> {
  if (!confirmed.length) return;
  await db.transaction(async (tx) => {
    // Its row held while it is rewritten: a check recorded meanwhile isn't lost.
    const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId)).for("update");
    const proof = (run?.proof ?? []).map((p) =>
      p.kind === "published" && p.at === at && confirmed.some((c) => c.repository === p.repository && c.branch === p.branch && c.sha === p.sha)
        ? { ...p, confirmed: true }
        : p,
    );
    await tx.update(runs).set({ proof }).where(eq(runs.id, runId));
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

/** Whether a person let the agent push to a repository's default branch (`agents.setPushDefaultBranch`), read now: at each push and as its publication starts. */
export async function pushesToDefault(db: Db, agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  const [row] = await db.select({ on: agents.pushDefaultBranch }).from(agents).where(eq(agents.id, agentId));
  return !!row?.on;
}
