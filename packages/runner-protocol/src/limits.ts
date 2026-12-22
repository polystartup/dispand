import { z } from "zod";
import { id, string } from "./bounds.ts";
import { SubscriptionHarness } from "./subscriptions.ts";

// A CLI's plan limits (protocol 51): how much of each rolling window of the subscription the machine's CLI is signed in
// with is used, as the CLI itself last said. Only this allowlist goes out: never an account id, a credential or a provider's
// other data. A personal subscription's limits go out on their own message, naming its enrollment (protocol 53), from what
// its sessions already learn (no request of their own), and only its subscriber reads them; never on the machine's.

/** The most windows one report holds (Claude: 5-hour, weekly and a few models' weekly ones). */
export const MAX_PLAN_WINDOWS = 10;

/** One rolling window: its length, how much of it is used and when it resets. */
export const PlanWindow = z.strictObject({
  /** Its length in minutes: 300 for 5 hours, 10080 for a week. */
  minutes: z
    .int()
    .min(1)
    .max(366 * 24 * 60),
  usedPercent: z.number().min(0).max(100),
  /** When it resets, in milliseconds since the epoch. */
  resetsAt: z.int().min(0).max(8.64e15).optional(),
  /** A window of one model's own: the name the provider shows for it. */
  model: string(100).min(1).optional(),
});
export type PlanWindow = z.infer<typeof PlanWindow>;

/** A plan's windows, and whether the CLI was refused for a limit at its last turn. */
export const PlanLimits = z.strictObject({
  windows: z.array(PlanWindow).max(MAX_PLAN_WINDOWS),
  reached: z.boolean(),
});
export type PlanLimits = z.infer<typeof PlanLimits>;

/**
 * The runner's latest word on a CLI's plan limits: `limits` null when the CLI reaches its models with a key, not a plan.
 * With `enrollmentId`, a personal subscription's, learned by one of its sessions: Dispand keeps it only while that is
 * the enrollment of this runner's CLI.
 */
export const PlanLimitsMessage = z.object({
  type: z.literal("plan.limits"),
  harness: SubscriptionHarness,
  limits: PlanLimits.nullable(),
  enrollmentId: id().min(1).optional(),
});
