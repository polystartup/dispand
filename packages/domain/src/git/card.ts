import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { stagedPushes, tools } from "../db/schema.ts";
import { isServed, PUBLISH_BRANCH } from "./actions.ts";
import { repositoryKey } from "./open.ts";
import { publishLayers } from "./publish.ts";
import type { PushSummary } from "./stage.ts";

/** One branch of a `publish_branch` Approval's card: the push it names, as the server staged it. */
export type PublishLayerCard = {
  repository: string;
  branch: string;
  /** The branch's tip it lands on; null for a new branch. */
  oldSha: string | null;
  newSha: string;
  summary: PushSummary;
  pullRequest: { base: string; title: string; body: string; draft: boolean } | null;
};

/** What a `publish_branch` Approval's card shows: its push, a stack's, bottom first, or `gone` once one isn't staged any more. */
export type PublishCard = PublishLayerCard | { stack: PublishLayerCard[] } | { gone: true };

/**
 * The card of an Approval for `publish_branch`, read from the staged row its call names (never the agent's words): the
 * arguments approved are compared whole with the call's (`takeApproval`, the cloud's `approvedKey`), and a row never
 * changes, so what this shows is what lands. Null for any other question.
 */
export async function publishCard(
  db: Db,
  q: { runId: string; payload: { kind: string; input?: unknown }; about?: { action: string; toolId?: string } | null },
): Promise<PublishCard | null> {
  if (q.payload.kind !== "permission" || q.about?.action !== PUBLISH_BRANCH || !q.about.toolId) return null;
  // Dispand's own action only: another tool's server may list one of the same name, whose card is its own.
  const [tool] = await db.select({ catalogId: tools.catalogId }).from(tools).where(eq(tools.id, q.about.toolId));
  if (!tool || !isServed(tool.catalogId, PUBLISH_BRANCH)) return null;
  // As `publishBranch` reads them: what it would refuse has nothing to show.
  const call = publishLayers(q.payload.input);
  const repo = typeof call !== "string" && !call.repository.endsWith(".git") ? repositoryKey(call.repository) : null;
  if (typeof call === "string" || !repo) return { gone: true };
  const layers: PublishLayerCard[] = [];
  for (const { branch, staged, pull_request: pr } of call.layers) {
    const [row] = await db
      .select()
      .from(stagedPushes)
      .where(
        and(
          eq(stagedPushes.id, staged),
          eq(stagedPushes.runId, q.runId),
          eq(stagedPushes.repository, repo.key),
          eq(stagedPushes.branch, branch),
          eq(stagedPushes.toolId, q.about.toolId),
        ),
      );
    // One branch gone: the whole call is refused, so nothing of it lands.
    if (!row) return { gone: true };
    layers.push({
      repository: row.repository,
      branch: row.branch,
      oldSha: row.oldSha,
      newSha: row.newSha,
      summary: row.summary,
      pullRequest: pr ? { base: pr.base, title: pr.title, body: pr.body ?? "", draft: pr.draft === true } : null,
    });
  }
  return call.stack ? { stack: layers } : layers[0]!;
}
