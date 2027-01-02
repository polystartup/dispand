import { findAssistant } from "../agents/builtin.ts";
import type { Db, Tx } from "../db/client.ts";

/** What a Job of any agent but Stem is told of an agent, page, workflow or skill it doesn't reach (`REACH`), as of one that isn't there. */
export const CANT_OPEN = "I can't open that from here. Ask Stem.";

/** What the Job is told of an agent, page, workflow or skill that isn't there for it: `otherwise` for Stem's, else where to turn (`CANT_OPEN`). */
export async function notThereFor(db: Db | Tx, job: { workspaceId: string; agentId: string }, otherwise: string): Promise<string> {
  return job.agentId === (await findAssistant(db, job.workspaceId))?.agentId ? otherwise : CANT_OPEN;
}
