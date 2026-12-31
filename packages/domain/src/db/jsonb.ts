import { z } from "zod";
import { EFFORTS } from "../harnesses/model.ts";
import { ModelRule } from "../models/match.ts";
import { MEMORY_TARGETS } from "../memory/model.ts";
import { BUNDLES, type TableScope } from "../platform/bundles.ts";

// JSONB columns the engine acts on: one schema each gives the column's type (`schema.ts`) and the
// check where the engine acts on a stored value, so a writer and a reader can't drift.

/**
 * Why an action can't spend its subscription now (`runners/grants.ts`), or a limit holds its model
 * calls (`spending/holds.ts`): `budget`, or `jobLimit`, its limit per Job; or a limit on the subscription it runs on,
 * its person's on their own or a manager's on the runner's login, holds its next turn: `planLimit` (`spending/plan-holds.ts`).
 */
export const Paused = z.enum(["off", "actor", "enrollment", "access", "ended", "approver", "worker", "grant", "budget", "jobLimit", "planLimit", "signin"]);
export type Paused = z.infer<typeof Paused>;

/**
 * What a step does once it holds a slot: its session's start, the answers and chat messages that
 * wait for it (`deliver`), or its lost session's resume, which carries those too. Held at a limit:
 * `need`, the worst case of the call it would make, in millionths of a dollar, as it was told; and
 * `call`, what that call sends (its estimated input, its output cap, its model), priced again at each
 * check, so it goes on once it fits at the price then in force (`spending/holds.ts`); `by`, whose
 * budget holds it. At a plan limit: `plan`.
 */
export const PendingAction = z.object({
  kind: z.enum(["start", "deliver", "resume"]),
  /**
   * The step's open wait, for the Job page's line only: how many linked Jobs it waits for, or that it waits for an event or a row
   * (neither: a time), and until when. The `waits` table, not this, holds the step and settles it (`engine/waits.ts`).
   */
  wait: z
    .strictObject({
      id: z.string().max(200),
      jobs: z.number().int().optional(),
      kind: z.enum(["event", "row", "pull_request"]).optional(),
      // A pull request wait's number, and what it waits for (`PULL_UNTIL`).
      pullRequest: z.number().int().optional(),
      on: z.enum(["checks", "review", "merged"]).optional(),
      until: z.iso.datetime({ offset: true }),
      // When it was made: a new deadline may be at most `MAX_WAIT_DAYS` after it.
      made: z.iso.datetime({ offset: true }).optional(),
    })
    .optional(),
  /** Its wait just settled: it queues for a place to go on (the Job page says so, and whether its deadline passed). */
  over: z.union([z.literal(true), z.literal("timedOut")]).optional(),
  paused: Paused.optional(),
  need: z.number().int().nonnegative().optional(),
  call: z
    .object({
      tokens: z.number().int().nonnegative(),
      cap: z.number().int().nonnegative(),
      model: z.string().max(256),
      // The key the call was made ready with (`keyTagOf`): admitted as its owner's Private model key only while it is still the harness's.
      keyTag: z.string().max(64).optional(),
    })
    .optional(),
  /**
   * Held at a budget: whose (the workspace's, an agent's, a trigger's: `id`), its
   * period and, for an agent's or a trigger's, its name then, for the words that tell it and the counts
   * of what it holds.
   */
  by: z
    .object({
      scope: z.enum(["workspace", "agent", "trigger"]),
      id: z.string().max(200).optional(),
      period: z.enum(["day", "month"]),
      name: z.string().max(200).optional(),
      // Its call needs more than the whole budget: no reset lets it go, only a raise.
      never: z.literal(true).optional(),
    })
    .optional(),
  /**
   * Held at a plan limit: the CLI, the window that holds longest (`windowKey`) and its reset. Whoever may
   * open the Job reads it, so never how much is used nor the share set. `runnerId`: the runner whose own login's limit it
   * is, a manager's; absent for a person's on their own subscription.
   */
  plan: z
    .object({
      harness: z.enum(["claude-code", "codex"]),
      window: z.string().max(200),
      until: z.iso.datetime(),
      runnerId: z.string().max(200).optional(),
    })
    .optional(),
});
export type PendingAction = z.infer<typeof PendingAction>;

/** The agent as it was when its Job was created: the Job's sessions read it, not the `agents` row. */
export const AgentSnapshot = z.object({
  /** Packages explicitly invoked by the person in this Assistant conversation. */
  invokedSkills: z.array(z.string()).optional(),
  id: z.string(),
  name: z.string(),
  harnessId: z.string(),
  systemPrompt: z.string(),
  model: z.string().optional(),
  effort: z.enum(EFFORTS).optional(),
  /** Its "Match tags" rule, and the catalog it was read with; absent: Fixed on `harnessId`, `model` and `effort`. */
  modelRule: ModelRule.optional(),
  catalog: z.string().optional(),
  skills: z.array(z.object({ packageId: z.string(), name: z.string() })),
  tools: z.array(z.object({ toolId: z.string(), name: z.string() })),
  /**
   * Absent in Jobs created before bundles existed: none, on all tables. Jobs created before
   * migration 0099 may still hold the `inbox` bundle it removed, which gives nothing.
   */
  bundles: z.preprocess((v) => (Array.isArray(v) ? v.filter((b) => b !== "inbox") : v), z.array(z.enum(BUNDLES))).optional(),
  tables: z.union([z.literal("all"), z.array(z.string())]).optional() satisfies z.ZodType<TableScope | undefined>,
  /** Where its Jobs may write memory; absent in Jobs created before self-learning existed: nowhere. */
  selfLearning: z.array(z.enum(MEMORY_TARGETS)).optional(),
  /** The agents it could consult at its start (`consultRights`); absent in Jobs created before consults existed: none. */
  consults: z.array(z.object({ agentId: z.string() })).optional(),
  /** The people it could ask at its start (`escalationRights`); absent in Jobs created before escalations existed: none. */
  escalations: z.array(z.object({ userId: z.string() })).optional(),
  /** The only tools of Dispand's the Job may call, whatever its bundles: a Stem Job's `plugin_decide`. */
  only: z.array(z.string()).optional(),
  /** The agent's `revision` it was made from: strict permissions hold only for it. Absent in Jobs made before: the agent's current one. */
  revision: z.number().int().optional(),
});
export type AgentSnapshot = z.infer<typeof AgentSnapshot>;
