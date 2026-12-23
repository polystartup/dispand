import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { runs, triggers } from "../db/schema.ts";
import { uniqueConstraint } from "../db/unique.ts";
import type { Engine } from "../engine/engine.ts";
import { hourRoom, type KeptInput, startOf } from "../engine/kept-input.ts";
import { recordAudit } from "../audit/record.ts";
import type { MessageKey } from "../messages/index.ts";
import { triggerHold } from "../spending/holds.ts";
import type { Access } from "../workspace/authorize.ts";
import { failureOf, mayAcknowledge } from "./failures.ts";

// Running a failed Job again: one new Job of its trigger, from the input it was given, as its trigger and agent are now.

type Run = typeof runs.$inferSelect;

/** Why a failed Job can't run again: the key of its message (`jobs.rerun*`), shown to whoever pressed. */
export class RerunRefused extends Error {
  constructor(readonly key: MessageKey) {
    super(key);
  }
}

/** The input the Job was started from, kept on it (`RunTrigger`); null for a Job no trigger's firing gave one (a chat, a consult, a trial). */
function keptOf(run: Run): KeptInput | null {
  const t = run.trigger;
  if (("trial" in t && t.trial) || run.def?.trigger.field.type === "chat") return null;
  switch (t.type) {
    case "schedule":
      return { kind: "schedule", scheduledFor: t.scheduledFor };
    case "manual":
      return run.cause?.kind === "user" ? { kind: "button", ...(t.timezone ? { timezone: t.timezone } : {}) } : null;
    case "poll":
      return { kind: "poll", itemId: t.itemId, content: t.outputs.item ?? "" };
    case "event":
      return { kind: "event", eventId: t.eventId, outputs: t.outputs };
    case "webhook":
      return { kind: "webhook", itemId: t.itemId, outputs: t.outputs };
    default:
      return null;
  }
}

/**
 * Runs `run`, a Job that failed by itself (`failureOf`), again for `actorId`: its person, or a person who manages its
 * workspace (`mayAcknowledge`; anyone else gets null, as for a Job not there). The new Job is the failed one's person's,
 * a new root of its own, started from the input the failed one was given (`startOf`), and runs on their subscription only
 * when they pressed (`byOther`, `ownActor`). Refused (`RerunRefused`) when its trigger, agent or person is gone, the trigger
 * is off or now takes another input, retention removed the input, it was run again already, or the trigger can't start a
 * Job now (a budget's hold, its Jobs per hour, one at a time). Its Jobs per hour count it; a poll item's tries don't. In
 * the new Job's transaction: the failure is acknowledged, and one Audit row names both Jobs.
 */
export async function rerunJob(
  { db, engine }: { db: Db; engine: Engine },
  run: Run,
  actorId: string,
  role: Access["role"] | null,
  now: Date,
): Promise<{ runId: string; acknowledged: boolean } | null> {
  if (!mayAcknowledge(run, actorId, role)) return null;
  if (run.source !== "agent" || !(await failureOf(db, run.id))) throw new RerunRefused("jobs.rerunNotFailed");
  const kept = keptOf(run);
  if (!kept) throw new RerunRefused("jobs.rerunKinds");
  if (run.contentRemovedAt) throw new RerunRefused("jobs.rerunRemoved");
  const [trigger] =
    run.triggerId && run.agentId
      ? await db
          .select()
          .from(triggers)
          .where(and(eq(triggers.id, run.triggerId), eq(triggers.agentId, run.agentId)))
      : [];
  const ownerId = run.ownerId;
  if (!trigger || !ownerId) throw new RerunRefused("jobs.rerunGone");
  if (!trigger.enabled) throw new RerunRefused("jobs.rerunOff");
  // A poll's item is read by its tool's action: once either changed, the item isn't what the trigger would find.
  const samePoll =
    run.trigger.type !== "poll" ||
    (trigger.config.kind === "poll" && trigger.config.toolId === run.trigger.toolId && trigger.config.action === run.trigger.action);
  if (!samePoll || !startOf(trigger, kept, false)) throw new RerunRefused("jobs.rerunChanged");
  const [done] = await db.select({ id: runs.id }).from(runs).where(eq(runs.rerunOf, run.id));
  if (done) throw new RerunRefused("jobs.rerunDone");
  if (await triggerHold(db, trigger, now)) throw new RerunRefused("jobs.rerunHeld");
  // The kinds with Jobs per hour and one at a time (`Scheduler.room`).
  if (["poll", "webhook", "primitive"].includes(trigger.config.kind) && (await hourRoom(db, trigger, now)) === 0) throw new RerunRefused("jobs.rerunNoRoom");
  let acknowledged = false;
  const runId = await engine
    .startFromInput(trigger.id, ownerId, kept, {
      trial: false,
      byOther: actorId !== ownerId,
      inTx: async (tx, id) => {
        await tx.update(runs).set({ rerunOf: run.id }).where(eq(runs.id, id));
        const seen = await tx
          .update(runs)
          .set({ failureAcknowledgedAt: now, failureAcknowledgedBy: actorId })
          .where(and(eq(runs.id, run.id), isNull(runs.failureAcknowledgedAt)))
          .returning({ id: runs.id });
        acknowledged = seen.length > 0;
        const entry = { workspaceId: run.workspaceId, ownerId, actor: { type: "user" as const, userId: actorId }, agentId: run.agentId };
        if (acknowledged) await recordAudit(tx, { ...entry, jobId: run.id, action: "job.failureAcknowledged", resource: { type: "job", id: run.id } });
        await recordAudit(tx, {
          ...entry,
          jobId: id,
          action: "job.rerun",
          resource: { type: "job", id },
          details: { triggerId: trigger.id, rerunOfJobId: run.id },
        });
      },
    })
    .catch((err: unknown) => {
      // Two presses at once: the second finds the first's Job.
      if (uniqueConstraint(err) === "runs_rerun_of_idx") throw new RerunRefused("jobs.rerunDone");
      throw err;
    });
  return { runId, acknowledged };
}
