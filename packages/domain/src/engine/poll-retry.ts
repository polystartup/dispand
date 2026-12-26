import { notTrial } from "./kept-input.ts";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { messages, pollItems, questions, runs, triggers } from "../db/schema.ts";
import { stored, storedText } from "../messages/index.ts";
import { meter } from "../telemetry/index.ts";
import { recordedPrivate } from "../triggers/access.ts";

/** The Jobs one poll item may start: its first, and more after a transient failure (`retryPollItem`). */
export const POLL_ITEM_JOBS = 3;

const counts = meter("engine");

/**
 * Whether a Job's error is a model provider's that may pass: rate limited, or a 408, 409 or 5xx, as
 * the cloud runner words it (`providerError`). Only the cloud runner's errors are kept as message
 * keys: a runner's words are plain text (`plainText`), so none reads as one.
 */
export function transientFailure(error: string | null): boolean {
  if (!error) return false;
  const text = storedText(error);
  if (!("key" in text)) return false;
  if (text.key === "cloud.fail.rateLimited") return true;
  const status = (text.values as { status?: unknown } | undefined)?.status;
  return (
    (text.key === "cloud.fail.providerError" || text.key === "cloud.fail.providerErrorType") &&
    typeof status === "number" &&
    (status === 408 || status === 409 || status >= 500)
  );
}

/**
 * A poll's Job that failed transiently (`transientFailure`) hands its item back: `deferred` again,
 * so a tick starts another Job for it (`Scheduler.claimDeferredItems`), up to `POLL_ITEM_JOBS` Jobs
 * in all. Only when the Job called no tool and asked nothing: another Job would do or ask it
 * again. Only under the source that found it: the trigger on, and not edited since the Job began (a
 * change of source refuses the items waiting, `rebaselines`); the scheduler checks the tool and
 * action again before its next Job (`fireItems`). In the transaction that ends the Job
 * (`Engine.finishRun`), with its Audit row.
 */
export async function retryPollItem(tx: Tx, run: typeof runs.$inferSelect): Promise<void> {
  if (run.cause?.kind !== "poll" || !run.agentId || !transientFailure(run.error)) return;
  const { triggerId, itemId } = run.cause;
  // Its key share: an edit (`FOR UPDATE`) waits for this hand-back, then refuses the item if the
  // source changed. Skipped while held (an edit, a poll's claim, a delete of the agent, which locks
  // its triggers, then its runs, which this transaction holds): the item then stays `started`.
  const [trigger] = await tx
    .select({ enabled: triggers.enabled, updatedAt: triggers.updatedAt, access: triggers.access })
    .from(triggers)
    .where(eq(triggers.id, triggerId))
    .for("key share", { skipLocked: true });
  if (!trigger?.enabled) return;
  const [item] = await tx
    .select()
    .from(pollItems)
    // Not one whose content retention removed: another Job would be told nothing of it.
    .where(
      and(
        eq(pollItems.triggerId, triggerId),
        eq(pollItems.itemId, itemId),
        eq(pollItems.runId, run.id),
        eq(pollItems.status, "started"),
        isNull(pollItems.contentRemovedAt),
      ),
    )
    .for("update");
  // Edited since its Job began (the same clock stamps both): its source may have changed.
  if (!item?.startedAt || trigger.updatedAt >= item.startedAt) return;
  const [acted] = await tx
    .select({ n: count() })
    .from(messages)
    .where(and(eq(messages.runId, run.id), eq(messages.role, "tool")));
  const [asked] = await tx.select({ n: count() }).from(questions).where(eq(questions.runId, run.id));
  if (acted!.n > 0 || asked!.n > 0) return;
  // Its Jobs so far: its trigger's agent's with it as their cause (an item is seen once by its trigger); a person's run again isn't one of its tries.
  const [jobs] = await tx
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.agentId, run.agentId), eq(runs.triggerId, triggerId), sql`${runs.cause}->>'itemId' = ${itemId}`, notTrial, isNull(runs.rerunOf)));
  if (jobs!.n >= POLL_ITEM_JOBS) return;
  await tx
    .update(pollItems)
    .set({ status: "deferred", message: stored("engine.poll.retried") })
    .where(eq(pollItems.id, item.id));
  await recordAudit(tx, {
    workspaceId: run.workspaceId,
    ownerId: run.ownerId,
    actor: { type: "job", runId: run.id },
    jobId: run.id,
    action: "poll.itemRetried",
    resource: { type: "trigger", id: triggerId },
    details: { triggerId, ...recordedPrivate(trigger), jobs: jobs!.n },
  });
  counts.counter("dispand.poll.items_retried", { description: "Poll items handed back for another Job after a transient failure" }).add(1);
}
