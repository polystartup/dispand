import { inheritLimits } from "../access/limit-writes.ts";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, pollItems, roots, runs, takeRows, triggers } from "../db/schema.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblemText } from "../tools/pollable.ts";
import { openTrigger } from "../triggers/access.ts";
import { JOB } from "../triggers/model.ts";
import { uniqueConstraint } from "../db/unique.ts";
import type { Engine } from "../engine/engine.ts";
import { hourRoom, keptOf, pollSource, startOf } from "../engine/kept-input.ts";
import { markManagersOnly } from "../engine/managers-mark.ts";
import { lockAgents, lockRuns } from "../engine/step-rows.ts";
import { recordAudit } from "../audit/record.ts";
import type { MessageKey } from "../messages/index.ts";
import { triggerHold } from "../spending/trigger-hold.ts";
import { readableIds, type RunReader } from "../workspace/access.ts";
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

/**
 * A Job's links to its run again, for its page: the failed Job it runs again (`of`), the Job that ran it again (`by`),
 * each only when the reader may open it (`readableIds`); and whether the reader may run it again now (`can`, given that
 * they may see to its failure, `may`): a Job whose kind has an input to start from, not run again yet. What else refuses
 * it (its trigger off or changed, no room now) is said when they press.
 */
export async function rerunLinks(reader: RunReader, run: Run, may: boolean) {
  const [by] = await reader.db.select({ id: runs.id }).from(runs).where(eq(runs.rerunOf, run.id));
  const readable = await readableIds(reader, [run.rerunOf, by?.id]);
  const shown = (id: string | null | undefined) => (id && readable.has(id) ? id : null);
  return { of: shown(run.rerunOf), by: shown(by?.id), can: may && run.source === "agent" && !by && keptOf(run) !== null };
}

/**
 * Why `trigger`, one of `agentId`'s, can't take the input a Job of it was given (`firing`) any more, or null: a poll's item
 * is read by its tool's call and a change by the trigger's table, so once either changed the input isn't what the trigger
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
      ? config.kind === "poll" &&
        config.toolId === firing.toolId &&
        config.action === firing.action &&
        (firing.source === undefined || firing.source === pollSource(config))
      : firing.type !== "event" || (config.kind === "primitive" && config.tableId === firing.outputs.table_id);
  if (!same) return "jobs.rerunChanged";
  if (firing.type === "poll" && (await pollProblemText(tx, agentId, firing.toolId, firing.action, trigger.id))) return "jobs.rerunAccess";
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
 * when they pressed (`byOther`, `ownActor`). Refused (`RerunRefused`) when its trigger, agent or person is gone, the trigger is someone else's private one,
 * is off or now takes another input, its agent may no longer read that input, retention removed it, it was run again already, its chain waits at a
 * checkpoint or was declined there, or the trigger can't start a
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
  if (!(await mayAcknowledge(db, run.workspaceId, run, actorId, role))) return null;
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
      .where(and(eq(triggers.id, triggerId), eq(triggers.agentId, agentId), openTrigger({ db: tx, ownerId: actorId })))
      .for("no key update");
    if (!trigger) throw new RerunRefused("jobs.rerunGone");
    if (!trigger.enabled) throw new RerunRefused("jobs.rerunOff");
    const { config } = trigger;
    if (!startOf(trigger, kept, false)) throw new RerunRefused("jobs.rerunChanged");
    const refused = await inputRefused(tx, trigger, agentId, run.trigger);
    if (refused) throw new RerunRefused(refused);
    const [done] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.rerunOf, run.id));
    if (done) throw new RerunRefused("jobs.rerunDone");
    // A Take next row is retried once: run again only while its entry still names this ended Job (closed or not yet), not put back since (`triggers.takeAgain`).
    if (config.kind === "primitive" && config.take) {
      const [entry] = await tx
        .select({ rowId: takeRows.rowId })
        .from(takeRows)
        .where(and(eq(takeRows.triggerId, triggerId), eq(takeRows.runId, run.id), inArray(takeRows.state, ["taken", "failed", "stopped"])));
      if (!entry) throw new RerunRefused("jobs.rerunTaken");
    }
    // A poll's item handed back for another try (`retryPollItem`), under this lock too: never handled twice.
    if (run.cause?.kind === "poll") {
      const [item] = await tx
        .select({ status: pollItems.status, runId: pollItems.runId })
        .from(pollItems)
        .where(and(eq(pollItems.triggerId, triggerId), eq(pollItems.itemId, run.cause.itemId)));
      if (item?.status === "deferred") throw new RerunRefused("jobs.rerunRetrying");
      if (item && item.runId !== run.id) throw new RerunRefused("jobs.rerunTaken");
    }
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
      // Marked as it is made, before anything of it is asked: a managers' record stays one (what marked it, a managers-only Job's
      // value in the row a list took, isn't all read again from its change), and it keeps what the failed Job used.
      carry: async (tx, id) => {
        // Locked after the new Job's root, as runs come after roots (`lockRuns`): a retention sweep of its input is seen here, never after.
        await lockRuns(tx, [run.id]);
        const [failed] = await tx.select({ managersOnly: runs.managersOnly }).from(runs).where(eq(runs.id, run.id));
        if (failed?.managersOnly && kept.kind === "event") await markManagersOnly(tx, id, { eventId: kept.eventId });
        await inheritLimits(tx, id, run.id);
      },
      inTx: async (tx, id) => {
        // The failed Job's row is held since `carry`.
        const [failed] = await tx.select({ removedAt: runs.contentRemovedAt }).from(runs).where(eq(runs.id, run.id));
        if (!failed || failed.removedAt) throw new RerunRefused("jobs.rerunRemoved");
        // Its chain held at a checkpoint, or declined there: a new root of its own would go on without that Approval.
        const [root] = await tx.select({ state: roots.state }).from(runs).innerJoin(roots, eq(roots.id, runs.rootId)).where(eq(runs.id, run.id));
        if (root && root.state !== "going") throw new RerunRefused("jobs.rerunCheckpoint");
        await tx.update(runs).set({ rerunOf: run.id }).where(eq(runs.id, id));
        // A Take next row's entry follows it: taken by the new Job until it ends (`closeEnded`), so no pick takes the row meanwhile, and it shows.
        await tx
          .update(takeRows)
          .set({ runId: id, state: "taken", takenAt: now })
          .where(and(eq(takeRows.triggerId, triggerId), eq(takeRows.runId, run.id)));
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
