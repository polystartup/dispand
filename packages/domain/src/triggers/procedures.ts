import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  eventFires,
  fields,
  harnesses,
  runners,
  plugins,
  pollItems,
  polls,
  runs,
  tables,
  tools,
  triggerFires,
  triggers as triggersTable,
  WEBHOOK_SIGNATURES,
} from "../db/schema.ts";
import { triggerHold } from "../spending/trigger-hold.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { lockFires } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { type Message, message, type MessageKey, say, stored } from "../messages/index.ts";
import { memberProcedure, notJob, type Admitted, type InitialContext } from "../rpc/context.ts";
import { readableIds } from "../workspace/access.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblem } from "../tools/pollable.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInOf } from "../tools/catalog.ts";
import { fillLastPoll, itemsOf, nextToken, pollCaller } from "../tools/poll.ts";
import { cronProblem, nextFireAfter } from "../workflows/schedule.ts";
import { builtPowers } from "../pages/built.ts";
import { holdPlugin, recordCreated } from "../plugins/created.ts";
import { overriddenAfter, refuseOwnDelete, sameValue } from "../plugins/overrides.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { AuditAction } from "../audit/model.ts";
import { pages, user, widgets, workspaces } from "../db/schema.ts";
import { authorize } from "../workspace/authorize.ts";
import {
  canonicalJson,
  Concurrency,
  configChecked,
  DoneWhen,
  JOB,
  needsPrimitive,
  PollConfig,
  RateCap,
  startsByItself,
  TriggerConfig,
  TriggerFields,
} from "./model.ts";
import { doneWhenProblem } from "../engine/done-when.ts";
import { replaceWebhookSecret } from "./webhooks.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas } from "../data/rows.ts";
import { signingSecretAad } from "./signatures.ts";
import { checkWaiting, waitsFor } from "../imports/held.ts";
import { ownershipAfter, ownershipChanges, personOfCall, personalOnly } from "../runners/grants.ts";
import { runnerTakesSteering } from "../engine/steering.ts";

/** The workspace's triggers: a trigger is its agent's. */
const inWorkspace = (db: Db | Tx, workspaceId: string) =>
  inArray(triggersTable.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId)));

type Row = typeof triggersTable.$inferSelect;
/** The secret a webhook trigger's sender signs with, as a person types it. */
export const SigningSecret = z.string().trim().min(1).max(500);
type Times = Pick<Row, "nextFireAt" | "lastCheckedAt" | "pollCursor">;

export async function requireAgent(db: Db | Tx, workspaceId: string, agentId: string) {
  const [row] = await db
    .select({ id: agents.id, workspaceId: agents.workspaceId, bundles: agents.bundles, dataTables: tableScope })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)));
  if (!row) throw new ORPCError("NOT_FOUND", message("triggers.agentNotFound"));
  return row;
}

/** A chat starts with the owner's words; a button or a schedule has only its instructions to go on. */
export function instructionsProblem(config: { kind: string; placement?: string }, instructions: string): Message | null {
  if (config.kind === "manual" && config.placement === "chat") return null;
  return instructions.trim() ? null : say("triggers.instructionsNeeded");
}

/** A table's changes start only an agent with `data` on it: why `table` can't be watched by one of these `bundles` and `tables`, or null. */
export function tableProblem(bundles: readonly string[], tables: readonly string[] | "all", table: string): Message | null {
  return bundles.includes("data") && (tables === "all" || tables.includes(table)) ? null : say("triggers.cantReadTable");
}

function checkInstructions(config: TriggerConfig, instructions: string) {
  const problem = instructionsProblem(config, instructions);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
}

/**
 * A trigger's check (`engine/done-when.ts`) fits its kind and its workspace: never a chat's; the row that started the
 * Job only on a Table change of rows that aren't deleted, its conditions fitting their fields; a table of the
 * workspace the agent may change, or every Job would fail it.
 */
async function checkDoneWhen(db: Db | Tx, agent: Awaited<ReturnType<typeof requireAgent>>, config: TriggerConfig, check: DoneWhen) {
  if (config.kind === "manual" && config.placement === "chat") throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenChat"));
  if (check.rowMeets) {
    if (config.kind !== "primitive" || config.tableId === JOB || config.operations.includes("deleted"))
      throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenRow"));
    // Its fields are read only on a table of the workspace: a trigger that is off skips `checkConfig`.
    const [watched] = await db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, config.tableId), eq(tables.workspaceId, agent.workspaceId)));
    if (!watched) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    const problem = queryProblem({ filters: check.rowMeets, sort: [] }, await fieldSchemas(db, config.tableId));
    if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  }
  if (check.wroteIn !== undefined) {
    const [table] = await db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, check.wroteIn), eq(tables.workspaceId, agent.workspaceId)));
    if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    if (!agent.bundles.includes("data") || (agent.dataTables !== "all" && !agent.dataTables.includes(check.wroteIn)))
      throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenTable"));
  }
}

/**
 * A schedule's cron must parse. A primitive trigger watches a primitive table of the owner's in its agent's workspace,
 * its fields, and reads no more than its agent may: the agent has `data` on that table; or the
 * built-in `job`, for any agent. A poll
 * names an action of a tool its agent has, one a poll may read (`pollProblem`).
 */
export async function checkConfig(db: Db | Tx, agent: Awaited<ReturnType<typeof requireAgent>>, config: TriggerConfig) {
  if (config.kind === "schedule") {
    const problem = cronProblem(config.cron, config.timezone);
    if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  }
  if (config.kind === "poll") {
    const problem = await pollProblem(db, agent.id, config.toolId, config.action);
    if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  }
  // The rule a proposal checks too, before a person approves it.
  const refused = await needsPrimitive(config, async (tableId) => {
    const [table] = await db
      .select({ primitive: tables.primitive })
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, agent.workspaceId)));
    if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    return table.primitive;
  });
  if (refused) throw new ORPCError("BAD_REQUEST", message(refused));
  // Jobs (the built-in `job`): their events are ids and a status, so any agent may be started by them.
  if (config.kind !== "primitive" || config.tableId === JOB) return;
  if (config.fields && config.operations.includes("updated")) {
    const found = await db
      .select({ id: fields.id })
      .from(fields)
      .where(and(eq(fields.tableId, config.tableId), inArray(fields.id, config.fields)));
    if (found.length !== new Set(config.fields).size) throw new ORPCError("BAD_REQUEST", message("triggers.fieldNotInTable"));
  }
  if (config.conditions) {
    const problem = queryProblem({ filters: config.conditions, sort: [] }, await fieldSchemas(db, config.tableId));
    if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  }
  const problem = tableProblem(agent.bundles, agent.dataTables, config.tableId);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
}

/**
 * When a trigger next fires. A manual trigger has no times. A schedule keeps its times unless
 * it is new, its cron or timezone changed, or it is enabled again: then it fires from `now` on,
 * with no catch-up, as workflow schedules do.
 */
export function scheduleColumns(
  config: TriggerConfig,
  previous: (Times & { config: TriggerConfig; enabled: boolean }) | null,
  enabled: boolean,
  now: Date,
): Times {
  if (config.kind === "poll") {
    // A poll is due at once when new, changed or turned on again (its baseline then recorded
    // again: `lastCheckedAt` null); a new interval counts from now. A walk under way keeps its
    // query; its continuation changed, it starts over from its first page (its token dropped), so
    // nothing it hadn't read yet falls before a moved `{{lastPoll}}`.
    const same = previous?.config.kind === "poll" && !rebaselines(previous, config, enabled);
    const sameInterval = same && previous.config.kind === "poll" && previous.config.interval === config.interval;
    const cursor = same ? previous.pollCursor : null;
    const sameWalk = previous?.config.kind === "poll" && canonicalJson(previous.config.continuation ?? null) === canonicalJson(config.continuation ?? null);
    return {
      nextFireAt: sameInterval ? previous.nextFireAt : now,
      lastCheckedAt: same ? previous.lastCheckedAt : null,
      pollCursor: cursor && !sameWalk ? { ...cursor, token: null } : cursor,
    };
  }
  if (config.kind !== "schedule") return { nextFireAt: null, lastCheckedAt: null, pollCursor: null };
  const same = previous?.config.kind === "schedule" && previous.config.cron === config.cron && previous.config.timezone === config.timezone;
  const resumed = previous && !previous.enabled && enabled;
  if (previous && same && !resumed) return { nextFireAt: previous.nextFireAt, lastCheckedAt: previous.lastCheckedAt, pollCursor: null };
  return { nextFireAt: nextFireAfter(config.cron, config.timezone, now), lastCheckedAt: now, pollCursor: null };
}

/**
 * Whether a poll trigger's next poll is a baseline again (it records what exists and starts
 * nothing): it calls something else now (tool, action, arguments, paths), or it is turned on again.
 */
export function rebaselines(previous: { config: TriggerConfig; enabled: boolean }, config: TriggerConfig, enabled: boolean): boolean {
  if (previous.config.kind !== "poll" || config.kind !== "poll") return false;
  const calls = (c: typeof config) => canonicalJson([c.toolId, c.action, c.arguments, c.itemsPath, c.idPath]);
  return calls(previous.config) !== calls(config) || (!previous.enabled && enabled);
}

type Caller = Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId">;

/** Of the runs `fires` started, those the caller can open: a Job a trigger started may be someone's own. */
const opens = ({ db, job, actorId }: Caller, fires: { runId: string | null }[]) =>
  readableIds(
    { db, job, ownerId: actorId },
    fires.map((f) => f.runId),
  );

/**
 * A poll trigger's latest polls, and the items each found new (the latest of them). An item's id
 * is what the tool read (it may be a subject line): a Job, which may not hold the tool, gets none.
 */
async function pollView(context: Caller, triggerId: string) {
  const { db } = context;
  const latest = await db.select().from(polls).where(eq(polls.triggerId, triggerId)).orderBy(desc(polls.at), desc(polls.id)).limit(5);
  const items = await db
    .select({ itemId: pollItems.itemId, firstSeen: pollItems.firstSeen, status: pollItems.status, runId: pollItems.runId, message: pollItems.message })
    .from(pollItems)
    // A Job's own items belong to no poll: they mustn't take the latest ones' places.
    .where(and(eq(pollItems.triggerId, triggerId), ne(pollItems.status, "own")))
    .orderBy(desc(pollItems.firstSeen), desc(pollItems.id))
    .limit(20);
  const open = await opens(context, items);
  return latest.map((p) => ({
    at: p.at,
    status: p.status,
    found: p.found,
    fresh: p.fresh,
    ...(p.message ? { message: p.message } : {}),
    items: context.job
      ? []
      : items
          .filter((i) => i.firstSeen.getTime() === p.at.getTime())
          .map((i) => ({
            itemId: i.itemId,
            status: i.status,
            ...(i.runId && open.has(i.runId) ? { runId: i.runId } : {}),
            ...(i.message ? { message: i.message } : {}),
          })),
  }));
}

/**
 * A webhook trigger's latest deliveries: when, how big, the key it was recognised by, and what each did. Never the body
 * or a header: its Job's page shows what the agent was told, to whoever may open it. A Job is told none.
 */
async function deliveryView(context: Caller, triggerId: string) {
  if (context.job) return [];
  const items = await context.db
    .select({
      itemId: pollItems.itemId,
      at: pollItems.firstSeen,
      status: pollItems.status,
      runId: pollItems.runId,
      message: pollItems.message,
      // Its content is JSON until retention empties it (`removePollContent`).
      bytes: sql<number | null>`case when ${pollItems.contentRemovedAt} is null then octet_length((${pollItems.content}::jsonb)->>'body') end`,
    })
    .from(pollItems)
    .where(eq(pollItems.triggerId, triggerId))
    .orderBy(desc(pollItems.firstSeen), desc(pollItems.id))
    .limit(20);
  const open = await opens(context, items);
  return items.map((i) => ({
    itemId: i.itemId,
    at: i.at,
    status: i.status,
    // Once retention removed its body, its size is no longer known.
    ...(i.bytes === null ? {} : { bytes: Number(i.bytes) }),
    ...(i.runId && open.has(i.runId) ? { runId: i.runId } : {}),
    ...(i.message ? { message: i.message } : {}),
  }));
}

/**
 * The person a trigger's Jobs are, by name, and whether it is the caller; null once they may no longer open its workspace,
 * as their Jobs' questions then go to someone else (`addresseeOf`) and a former member is named no more.
 */
async function ownerOf({ db, actorId }: Caller, { ownerId, agentId }: Row) {
  if (!ownerId) return null;
  const [found] = await db
    .select({ name: user.name, workspaceId: agents.workspaceId, organizationId: workspaces.organizationId })
    .from(agents)
    .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
    .innerJoin(user, eq(user.id, ownerId))
    .where(eq(agents.id, agentId));
  if (!found || !(await authorize(db, ownerId, found.organizationId, found.workspaceId))) return null;
  return { name: found.name, you: ownerId === actorId };
}

/** Who changed it last, by name, and when; null once they are deleted. */
async function changedByOf(db: Db, row: Row) {
  const [found] = await db.select({ name: user.name }).from(user).where(eq(user.id, row.changedBy!));
  return found ? { name: found.name, at: row.updatedAt } : null;
}

async function view(context: Caller, row: Row) {
  const { db } = context;
  const events =
    row.kind === "primitive"
      ? await db
          // The Job each started, how it is now: read in the same statement.
          .select({ fire: eventFires, runStatus: runs.status })
          .from(eventFires)
          .leftJoin(runs, eq(runs.id, eventFires.runId))
          .where(eq(eventFires.triggerId, row.id))
          .orderBy(desc(eventFires.createdAt), desc(eventFires.id))
          .limit(5)
          .then((found) => found.map(({ fire, runStatus }) => ({ ...fire, runStatus })))
      : [];
  const fires =
    row.kind === "schedule"
      ? await db.select().from(triggerFires).where(eq(triggerFires.triggerId, row.id)).orderBy(desc(triggerFires.scheduledFor)).limit(5)
      : [];
  const open = await opens(context, [...events, ...fires]);
  const { id, agentId, name, kind, enabled, instructions, concurrency, rateCap, config, nextFireAt, overridden } = row;
  const waits = await waitsFor(db, id);
  return {
    id,
    /** The plugin it is a trigger of, and the fields its owner changed. */
    plugin: row.pluginId ? ((await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(eq(plugins.id, row.pluginId)))[0] ?? null) : null,
    overridden,
    agentId,
    name,
    kind,
    enabled,
    // Off until this person, who had it in the workspace it was loaded from, accepts their invitation (`imports/held.ts`).
    ...(waits === null ? {} : { waitsFor: waits }),
    instructions,
    concurrency,
    rateCap,
    config,
    ...(nextFireAt ? { nextFireAt } : {}),
    // When a person last saved it: a trial's page offers to turn it on only while it is as it was tried.
    updatedAt: row.updatedAt,
    // Who its Jobs are, so who gets their approval requests first: its owner, whoever edits it (`ownershipAfter`). A chat's or
    // a button's are whoever starts them, so none is named.
    ...(waits !== null ? { owner: { name: waits, you: false } } : kind === "manual" ? {} : { owner: await ownerOf(context, row) }),
    // A schedule kept on the workspace's model key: its Jobs never use its owner's subscription.
    ...(kind === "schedule" ? { workspaceKey: row.workspaceKey } : {}),
    // Someone other than its owner changed it last: who, and when.
    ...(kind !== "manual" && row.changedBy && row.changedBy !== row.ownerId ? { changedBy: await changedByOf(db, row) } : {}),
    // A budget holds its new Jobs now, read at use (`triggerHold`): its list row says it waits for a budget.
    waitingForBudget: !!(await triggerHold(db, row)),
    lastFires: fires.map((f) => ({
      scheduledFor: f.scheduledFor,
      status: f.status,
      ...(f.runId && open.has(f.runId) ? { runId: f.runId } : {}),
      ...(f.message ? { message: f.message } : {}),
    })),
    // Why it can't be tried now (`trialProblem`): a schedule, a poll or a change of a table, the kinds a person may try.
    ...(kind === "schedule" || kind === "poll" || (config.kind === "primitive" && config.tableId !== JOB)
      ? { tryRefused: await trialProblem(db, agentId).then((key) => key && stored(key)) }
      : {}),
    // Why its conditions no longer fit its table (a field deleted or retyped since): it starts nothing until fixed.
    ...(config.kind === "primitive" && config.conditions
      ? {
          conditionProblem: await fieldSchemas(db, config.tableId)
            .then((f) => queryProblem({ filters: config.conditions!, sort: [] }, f))
            .then((m) => m && JSON.stringify(m)),
        }
      : {}),
    doneWhen: row.doneWhen,
    // Why its check can't be read now (its table or a field deleted since): Jobs aren't checked until it is fixed.
    ...(row.doneWhen
      ? {
          doneWhenProblem: await doneWhenProblem(context.db, row.doneWhen, config.kind === "primitive" ? config.tableId : null),
        }
      : {}),
    // A poll trigger's latest polls: what each found, and what each new item did.
    lastPolls: row.kind === "poll" ? await pollView(context, row.id) : [],
    // A webhook trigger's URL: when it was made (never the URL: it is shown once), and its latest deliveries.
    // Its signature check: the preset only, never the secret.
    ...(row.kind === "webhook"
      ? { webhookUrlAt: row.webhookUrlAt, webhookSignature: row.webhookSignature, lastDeliveries: await deliveryView(context, row.id) }
      : {}),
    // A primitive trigger's latest events: what each did.
    lastEvents: events.map((f) => ({
      eventId: f.eventId,
      at: f.createdAt,
      status: f.status,
      // When its Job started: a deferred change starts it later than it was recorded.
      ...(f.runId && open.has(f.runId) ? { runId: f.runId, runStatus: f.runStatus, startedAt: f.startedAt ?? f.createdAt } : {}),
      ...(f.message ? { message: f.message } : {}),
    })),
  };
}

/**
 * A trigger's Audit row, in its change's transaction: its agent, name and kind, never its config or instructions, only that a
 * manual trigger's `instructions` changed.
 */
export async function recordTrigger(
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: Extract<AuditAction, `trigger.${string}`>,
  row: Pick<Row, "id" | "agentId" | "name" | "kind">,
  { instructions = false, fields, owned = {} }: { instructions?: boolean; fields?: number; owned?: ReturnType<typeof ownershipChanges> } = {},
) {
  await recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "trigger", id: row.id },
    details: {
      agentId: row.agentId,
      triggerName: row.name,
      triggerKind: row.kind,
      ...(instructions ? { instructions: "changed" as const } : {}),
      ...(fields === undefined ? {} : { fields }),
      ...owned,
    },
  });
}

async function find(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(triggersTable)
    .where(and(eq(triggersTable.id, id), inWorkspace(db, workspaceId)));
  if (!row) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return row;
}

/** The explicit acts on its owner and key (`ownershipAfter`): only a schedule is kept on the workspace's key. */
const Ownership = {
  takeOver: z
    .literal(true)
    .optional()
    .describe(
      "Makes the trigger the approver's: its Jobs, and a schedule's subscription unless kept on the workspace's model key. Left out, it stays its owner's",
    ),
  workspaceKey: z
    .boolean()
    .optional()
    .describe(
      "A schedule's. true: its Jobs use the workspace's model key. false: its owner's subscription, set only when they approve it. Left out, unchanged",
    ),
};

const create = memberProcedure
  .input(TriggerFields.extend({ agentId: z.string(), workspaceKey: Ownership.workspaceKey }))
  .handler(async ({ input, context }) => {
    const agent = await requireAgent(context.db, context.access.workspaceId, input.agentId);
    await checkConfig(context.db, agent, input.config);
    if (input.doneWhen) await checkDoneWhen(context.db, agent, input.config, input.doneWhen);
    checkInstructions(input.config, input.instructions);
    const now = (context.now ?? (() => new Date()))();
    const { agentId, name, instructions, concurrency, rateCap, config } = input;
    // A Job's trigger that starts by itself waits for a person to turn it on, unless the approved call said otherwise.
    const enabled = input.enabled ?? !(context.job && startsByItself(config.kind));
    const row = await context.db.transaction(async (tx) => {
      // A plugin's trigger names its plugin: held before the agent, as the plugin's update and removal take them.
      if (context.pluginRecord) await holdPlugin(tx, context.pluginRecord.pluginId);
      // Its maker's (a Job's: its item's approver), on the workspace's key when no person approved it.
      const { ownerId, workspaceKey } = await ownershipAfter(tx, context, null, { workspaceKey: input.workspaceKey });
      const [created] = await tx
        .insert(triggersTable)
        .values({
          id: newId("trigger"),
          ownerId,
          workspaceKey,
          changedBy: personOfCall(context) ?? context.actorId,
          agentId,
          kind: config.kind,
          name,
          instructions,
          concurrency,
          rateCap,
          config,
          enabled,
          doneWhen: input.doneWhen ?? null,
          ...scheduleColumns(config, null, enabled, now),
          // Made as a plugin's element: these are the plugin's values, and a later change of one is an override.
          ...(context.pluginElement
            ? {
                pluginId: context.pluginElement.pluginId,
                pluginComponent: context.pluginElement.component,
                upstream: { name, instructions, concurrency, rateCap, config, doneWhen: input.doneWhen ?? null },
              }
            : {}),
        })
        .returning();
      if (context.pluginRecord) await recordCreated(tx, context.pluginRecord.pluginId, "trigger", created!.id, context.pluginRecord.from);
      await recordTrigger(tx, context, "trigger.created", created!, { instructions: config.kind === "manual" && instructions !== "" });
      return created!;
    });
    return view(context, row);
  });

const update = memberProcedure
  .input(
    z.object({
      id: z.string(),
      name: TriggerFields.shape.name.optional(),
      enabled: z.boolean().optional(),
      instructions: TriggerFields.shape.instructions.unwrap().optional(),
      concurrency: Concurrency.optional(),
      rateCap: RateCap.optional(),
      config: TriggerConfig.optional(),
      ...Ownership,
      /** Its check; null removes it. */
      doneWhen: DoneWhen.nullable().optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const row = await context.db.transaction(async (tx) => {
      const seen = and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId));
      // Locked: the scheduler moves a schedule's times under the same lock.
      const [previous] = await tx.select().from(triggersTable).where(seen).for("update");
      if (!previous) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
      // A write that holds only while a field is as it was read (a Stem decision): checked with the row locked.
      if (
        context.expectField &&
        !sameValue("trigger", context.expectField.field, (previous as Record<string, unknown>)[context.expectField.field], context.expectField.value)
      ) {
        throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
      }
      const config = input.config ?? previous.config;
      if (config.kind !== previous.kind) throw new ORPCError("BAD_REQUEST", message("triggers.kindFixed"));
      if (configChecked(config, input.enabled ?? previous.enabled))
        await checkConfig(tx, await requireAgent(tx, context.access.workspaceId, previous.agentId), config);
      checkInstructions(config, input.instructions ?? previous.instructions);
      const doneWhen = input.doneWhen === undefined ? previous.doneWhen : input.doneWhen;
      const kept = input.doneWhen === undefined || canonicalJson(input.doneWhen) === canonicalJson(previous.doneWhen);
      // Checked when it or the config it applies to changes: one a deletion broke since is kept, and skipped (`done-when.ts`).
      // Kept as it was, only what the config bears on is checked again: a table deleted since doesn't refuse a new schedule.
      if (doneWhen && (!kept || canonicalJson(config) !== canonicalJson(previous.config)))
        await checkDoneWhen(
          tx,
          await requireAgent(tx, context.access.workspaceId, previous.agentId),
          config,
          kept ? { rowMeets: doneWhen.rowMeets } : doneWhen,
        );
      await checkWaiting(tx, previous.id, input);
      const enabled = input.enabled ?? previous.enabled;
      // Items a poll found waiting under the trigger's old source are never told under the new one.
      if (rebaselines(previous, config, enabled)) {
        const waiting = and(eq(pollItems.triggerId, previous.id), eq(pollItems.status, "deferred"));
        // By id first, as every path that locks several takes them (`lockFires`).
        await lockFires(tx, { items: waiting }, "no key update");
        await tx
          .update(pollItems)
          .set({ status: "refused", message: stored("engine.fire.changed") })
          .where(waiting);
      }
      // Whoever saves it, it stays its owner's, but for the explicit acts (`ownershipAfter`).
      const owned = await ownershipAfter(tx, context, previous, { takeOver: input.takeOver, workspaceKey: input.workspaceKey });
      const upstream = context.pluginUpstream ?? previous.upstream;
      const [updated] = await tx
        .update(triggersTable)
        .set({
          name: input.name ?? previous.name,
          instructions: input.instructions ?? previous.instructions,
          concurrency: input.concurrency ?? previous.concurrency,
          rateCap: input.rateCap ?? previous.rateCap,
          enabled,
          config,
          doneWhen,
          // A plugin's trigger: what now differs from the plugin's values is the owner's override; on or off is their setting.
          upstream,
          overridden: overriddenAfter(
            "trigger",
            { ...previous, upstream },
            {
              name: input.name,
              instructions: input.instructions,
              concurrency: input.concurrency,
              rateCap: input.rateCap,
              config: input.config,
              doneWhen: input.doneWhen,
            },
          ),
          ...scheduleColumns(config, previous, enabled, now),
          ...owned,
          changedBy: personOfCall(context) ?? context.actorId,
          updatedAt: now,
        })
        .where(eq(triggersTable.id, input.id))
        .returning();
      // How many settings the call gave, never their values.
      await recordTrigger(tx, context, "trigger.updated", updated!, {
        instructions: config.kind === "manual" && updated!.instructions !== previous.instructions,
        fields: Object.keys(input).filter((k) => k !== "id" && input[k as keyof typeof input] !== undefined).length,
        owned: ownershipChanges(previous, owned),
      });
      return updated!;
    });
    return view(context, row);
  });

const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const row = await find(context.db, context.access.workspaceId, input.id);
  await refuseOwnDelete(context.db, row.pluginId);
  // Its budget goes on holding its Jobs until its period ends, and its limit per Job stays theirs (`deleteTriggers`).
  await context.db.transaction(async (tx) => {
    // What this call deleted: a concurrent delete or rename isn't recorded as this one's.
    const [gone] = await deleteTriggers(tx, context.access.workspaceId, [input.id]);
    if (gone) await recordTrigger(tx, context, "trigger.deleted", { ...row, name: gone.name });
  });
});

/**
 * An agent's triggers, or a table's: the Table change triggers of every agent of the workspace that watch it. A poll
 * that writes into the table, or an agent that merely has it, doesn't start on its changes: not listed.
 */
const list = memberProcedure
  // One object, never a union: an agent's tool takes it as its input schema.
  .input(
    z
      .object({ agentId: z.string().optional(), tableId: z.string().optional() })
      .refine((i) => (i.agentId === undefined) !== (i.tableId === undefined), { error: "triggers.invalid.agentOrTable" satisfies MessageKey }),
  )
  .handler(async ({ input, context }) => {
    const { db } = context;
    const { workspaceId } = context.access;
    if (input.agentId !== undefined) await requireAgent(db, workspaceId, input.agentId);
    else {
      const [table] = await db
        .select({ id: tables.id })
        .from(tables)
        .where(and(eq(tables.id, input.tableId!), eq(tables.workspaceId, workspaceId)));
      if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    }
    const rows = await db
      .select()
      .from(triggersTable)
      .where(
        input.agentId !== undefined
          ? eq(triggersTable.agentId, input.agentId)
          : and(inWorkspace(db, workspaceId), eq(triggersTable.kind, "primitive"), sql`${triggersTable.config}->>'tableId' = ${input.tableId}`),
      )
      .orderBy(asc(triggersTable.createdAt), asc(triggersTable.id));
    return Promise.all(rows.map((row) => view(context, row)));
  });

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  return view(context, await find(context.db, context.access.workspaceId, input.id));
});

/**
 * Makes a webhook trigger's URL, or replaces it: the old one stops answering in the same write. Returns its path once;
 * only its hash is kept. A person's only, from the trigger's settings: never a Job's, so no agent ever holds a URL.
 */
const replaceUrl = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string() }))
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const secret = await context.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(triggersTable)
        .where(and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId)))
        .for("update");
      if (!row) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
      if (row.kind !== "webhook") throw new ORPCError("BAD_REQUEST", message("triggers.notWebhook"));
      const made = await replaceWebhookSecret(tx, row.id, now);
      await recordTrigger(tx, context, "trigger.urlReplaced", row);
      return made;
    });
    return { path: `/hooks/${secret}` };
  });

/**
 * Sets a webhook trigger's signature check, a preset with the signing secret the person typed (sealed, never shown
 * again), or removes it (`preset: null`). A person's only, as its URL: a Job could otherwise turn the check off.
 */
const setSignature = memberProcedure
  .use(notJob)
  .input(z.union([z.object({ id: z.string(), preset: z.enum(WEBHOOK_SIGNATURES), secret: SigningSecret }), z.object({ id: z.string(), preset: z.null() })]))
  .handler(async ({ input, context }) => {
    await context.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(triggersTable)
        .where(and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId)))
        .for("update");
      if (!row) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
      if (row.kind !== "webhook") throw new ORPCError("BAD_REQUEST", message("triggers.notWebhook"));
      await tx
        .update(triggersTable)
        .set(
          input.preset
            ? { webhookSignature: input.preset, webhookSigningSecretSealed: context.secrets.seal(input.secret, signingSecretAad(row.id)) }
            : { webhookSignature: null, webhookSigningSecretSealed: null },
        )
        .where(eq(triggersTable.id, row.id));
      await recordTrigger(tx, context, "trigger.updated", row);
    });
    return { ok: true as const };
  });

/**
 * The forms on pages that start the trigger, which are deleted with it: how many in the workspace, and how many of them
 * are on other people's pages than `personId`'s. Never which pages: a person's page is theirs alone. `built`: how many
 * built pages start it, which stay and no longer can.
 */
export async function triggerForms(db: Db | Tx, workspaceId: string, triggerId: string, personId: string | null) {
  const owners = await db
    .select({ ownerId: widgets.ownerId })
    .from(widgets)
    .innerJoin(pages, eq(pages.id, widgets.pageId))
    .where(and(eq(widgets.triggerId, triggerId), eq(pages.workspaceId, workspaceId)));
  const built = (await builtPowers(db, workspaceId)).filter((p) => p.startAgents?.includes(triggerId)).length;
  return { forms: owners.length, others: owners.filter((o) => o.ownerId !== personId).length, built };
}

/** What deleting the trigger takes with it, for its confirmation. */
const forms = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await find(context.db, context.access.workspaceId, input.id);
  return triggerForms(context.db, context.access.workspaceId, input.id, context.actorId);
});

/**
 * One read of a poll's first page, as a real poll reads it (`pollProblem`, a tool waiting for its sign-in calls nothing,
 * `pollCaller`, `itemsOf`), for items since `since`: what a check shows and what a trial starts from. Stores nothing.
 */
export async function readPoll(
  context: Pick<InitialContext, "db" | "secrets" | "tools" | "hub">,
  agent: { id: string; workspaceId: string },
  config: PollConfig,
  since: Date,
) {
  const { db } = context;
  const { toolId, action, arguments: args, itemsPath, idPath, continuation } = config;
  const [tool] = await db
    .select()
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.workspaceId, agent.workspaceId)));
  const problem = await pollProblem(db, agent.id, toolId, action);
  const refused = problem
    ? stored(problem.key, problem.values)
    : !tool
      ? stored("tools.poll.gone")
      : signInOf(tool) === "needed"
        ? stored("tools.fail.pollNeedsSignIn")
        : null;
  if (refused || !tool) return { ok: false as const, tool, refused: true, message: refused ?? stored("tools.poll.gone") };
  const called = await pollCaller(new InstalledTools(db, context.secrets, context.tools), context.hub).call(
    tool,
    action,
    fillLastPoll(args, since.toISOString()) as Record<string, unknown>,
  );
  const polled = called.ok ? itemsOf(called.data, itemsPath, idPath, continuation) : { error: called.error };
  if ("error" in polled) return { ok: false as const, tool, refused: false, message: polled.error };
  const next = called.ok && continuation ? nextToken(called.data, continuation) : { token: null };
  // A continuation the result doesn't fit fails every real poll that reaches it: a check or a trial fails too.
  if ("error" in next) return { ok: false as const, tool, refused: false, message: next.error };
  return { ok: true as const, tool, refused: false, ...polled, more: (called.ok && called.hasMore) || ("token" in next && next.token !== null) };
}

/**
 * Why a trial of the agent's trigger can't run now, as a stored message, or null when it can. A trial runs steered on the
 * workspace's credential: never on a personal subscription (a runner whose CLI only its subscriber's own work may use,
 * `personalOnly`), nor on a runner too old for a steered start.
 */
export async function trialProblem(db: Db | Tx, agentId: string): Promise<"triggers.try.personalOnly" | "triggers.try.oldRunner" | null> {
  // shortcut: reads the agent's own harness; an agent on "Match tags" may be placed elsewhere at its start, which then decides.
  const [row] = await db
    .select({ kind: harnesses.kind, runner: { id: runners.id, clis: runners.clis } })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(agents.id, agentId));
  if (!row?.runner) return null;
  if (await personalOnly(db, { id: row.runner.id, clis: row.runner.clis ?? {} }, row.kind)) return "triggers.try.personalOnly";
  return (await runnerTakesSteering(db, row.runner.id)) ? null : "triggers.try.oldRunner";
}

/** How far back a check asks for items: "since now" finds nothing on the mail presets. */
export const CHECK_SINCE_MS = 24 * 60 * 60_000;
const CHECK_WINDOW_MS = 10 * 60_000;
const CHECKS_PER_WINDOW = 10;
// shortcut: counted in this process only, per person; move to the database if several servers answer one workspace.
const checksBy = new Map<string, number[]>();

/** One more read of a poll by `actorId` outside its schedule, a check's or a trial's; refused past the limit they share. */
export function countCheck(actorId: string, now: Date): void {
  const recent = (checksBy.get(actorId) ?? []).filter((t) => now.getTime() - t < CHECK_WINDOW_MS);
  if (recent.length >= CHECKS_PER_WINDOW) throw new ORPCError("TOO_MANY_REQUESTS", message("triggers.checkThrottled"));
  checksBy.set(actorId, [...recent, now.getTime()]);
}

/**
 * A poll's settings tried once, as the sheet holds them (saved or not): the action called under a
 * real poll's rules (`pollProblem`, a tool waiting for its sign-in calls nothing), for items since
 * a day ago, its first page only. It stores nothing, starts no Job and leaves the trigger's
 * baseline alone. It says how many items it found, how many had no id, and one item as a Job
 * would be told it, or what is wrong. A person's only: a Job is never told a poll's items here.
 * Recorded as `poll.run` with `status: checked` and counts.
 */
const checkPoll = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string(), triggerId: z.string().optional(), config: PollConfig }))
  .handler(async ({ input, context }) => {
    const { db, actorId } = context;
    const now = (context.now ?? (() => new Date()))();
    countCheck(actorId, now);
    const agent = await requireAgent(db, context.access.workspaceId, input.agentId);
    // The check is recorded on the trigger only when it is this agent's poll trigger.
    if (input.triggerId) {
      const trigger = await find(db, context.access.workspaceId, input.triggerId);
      if (trigger.agentId !== agent.id || trigger.kind !== "poll") throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    }
    const { toolId, action } = input.config;
    const since = new Date(now.getTime() - CHECK_SINCE_MS);
    const read = await readPoll(context, agent, input.config, since);
    const { tool, refused } = read;
    const first = read.ok ? read.items.find((i) => !i.tooLarge) : undefined;
    const outcome = read.ok
      ? {
          ok: true as const,
          found: read.items.length,
          noId: read.noId,
          tooLarge: read.items.filter((i) => i.tooLarge).length,
          more: read.more,
          item: first ? first.content : null,
          itemId: first ? first.id : null,
        }
      : { ok: false as const, message: read.message };
    await recordAudit(db, {
      ...calledBy(context),
      action: "poll.run",
      resource: input.triggerId ? { type: "trigger", id: input.triggerId } : { type: "agent", id: agent.id },
      result: outcome.ok ? "ok" : refused ? "refused" : "failed",
      details: {
        agentId: agent.id,
        ...(input.triggerId ? { triggerId: input.triggerId } : {}),
        // Only a tool and an action the workspace has: the input's could be any text.
        ...(tool ? { toolId } : {}),
        ...(tool?.actions.some((a) => a.name === action) ? { action } : {}),
        status: "checked",
        found: outcome.ok ? outcome.found : 0,
      },
    });
    return { since, ...outcome };
  });

export const triggers = { checkPoll, create, update, delete: remove, list, get, replaceUrl, setSignature, forms };
