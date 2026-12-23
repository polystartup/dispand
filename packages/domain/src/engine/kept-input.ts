import { sql } from "drizzle-orm";
import { type JobCause, type RunTrigger, runs, type triggers } from "../db/schema.ts";
import { pollOutputs } from "./job-def.ts";

// What a Job is started from when no firing makes it now: an input of its trigger that was kept, or a schedule's "now".
// Trying a trigger starts one from it; running a failed Job again can start one from the input that Job was given.

/** Runs that are no trial: a trial of a trigger counts for none of its own Jobs (one at a time, a poll item's retries). */
export const notTrial = sql`(${runs.trigger}->>'trial') is null`;

/** An input a trigger's Job can start from: a schedule's time, or one item a poll read (its id and its content as JSON). */
export type KeptInput = { kind: "schedule"; scheduledFor: string } | { kind: "poll"; itemId: string; content: string };

/**
 * The cause and firing of a Job of `trigger` started from `input`, as the scheduler's would be for it (`fireTrigger`,
 * `fireItem`); `trial` marks it a trial (`RunTrigger`). Null when the input isn't of the trigger's kind.
 */
export function startOf(
  trigger: Pick<typeof triggers.$inferSelect, "id" | "config">,
  input: KeptInput,
  trial: boolean,
): { cause: JobCause; firing: RunTrigger } | null {
  const mark = trial ? { trial: true as const } : {};
  if (input.kind === "schedule" && trigger.config.kind === "schedule")
    return { cause: { kind: "schedule", scheduledFor: input.scheduledFor, depth: 0 }, firing: { type: "schedule", scheduledFor: input.scheduledFor, ...mark } };
  if (input.kind === "poll" && trigger.config.kind === "poll") {
    const { itemId } = input;
    const { toolId, action } = trigger.config;
    return {
      cause: { kind: "poll", triggerId: trigger.id, itemId, depth: 0 },
      firing: { type: "poll", triggerId: trigger.id, itemId, toolId, action, outputs: pollOutputs({ itemId, content: input.content }), ...mark },
    };
  }
  return null;
}
