import { accessible } from "../access/check.ts";
import { holds } from "../rpc/context.ts";

/** The runners the caller sees, a condition on the runners table: those they may use, every one for who oversees the workspace. */
export async function runnersSeen(
  context: Parameters<typeof holds>[0] & { actorId: string; job?: { runId: string } | undefined; approvedBy?: string | undefined },
) {
  if (!context.job && (await holds(context, "oversee"))) return undefined;
  return accessible("runner", { db: context.db, ownerId: context.actorId, job: context.job, approvedBy: context.approvedBy }, "view");
}
