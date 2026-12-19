import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { agents, attachments, harnesses, runners, runs, tools, workflows, workspaces } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import type { Engine } from "../engine/engine.ts";

/** What a deleted workspace leaves to do once its transaction commits. */
export type Deleted = {
  /** What stopping its Jobs set off (`Engine.settled`): their sessions told to end. */
  out: Parameters<Engine["settled"]>[0];
  /** Its attachments' files, removed from the file store (the attachment sweep removes any left: `data/files.ts`). */
  files: { ownerId: string; id: string }[];
  /** Its runners, disconnected from the hub: they are revoked with it. */
  runnerIds: string[];
  /** How many of each it held, for its Audit rows. */
  counts: { agents: number; runs: number };
};

/**
 * Deletes workspace `workspaceId` and everything in it, in `tx`, which holds the workspace's row locked: its Jobs
 * still going are stopped first, under their locks, as a person's stop does, then every row that names the workspace
 * goes. Four tables don't cascade from `workspaces` (`runs`, `workflows`, `agents`, `runners`), nor do `harnesses`
 * and `tools` from the runners they use (nor an agent's tools from them), so those go first, in that order; every other table goes with them or with
 * the workspace (`deletion.test.ts` checks each one that has a `workspace_id`). Attachments go explicitly before the
 * workspace's row, so the organization's files usage (`dispand_files_usage`, which reads that row) gives their bytes back.
 */
export async function deleteWorkspaceIn(tx: Tx, engine: Engine, workspaceId: string): Promise<Deleted> {
  const going = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, ACTIVE_RUN)));
  const { out } = await engine.stopRuns(
    tx,
    going.map((r) => r.id),
    async (locked) => locked,
  );
  const files = await tx.delete(attachments).where(eq(attachments.workspaceId, workspaceId)).returning({ ownerId: attachments.ownerId, id: attachments.id });
  const deletedRuns = await tx.delete(runs).where(eq(runs.workspaceId, workspaceId)).returning({ id: runs.id });
  await tx.delete(workflows).where(eq(workflows.workspaceId, workspaceId));
  const deletedAgents = await tx.delete(agents).where(eq(agents.workspaceId, workspaceId)).returning({ id: agents.id });
  await tx.delete(harnesses).where(eq(harnesses.workspaceId, workspaceId));
  await tx.delete(tools).where(eq(tools.workspaceId, workspaceId));
  const deletedRunners = await tx.delete(runners).where(eq(runners.workspaceId, workspaceId)).returning({ id: runners.id });
  await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
  return { out, files, runnerIds: deletedRunners.map((r) => r.id), counts: { agents: deletedAgents.length, runs: deletedRuns.length } };
}
