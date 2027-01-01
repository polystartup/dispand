import { CHECK_MINUTES, CheckBranch, CheckCommand, CheckRepository } from "@dispand/runner-protocol";
import { z } from "zod";
import { Filter } from "../data/query.ts";
import type { MessageKey } from "../messages/index.ts";
import { StorableText } from "../text.ts";
import { widensWhenAbsent } from "../platform/strict-input.ts";

// Pure: what a trigger is, for the procedures, the engine and the web app.

/** The most conditions a Table change trigger holds. */
export const MAX_CONDITIONS = 5;

/** A poll's arguments as JSON, at most: well inside a runner message once `{{lastPoll}}` is filled. */
export const MAX_POLL_ARGUMENTS = 16 * 1024;

/** The built-in primitive of Questions and Approvals: an `events` row's table. No trigger watches it: an agent answers only its own inbox. */
export const INTERACTION = "interaction";
/** The built-in primitive of Jobs: created, finished (succeeded) and failed (failed or stopped). */
export const JOB = "job";
export const JOB_OPERATIONS = ["created", "finished", "failed"] as const;
export const ROW_OPERATIONS = ["created", "updated", "deleted"] as const;

/**
 * Whether a write checks a trigger's config: a schedule's or a manual one's always; a primitive one only when it is on once written, and a poll,
 * on or off, unless the write only turns it off (`turnsOff`), so either can be turned off even once what it watches changed under it.
 */
export function configChecked(config: { kind: string }, enabled: boolean, turnsOff = false): boolean {
  return enabled || config.kind === "schedule" || config.kind === "manual" || (config.kind === "poll" && !turnsOff);
}

/**
 * Why a primitive trigger can't watch its table, or null: only a primitive table's changes start Jobs, and Jobs (the built-in
 * `job`) are no table. `primitive` reads whether its table is: as it is, when the trigger is made or changed; as the items
 * before it leave it, when it is proposed.
 */
export async function needsPrimitive<Id>(
  config: { kind: string; tableId?: Id },
  primitive: (tableId: Id) => Promise<boolean>,
): Promise<"triggers.needsPrimitive" | null> {
  if (config.kind !== "primitive" || config.tableId === undefined || config.tableId === JOB) return null;
  return (await primitive(config.tableId)) ? null : "triggers.needsPrimitive";
}

/** The operations a primitive trigger on this table (or built-in kind) may name. */
export function operationsOf(tableId: string): readonly string[] {
  return tableId === JOB ? JOB_OPERATIONS : ROW_OPERATIONS;
}

/**
 * Where a poll's result names its next page, and the argument that takes it: the value at `path`
 * is the token itself, or with `query`, a link whose query parameter of that name is (Microsoft
 * Graph's `@odata.nextLink` and its `$skiptoken`).
 */
export const PollContinuation = z.object({
  path: z.string().trim().min(1).max(200),
  query: z.string().trim().min(1).max(100).optional(),
  argument: z.string().trim().min(1).max(200),
});
export type PollContinuation = z.infer<typeof PollContinuation>;

/** A field of a trigger's item that a Job's wait may filter on: a dot path into it, as `idPath` (a webhook's: into its body). */
export const FILTER_FIELD = /^[A-Za-z0-9_$@-]+(\.[A-Za-z0-9_$@-]+)*$/;
export const MAX_FILTER_FIELD = 100;
export const MAX_FILTER_FIELDS = 20;

/**
 * "Fields agents may filter on": the only fields of its items a Job's wait on the trigger may filter on (`jobs_wait`), none by
 * default. Listing one is the consent: an agent can learn its value by trying values.
 */
const FilterFields = z
  .array(z.string().max(MAX_FILTER_FIELD).regex(FILTER_FIELD))
  .overwrite((paths) => [...new Set(paths)])
  .max(MAX_FILTER_FIELDS)
  .optional()
  .describe(
    "The fields of its items (dot paths, as idPath; a webhook's into the delivery's JSON body) a Job's wait on it may filter on: an agent can learn a listed field's value by trying values. Left out, none",
  );

/** The fields of its items a wait on the trigger may filter on (`FilterFields`); none for a kind without items. */
export const filterFieldsOf = (config: { kind: string; filterFields?: string[] } | undefined): string[] =>
  config && (config.kind === "poll" || config.kind === "webhook") ? (config.filterFields ?? []) : [];

/**
 * Fired by a poll: every `interval` seconds the scheduler calls `action` of the tool with
 * `arguments` (where `{{lastPoll}}` stands for the time the newest recorded item was found, and
 * `{{lastPollEpoch}}` for that time in seconds since 1970, `{{lastPollDay}}` for the day before it),
 * takes the list at `itemsPath` of its result (dots between keys; empty: the result itself) and
 * starts a Job for each item whose `idPath` it hasn't seen. With a `continuation`, it walks
 * the result's pages; without one, each poll reads one call's result ("newer than" alone).
 */
export const PollConfig = z.object({
  kind: z.literal("poll"),
  toolId: z.string().max(100),
  action: z.string().min(1).max(200),
  arguments: widensWhenAbsent(
    z
      .record(z.string().max(200), z.unknown())
      .refine((a) => JSON.stringify(a).length <= MAX_POLL_ARGUMENTS, "triggers.invalid.argumentsTooLarge" satisfies MessageKey)
      .default({}),
  ),
  itemsPath: z.string().trim().max(200).default(""),
  idPath: z.string().trim().min(1).max(200),
  interval: z.number().int().min(60).max(86_400).default(300),
  continuation: PollContinuation.optional(),
  filterFields: FilterFields,
});
export type PollConfig = z.infer<typeof PollConfig>;

/** A webhook event's name, as its sender gives it (`eventName`): compared exactly. */
export const EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;
export const MAX_EVENT_NAME = 100;
/** A Standard Webhooks signing secret's key: base64 of 24 to 64 bytes, after `whsec_` or not; null for any other text. */
export function standardKey(secret: string): Uint8Array | null {
  try {
    const key = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
    return key.length >= 24 && key.length <= 64 ? key : null;
  } catch {
    return null;
  }
}

/** Events a webhook trigger's list holds, at most, and names its filtered counts keep. */
export const MAX_EVENTS = 50;

export const TriggerConfig = z.discriminatedUnion("kind", [
  /** Started by the owner: a conversation with the agent, or a button. */
  z.object({ kind: z.literal("manual"), placement: z.enum(["chat", "button"]) }),
  /** Fired by the scheduler, with the rules of workflow schedules. */
  z.object({ kind: z.literal("schedule"), cron: z.string().max(100), timezone: z.string().max(100) }),
  /**
   * Fired by a write of a row of a primitive table: these operations, and for updates, a change
   * to one of `fields` (any field when absent). Or, with the built-in `job`, by another agent's
   * Job created, finished or failed (no fields), of the workspace or a shared conversation, never of a private one.
   */
  z
    .object({
      kind: z.literal("primitive"),
      tableId: z.string().max(100),
      operations: z
        .array(z.enum(["created", "updated", "deleted", "finished", "failed"]))
        .min(1)
        .max(3),
      fields: widensWhenAbsent(z.array(z.string().max(100)).min(1).max(100).optional()),
      /** What the row's values must say, all of them, for a change to start a Job: a table view's filters, by field id. */
      conditions: z.array(Filter).min(1).max(MAX_CONDITIONS).optional(),
      /**
       * Take next (`engine/take-next.ts`): the table is a work list. Matching rows wait, and the best one is taken when
       * the agent has room: highest `priorityFieldId` first (a number, or a single choice listed first), then oldest.
       */
      take: z
        .object({ priorityFieldId: z.string().max(100).optional() })
        .strict()
        .optional(),
    })
    .refine((c) => c.tableId !== INTERACTION, { error: "triggers.invalid.interaction" satisfies MessageKey, path: ["tableId"] })
    .refine((c) => c.operations.every((o) => operationsOf(c.tableId).includes(o)), {
      error: "triggers.invalid.operations" satisfies MessageKey,
      path: ["operations"],
    })
    .refine((c) => c.tableId !== JOB || !c.fields, { error: "triggers.invalid.noFields" satisfies MessageKey, path: ["fields"] })
    .refine((c) => c.tableId !== JOB || !c.conditions, { error: "triggers.invalid.noConditions" satisfies MessageKey, path: ["conditions"] })
    .refine((c) => c.tableId !== JOB || !c.take, { error: "triggers.invalid.noTake" satisfies MessageKey, path: ["take"] })
    // Fields are for changed rows only: kept without them, they would matter to nothing and show nowhere.
    .overwrite(({ fields, ...c }) => (fields && c.operations.includes("updated") ? { ...c, fields } : c)),

  PollConfig,

  /**
   * Fired by a call to its URL (`triggers/webhooks.ts`): one Job per delivery, told what was sent. Its URL is made by a person,
   * never in its config. With `events`, only a delivery of one of these events starts a Job, as its signature check names it.
   */
  z.object({
    kind: z.literal("webhook"),
    events: widensWhenAbsent(
      z
        .array(z.string().regex(EVENT_NAME))
        .overwrite((names) => [...new Set(names)])
        .max(MAX_EVENTS)
        .optional()
        .describe("The only events that start a Job, named as the sender (GitHub, Stripe or a Standard Webhooks one) sends them; left out, every event does"),
    ),
    filterFields: FilterFields,
  }),
]);
export type TriggerConfig = z.infer<typeof TriggerConfig>;

/** The only events a webhook trigger's deliveries start a Job for, sorted; none: every event does. */
export const webhookEvents = (config: TriggerConfig): string[] => (config.kind === "webhook" ? (config.events ?? []).toSorted() : []);

/** Whether a webhook trigger's list leaves this event out, one with no name included. */
export function leavesOut(config: TriggerConfig, event: string | null): boolean {
  const events = webhookEvents(config);
  return events.length > 0 && (event === null || !events.includes(event));
}

/** A JSON value as text with its object keys sorted: equal for configs the database stored in another key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/** Whether a trigger's fires are items (`poll_items`): a poll's, or a webhook's deliveries. */
export const takesItems = (kind: string): boolean => kind === "poll" || kind === "webhook";

/** `one-at-a-time`: a schedule firing while a Job of the trigger is active is skipped. */
export const Concurrency = z.enum(["parallel", "one-at-a-time"]);

export const RateCap = z.number().int().min(1).max(1000);

/**
 * A command a manager set, run by the Job's runner on its branch's commit as the Job ends (`engine/runner-check.ts`): the
 * commit the Job pushed to that repository's branch, cloned anonymously or through the Git gateway (`git/check-token.ts`), and its time limit in minutes.
 */
/** A check's tries (`PassesCheck.tries`): a Job saved before them has none, and takes the default (`triesOf`). */
export const CHECK_TRIES = { min: 1, max: 6, default: 3 } as const;
/** How long a Job waits for GitHub's checks on its commit once its runner's check passed (`PassesCheck.github`). */
export const GITHUB_MINUTES = { min: 1, max: 240, default: 60 } as const;
export const triesOf = (passes: { tries?: number }) => passes.tries ?? CHECK_TRIES.default;

export const PassesCheck = z
  .object({
    command: CheckCommand,
    repository: CheckRepository,
    /** A fixed branch; or none, with `published`: the branch the Job publishes (`engine/check-branch.ts`). */
    branch: CheckBranch.optional(),
    /** The check runs on the commit the Job's own `publish_branch` recorded, never a branch its agent names. */
    published: z.literal(true).optional(),
    minutes: z.int().min(CHECK_MINUTES.min).max(CHECK_MINUTES.max).default(CHECK_MINUTES.default),
    /** How many times its agent may finish before its person is asked: each failed check after the first sends a correction turn. */
    tries: z.int().min(CHECK_TRIES.min).max(CHECK_TRIES.max).default(CHECK_TRIES.default),
    /**
     * An agent that may send the Job back with guidance once its tries run out, before its person decides (`engine/check-decider.ts`):
     * set with the command, by whoever may set it.
     */
    decider: z.string().min(1).max(64).optional(),
    /** Then wait for GitHub's checks on that commit, up to `minutes` (`engine/github-checks.ts`): off when absent. */
    github: z
      .object({ minutes: z.int().min(GITHUB_MINUTES.min).max(GITHUB_MINUTES.max).default(GITHUB_MINUTES.default) })
      .strict()
      .optional(),
  })
  .strict()
  .refine((p) => (p.branch === undefined) === (p.published === true), { error: "a branch, or the branch the Job publishes", path: ["branch"] });
export type PassesCheck = z.infer<typeof PassesCheck>;
/** A check as an archive carries it: never its decider, an agent of this workspace that an import never restores (`imports/values.ts`). */
export function withoutDecider(passes: PassesCheck): PassesCheck {
  const { decider: _, ...rest } = passes;
  return rest;
}

/**
 * What must hold when a Job of the trigger ends (`engine/done-when.ts`): its own Audit rows say it added or changed a
 * row of `wroteIn`, the row that started it (a Table change's) meets `rowMeets`, and its runner's check on its commit
 * passes (`passes`). A Job that ends without it is failed.
 */
export const DoneWhen = z
  .object({
    wroteIn: z.string().max(100).optional(),
    rowMeets: z.array(Filter).min(1).max(MAX_CONDITIONS).optional(),
    passes: PassesCheck.optional(),
  })
  .strict()
  .refine((d) => d.wroteIn !== undefined || d.rowMeets !== undefined || d.passes !== undefined, {
    error: "triggers.invalid.doneWhenEmpty" satisfies MessageKey,
  });
export type DoneWhen = z.infer<typeof DoneWhen>;

export const TriggerFields = z.object({
  name: StorableText(100).trim().min(1),
  /** Added to the Job's prompt for this trigger. */
  instructions: StorableText(100_000).default(""),
  concurrency: Concurrency.default("parallel"),
  /** A primitive, poll or webhook trigger's most Jobs in an hour; past it, events and items wait their turn. */
  rateCap: RateCap.default(60),
  config: TriggerConfig,
  /**
   * Whether it is on once made: a person's choice on the sheet, on when left out. Made by a Job (an approved proposal, a drafted
   * setup), a trigger that starts by itself is off when left out, until a person turns it on (`startsByItself`).
   */
  enabled: z.boolean().optional(),
  /** Its check on what each Job leaves behind; none when null or left out. */
  doneWhen: DoneWhen.nullable().optional(),
});

/** Whether a trigger's Jobs start without anyone pressing anything: every kind but a chat or a button. */
export const startsByItself = (kind: string): boolean => kind !== "manual";
