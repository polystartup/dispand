import { and, eq, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, triggers } from "../db/schema.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblemText } from "../tools/pollable.ts";
import { JOB } from "../triggers/model.ts";
import { uniqueConstraint } from "../db/unique.ts";
import type { Engine } from "../engine/engine.ts";
import { hourRoom, type KeptInput, startOf } from "../engine/kept-input.ts";
import { lockAgents, lockRuns } from "../engine/step-rows.ts";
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
export function keptOf(run: Run): KeptInput | null {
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
 * Why `trigger`, one of `agentId`'s, can't take the input a Job of it was given (`firing`) any more, or null: a poll's item
 * is read by its tool's action and a change by the trigger's table, so once either changed the input isn't what the trigger
 * would take; and the agent must still be able to read it, as the scheduler asks before it hands an item or a change on
 * (`Scheduler.fireEvent`).
 */
export async function inputRefused(
  tx: Tx,
  trigger: typeof triggers.$inferSelect,
  agentId: string,
  firing: Run["trigger"],
): Promise<"jobs.rerunChanged" | "jobs.rerunAccess" | null> {
  const { config } = trigger;
  const same =
    firing.type === "poll"
      ? config.kind === "poll" && config.toolId === firing.toolId && config.action === firing.action
      : firing.type !== "event" || (config.kind === "primitive" && config.tableId === firing.outputs.table_id);
  if (!same) return "jobs.rerunChanged";
  if (firing.type === "poll" && (await pollProblemText(tx, agentId, firing.toolId, firing.action))) return "jobs.rerunAccess";
  if (firing.type === "event" && config.kind === "primitive" && config.tableId !== JOB) {
    const [agent] = await tx.select({ bundles: agents.bundles, dataTables: tableScope }).from(agents).where(eq(agents.id, agentId));
    if (!agent?.bundles.includes("data") || (agent.dataTables !== "all" && !agent.dataTables.includes(config.tableId))) return "jobs.rerunAccess";
  }
  return null;
}

/**
 * Runs `run`, a Job that failed by itself (`failureOf`), again for `actorId`: its person, or a person who manages its
 * workspace (`mayAcknowledge`; anyone else gets null, as for a Job not there). The new Job is the failed one's person's,
 * a new root of its own, started from the input the failed one was given (`startOf`), and runs on their subscription only
 * when they pressed (`byOther`, `ownActor`). Refused (`RerunRefused`) when its trigger, agent or person is gone, the trigger
 * is off or now takes another input, its agent may no longer read that input, retention removed it, it was run again already, or the trigger can't start a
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
  // Said first: retention emptied the input, so nothing about it can be compared (checked again under its lock, below).
  if (run.contentRemovedAt) throw new RerunRefused("jobs.rerunRemoved");
  const ownerId = run.ownerId;
  if (!run.triggerId || !run.agentId || !ownerId) throw new RerunRefused("jobs.rerunGone");
  const triggerId = run.triggerId;
  const agentId = run.agentId;
  // Checked under the trigger's lock, as the scheduler takes it before it counts and starts (`Scheduler.room`), in the
  // transaction that makes the Job: no other start of the trigger slips between.
  // In the one order (`lockAgents`): the agent, shared as a claim shares it, then the trigger; the new Job's root next (`createJob`).
  const admit = async (tx: Tx) => {
    await lockAgents(tx, eq(agents.id, agentId), "share");
    const [trigger] = await tx
      .select()
      .from(triggers)
      .where(and(eq(triggers.id, triggerId), eq(triggers.agentId, agentId)))
      .for("no key update");
    if (!trigger) throw new RerunRefused("jobs.rerunGone");
    if (!trigger.enabled) throw new RerunRefused("jobs.rerunOff");
    const { config } = trigger;
    if (!startOf(trigger, kept, false)) throw new RerunRefused("jobs.rerunChanged");
    const refused = await inputRefused(tx, trigger, agentId, run.trigger);
    if (refused) throw new RerunRefused(refused);
    const [done] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.rerunOf, run.id));
    if (done) throw new RerunRefused("jobs.rerunDone");
    if (await triggerHold(tx, trigger, now)) throw new RerunRefused("jobs.rerunHeld");
    // The kinds with Jobs per hour and one at a time (`Scheduler.room`).
    if (["poll", "webhook", "primitive"].includes(config.kind) && (await hourRoom(tx, trigger, now)) === 0) throw new RerunRefused("jobs.rerunNoRoom");
    // A schedule has no Jobs per hour, and runs one at a time when it says so (`Scheduler.fireTrigger`).
    if (config.kind === "schedule" && (await hourRoom(tx, { ...trigger, rateCap: Number.MAX_SAFE_INTEGER }, now)) === 0)
      throw new RerunRefused("jobs.rerunNoRoom");
  };
  let acknowledged = false;
  const runId = await engine
    .startFromInput(triggerId, ownerId, kept, {
      trial: false,
      before: admit,
      byOther: actorId !== ownerId,
      inTx: async (tx, id) => {
        // Locked after the new Job's root, as runs come after roots (`lockRuns`): a retention sweep of its input is seen here, never after.
        await lockRuns(tx, [run.id]);
        const [failed] = await tx.select({ removedAt: runs.contentRemovedAt }).from(runs).where(eq(runs.id, run.id));
        if (!failed || failed.removedAt) throw new RerunRefused("jobs.rerunRemoved");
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
          details: { triggerId, rerunOfJobId: run.id },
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
