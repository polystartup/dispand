import { createHash } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { eventFires, type JobCause, pollItems, type RunTrigger, runs, type triggers } from "../db/schema.ts";
import { canonicalJson, type TriggerConfig, takesItems } from "../triggers/model.ts";
import { pollOutputs } from "./job-def.ts";

// What a Job is started from when no firing makes it now: an input of its trigger that was kept, or a schedule's "now".
// Trying a trigger starts one from it; running a failed Job again can start one from the input that Job was given.

/** Runs that are no trial: a trial of a trigger counts for none of its own Jobs (one at a time, a poll item's retries). */
export const notTrial = sql`(${runs.trigger}->>'trial') is null`;

/** Runs that run a saved case (`jobs/case-runs.ts`); as a condition, and read on one run's firing. */
export const isCaseRun = sql`(${runs.trigger}->>'case') is not null`;
export const caseOf = (firing: RunTrigger): string | undefined => ("case" in firing ? firing.case : undefined);

/** The case run of `agentId` whose turn it is: the first not over, as they were made. They run one at a time (`Engine.advance`). */
export async function currentCaseRun(db: Db | Tx, agentId: string): Promise<string | undefined> {
  const [run] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), inArray(runs.status, ["running", "waiting"]), isCaseRun))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(1);
  return run?.id;
}

const HOUR_MS = 3_600_000;

/**
 * How many more Jobs the trigger may start now by its Jobs per hour (its polls' and webhooks' items, or its events'
 * fires, and its failed Jobs run again, in the last hour) and, when it runs one at a time, its Job still under way.
 * A budget's hold is its caller's (`Scheduler.room`, `jobs.rerun`).
 */
export async function hourRoom(
  tx: Db | Tx,
  trigger: Pick<typeof triggers.$inferSelect, "id" | "agentId" | "kind" | "rateCap" | "concurrency">,
  now: Date,
): Promise<number> {
  const hourAgo = new Date(now.getTime() - HOUR_MS);
  const [recent] = takesItems(trigger.kind)
    ? await tx
        .select({ jobs: count() })
        .from(pollItems)
        .where(and(eq(pollItems.triggerId, trigger.id), gt(pollItems.startedAt, hourAgo)))
    : await tx
        .select({ jobs: count() })
        .from(eventFires)
        .where(and(eq(eventFires.triggerId, trigger.id), gt(eventFires.startedAt, hourAgo)));
  const [reruns] = await tx
    .select({ jobs: count() })
    .from(runs)
    .where(and(eq(runs.triggerId, trigger.id), isNotNull(runs.rerunOf), gt(runs.createdAt, hourAgo)));
  // A Take next row taken again for one change replaces that change's fire: its earlier Job, no fire of its own now, still counts.
  const [refired] =
    trigger.kind === "primitive"
      ? await tx
          .select({ jobs: count() })
          .from(runs)
          .where(
            and(
              // Read by its agent's recent Jobs (`runs_agent_idx`): a trigger's Jobs are its agent's, which it never changes.
              eq(runs.agentId, trigger.agentId),
              eq(runs.triggerId, trigger.id),
              isNull(runs.rerunOf),
              gt(runs.createdAt, hourAgo),
              notTrial,
              sql`not exists (select 1 from ${eventFires} f where f.run_id = ${runs.id})`,
            ),
          )
      : [{ jobs: 0 }];
  const left = Math.max(0, trigger.rateCap - recent!.jobs - reruns!.jobs - refired!.jobs);
  if (left === 0 || trigger.concurrency !== "one-at-a-time") return left;
  const [active] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.triggerId, trigger.id), inArray(runs.status, ["running", "waiting"]), notTrial))
    .limit(1);
  return active ? 0 : 1;
}

/**
 * An input a trigger's Job can start from: a schedule's time, one item a poll read (its id and its content as JSON), a
 * button's press (in its person's time zone), or what a table change or a webhook delivery gave a Job's trigger node.
 */
export type KeptInput =
  | { kind: "schedule"; scheduledFor: string }
  | { kind: "poll"; itemId: string; content: string }
  | { kind: "button"; timezone?: string }
  | { kind: "event"; eventId: string; outputs: Record<string, string> }
  | { kind: "webhook"; itemId: string; outputs: Record<string, string> };

/** The call a poll trigger reads its items with (tool, action, arguments, paths), as one hash: what a Job's item came from. */
export const pollSource = (c: Extract<TriggerConfig, { kind: "poll" }>) =>
  createHash("sha256")
    .update(canonicalJson([c.toolId, c.action, c.arguments, c.itemsPath, c.idPath]))
    .digest("hex");

/**
 * The cause and firing of a Job of `trigger` started from `input`, as the scheduler's would be for it (`fireTrigger`,
 * `fireItem`, `fireEvent`), or `jobs.start`'s for a button, always the root of its chain; `trial` marks it a trial and
 * `byOther` a failed Job run again by someone other than its person (`RunTrigger`), `caseId` a trial of a saved case.
 * Null when the input isn't of the trigger's kind.
 */
export function startOf(
  trigger: Pick<typeof triggers.$inferSelect, "id" | "config">,
  input: KeptInput,
  trial: boolean,
  byOther = false,
  caseId?: string,
): { cause: JobCause; firing: RunTrigger } | null {
  const mark = { ...(trial ? { trial: true as const } : {}), ...(byOther ? { byOther: true as const } : {}), ...(caseId ? { case: caseId } : {}) };
  const { config } = trigger;
  if (input.kind === "schedule" && config.kind === "schedule")
    return { cause: { kind: "schedule", scheduledFor: input.scheduledFor, depth: 0 }, firing: { type: "schedule", scheduledFor: input.scheduledFor, ...mark } };
  if (input.kind === "poll" && config.kind === "poll") {
    const { itemId } = input;
    const { toolId, action } = config;
    return {
      cause: { kind: "poll", triggerId: trigger.id, itemId, depth: 0 },
      firing: {
        type: "poll",
        triggerId: trigger.id,
        itemId,
        toolId,
        action,
        source: pollSource(config),
        outputs: pollOutputs({ itemId, content: input.content }),
        ...mark,
      },
    };
  }
  if (input.kind === "event" && config.kind === "primitive")
    return { cause: { kind: "event", eventId: input.eventId, depth: 0 }, firing: { type: "event", eventId: input.eventId, outputs: input.outputs, ...mark } };
  // A trial is of a schedule, a poll or a table change only (`jobs.try`); a case may hold a webhook's delivery too.
  if (trial && !caseId) return null;
  if (input.kind === "button" && config.kind === "manual" && config.placement === "button")
    return { cause: { kind: "user", depth: 0 }, firing: { type: "manual", ...(input.timezone ? { timezone: input.timezone } : {}), ...mark } };
  if (input.kind === "webhook" && config.kind === "webhook") {
    const { itemId, outputs } = input;
    return {
      cause: { kind: "webhook", triggerId: trigger.id, itemId, depth: 0 },
      firing: { type: "webhook", triggerId: trigger.id, itemId, outputs, ...mark },
    };
  }
  return null;
}

/** The input the Job was started from, kept on it (`RunTrigger`); null for a Job no trigger's firing gave one (a chat, a consult, a trial). */
export function keptOf(run: Pick<typeof runs.$inferSelect, "trigger" | "cause" | "def">): KeptInput | null {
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
