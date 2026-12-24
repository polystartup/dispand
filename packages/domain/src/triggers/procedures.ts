import { ORPCError } from "@orpc/server";
import { and, asc, count, desc, eq, inArray, min, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  eventFires,
  events,
  fields,
  plugins,
  pollItems,
  polls,
  tables,
  triggerFires,
  triggers as triggersTable,
  WEBHOOK_SIGNATURES,
} from "../db/schema.ts";
import { triggerHold } from "../spending/holds.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { lockFires } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { message, stored } from "../messages/index.ts";
import { memberProcedure, notJob, type Admitted, type InitialContext } from "../rpc/context.ts";
import { readableIds } from "../workspace/access.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblem } from "../tools/pollable.ts";
import { cronProblem, nextFireAfter } from "../workflows/schedule.ts";
import { overriddenAfter, refuseOwnDelete, sameValue } from "../plugins/overrides.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { AuditAction } from "../audit/model.ts";
import { pages, user, widgets, workspaces } from "../db/schema.ts";
import { authorize } from "../workspace/authorize.ts";
import { canonicalJson, Concurrency, configChecked, JOB, needsPrimitive, RateCap, takesItems, TriggerConfig, TriggerFields, watches } from "./model.ts";
import { markWaiting } from "../spending/waits.ts";
import { replaceWebhookSecret } from "./webhooks.ts";
import { signingSecretAad } from "./signatures.ts";
import { ownershipAfter, ownershipChanges, personOfCall } from "../runners/grants.ts";

/** The workspace's triggers: a trigger is its agent's. */
const inWorkspace = (db: Db | Tx, workspaceId: string) =>
  inArray(triggersTable.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId)));

type Row = typeof triggersTable.$inferSelect;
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
function checkInstructions(config: TriggerConfig, instructions: string) {
  if (config.kind === "manual" && config.placement === "chat") return;
  if (!instructions.trim()) throw new ORPCError("BAD_REQUEST", message("triggers.instructionsNeeded"));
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
  if (config.fields) {
    const found = await db
      .select({ id: fields.id })
      .from(fields)
      .where(and(eq(fields.tableId, config.tableId), inArray(fields.id, config.fields)));
    if (found.length !== new Set(config.fields).size) throw new ORPCError("BAD_REQUEST", message("triggers.fieldNotInTable"));
  }
  if (!agent.bundles.includes("data") || (agent.dataTables !== "all" && !agent.dataTables.includes(config.tableId))) {
    throw new ORPCError("BAD_REQUEST", message("triggers.cantReadTable"));
  }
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

/**
 * Whether a change loses what a trigger on hold keeps: it is turned off, a poll reads something else (`rebaselines`), or
 * a table-change trigger or a schedule has another config, whose waiting changes or missed time may no longer be its own.
 */
function dropsWaiting(previous: { config: TriggerConfig; enabled: boolean }, config: TriggerConfig, enabled: boolean): boolean {
  if (previous.enabled && !enabled) return true;
  return config.kind === "poll" ? rebaselines(previous, config, enabled) : canonicalJson(previous.config) !== canonicalJson(config);
}

/**
 * Refuses an agent acting unasked (no item of a proposal a person approved) what would end a person's hold or lose what it
 * keeps. Read under the trigger's lock, as a person may have held it since `ownHold` read it (`platform/tools.ts`).
 */
function refuseOnPersonsHold(context: Pick<InitialContext, "job" | "approvedBy">, row: Pick<Row, "heldAt" | "heldByAgent">) {
  if (context.job && !context.approvedBy && row.heldAt && !row.heldByAgent) throw new ORPCError("FORBIDDEN", message("triggers.heldByPerson"));
}

/**
 * `refuseOnPersonsHold` for a tool pointed elsewhere: what waits on a held poll of it would fail at its release. Every poll of
 * the tool is locked, by id, so a hold that lands meanwhile is seen.
 */
export async function refuseMoveOnPersonsHold(tx: Tx, context: Pick<InitialContext, "job" | "approvedBy">, toolId: string) {
  if (!context.job) return;
  const reads = and(eq(triggersTable.kind, "poll"), sql`${triggersTable.config}->>'toolId' = ${toolId}`);
  for (const row of await tx.select().from(triggersTable).where(reads).orderBy(asc(triggersTable.id)).for("no key update")) refuseOnPersonsHold(context, row);
}

/**
 * Refuses an agent what loses what a person's hold keeps: unasked, or by an item proposed before that hold, whose person hadn't
 * put the trigger on hold yet: the later word wins, and the agent proposes again. Read under the trigger's lock.
 */
function refuseDropOnPersonsHold(context: Pick<InitialContext, "job" | "approvedBy" | "approvedOverHold">, row: Pick<Row, "heldAt" | "heldByAgent">) {
  refuseOnPersonsHold(context, row);
  const hold = personsHold(row);
  if (context.job && hold && context.approvedOverHold !== hold) throw new ORPCError("CONFLICT", message("triggers.moved"));
}

/** Since when a person holds the trigger, as a proposal's item keeps it; none while nobody or only its agent does. */
const personsHold = (row: Pick<Row, "heldAt" | "heldByAgent">) => (row.heldAt && !row.heldByAgent ? row.heldAt.toISOString() : undefined);

/** `personsHold` of a trigger of the workspace, for the item that proposes its change or its deletion. */
export async function personsHoldOf(db: Db, workspaceId: string, id: string): Promise<string | undefined> {
  const [row] = await db
    .select({ heldAt: triggersTable.heldAt, heldByAgent: triggersTable.heldByAgent })
    .from(triggersTable)
    .where(and(eq(triggersTable.id, id), inWorkspace(db, workspaceId)));
  return row && personsHold(row);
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
    .where(eq(pollItems.triggerId, triggerId))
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

/** A trigger's hold, and what waits to start its Jobs (a budget's and the hour's cap's included): how many, since when the oldest. */
async function holdView(db: Db, row: Row) {
  const [by] = row.heldBy ? await db.select({ name: user.name }).from(user).where(eq(user.id, row.heldBy)) : [];
  const [waiting] = takesItems(row.kind)
    ? await db
        .select({ n: count(), oldest: min(pollItems.firstSeen) })
        .from(pollItems)
        .where(and(eq(pollItems.triggerId, row.id), eq(pollItems.status, "deferred")))
    : await db
        .select({ n: count(), oldest: min(eventFires.createdAt) })
        .from(eventFires)
        .where(and(eq(eventFires.triggerId, row.id), eq(eventFires.status, "deferred")));
  return { heldAt: row.heldAt, heldBy: by?.name ?? null, waiting: waiting!.n, oldestWaiting: waiting!.oldest };
}

async function view(context: Caller, row: Row) {
  const { db } = context;
  const events =
    row.kind === "primitive"
      ? await db.select().from(eventFires).where(eq(eventFires.triggerId, row.id)).orderBy(desc(eventFires.createdAt), desc(eventFires.id)).limit(5)
      : [];
  const fires =
    row.kind === "schedule"
      ? await db.select().from(triggerFires).where(eq(triggerFires.triggerId, row.id)).orderBy(desc(triggerFires.scheduledFor)).limit(5)
      : [];
  const open = await opens(context, [...events, ...fires]);
  const { id, agentId, name, kind, enabled, instructions, concurrency, rateCap, config, nextFireAt, overridden } = row;
  return {
    id,
    /** The plugin it is a trigger of, and the fields its owner changed. */
    plugin: row.pluginId ? ((await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(eq(plugins.id, row.pluginId)))[0] ?? null) : null,
    overridden,
    agentId,
    name,
    kind,
    enabled,
    instructions,
    concurrency,
    rateCap,
    config,
    ...(nextFireAt ? { nextFireAt } : {}),
    // Who its Jobs are, so who gets their approval requests first: its owner, whoever edits it (`ownershipAfter`). A chat's or
    // a button's are whoever starts them, so none is named.
    ...(kind === "manual" ? {} : { owner: await ownerOf(context, row) }),
    // A chat or a button is never held: nothing starts it but a person.
    ...(kind === "manual" ? {} : await holdView(db, row)),
    // A schedule kept on the workspace's model key: its Jobs never use its owner's subscription.
    ...(kind === "schedule" ? { workspaceKey: row.workspaceKey } : {}),
    // Someone other than its owner changed it last: who, and when.
    ...(kind !== "manual" && row.changedBy && row.changedBy !== row.ownerId ? { changedBy: await changedByOf(db, row) } : {}),
    // A budget holds its new Jobs now, read at use (`triggerHold`): its list row says it waits for a budget.
    waitingForBudget: !!(await triggerHold(db, { id: row.id, name: row.name, agentId: row.agentId })),
    lastFires: fires.map((f) => ({
      scheduledFor: f.scheduledFor,
      status: f.status,
      ...(f.runId && open.has(f.runId) ? { runId: f.runId } : {}),
      ...(f.message ? { message: f.message } : {}),
    })),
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
      ...(f.runId && open.has(f.runId) ? { runId: f.runId } : {}),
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
  {
    instructions = false,
    fields,
    items,
    owned = {},
  }: { instructions?: boolean; fields?: number; items?: number; owned?: ReturnType<typeof ownershipChanges> } = {},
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
      ...(items === undefined ? {} : { items }),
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
    checkInstructions(input.config, input.instructions);
    const now = (context.now ?? (() => new Date()))();
    const { agentId, name, instructions, concurrency, rateCap, config } = input;
    const row = await context.db.transaction(async (tx) => {
      // A plugin's trigger names its plugin: held before the agent, as the plugin's update and removal take them.
      if (context.pluginElement) await tx.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, context.pluginElement.pluginId)).for("key share");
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
          ...scheduleColumns(config, null, true, now),
          // Made as a plugin's element: these are the plugin's values, and a later change of one is an override.
          ...(context.pluginElement
            ? {
                pluginId: context.pluginElement.pluginId,
                pluginComponent: context.pluginElement.component,
                upstream: { name, instructions, concurrency, rateCap, config },
              }
            : {}),
        })
        .returning();
      await recordTrigger(tx, context, "trigger.created", created!, { instructions: config.kind === "manual" && instructions !== "" });
      return created!;
    });
    return view(context, row);
  });

/** How many a person was shown waiting before they answered: when more wait now, their answer is refused and changes nothing. */
const Expected = z.number().int().min(0);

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
      expected: Expected.optional().describe("Leave it out: how many waiting items a person was told this change drops."),
      ...Ownership,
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
      const enabled = input.enabled ?? previous.enabled;
      const drops = dropsWaiting(previous, config, enabled);
      if (drops) refuseDropOnPersonsHold(context, previous);
      if (input.expected !== undefined) await refuseMoreWaiting(tx, previous, input.expected);
      // The run a schedule on hold missed is no item to count: an edit that skips it is refused unless the person was told of it.
      if (input.expected === 0 && drops && enabled && previous.kind === "schedule" && previous.heldAt && previous.nextFireAt && previous.nextFireAt <= now)
        throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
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
      const [updated] = await tx
        .update(triggersTable)
        .set({
          name: input.name ?? previous.name,
          instructions: input.instructions ?? previous.instructions,
          concurrency: input.concurrency ?? previous.concurrency,
          rateCap: input.rateCap ?? previous.rateCap,
          enabled,
          config,
          // A plugin's trigger: what now differs from the plugin's values is the owner's override; on or off is their setting.
          overridden: overriddenAfter("trigger", previous, {
            name: input.name,
            instructions: input.instructions,
            concurrency: input.concurrency,
            rateCap: input.rateCap,
            config: input.config,
          }),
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
        fields: Object.keys(input).filter((k) => k !== "id" && k !== "expected" && input[k as keyof typeof input] !== undefined).length,
        owned: ownershipChanges(previous, owned),
      });
      return updated!;
    });
    return view(context, row);
  });

/** What waits on a trigger to start its Jobs: its items, or its table changes. */
function waitingOn(row: Pick<Row, "id" | "kind">) {
  const table = takesItems(row.kind) ? pollItems : eventFires;
  return { table, where: and(eq(table.triggerId, row.id), eq(table.status, "deferred")) };
}

async function countWaiting(db: Db | Tx, row: Pick<Row, "id" | "kind">): Promise<number> {
  const { table, where } = waitingOn(row);
  const [waiting] = await db.select({ n: count() }).from(table).where(where);
  return waiting!.n;
}

/** Refuses an answer about fewer than wait now, the trigger locked. */
async function refuseMoreWaiting(tx: Tx, row: Pick<Row, "id" | "kind">, expected: number) {
  if ((await countWaiting(tx, row)) > expected) throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
}

/**
 * How many of the items that wait on a trigger on hold a proposed change (its `triggers.update` input), or its deletion
 * (`change` null), would drop now, for the proposal's card. A table change that still watches what waits drops none of it.
 */
export async function wouldDrop(
  db: Db,
  workspaceId: string,
  id: string,
  change: { enabled?: boolean | undefined; config?: TriggerConfig | undefined } | null,
): Promise<number> {
  const [row] = await db
    .select()
    .from(triggersTable)
    .where(and(eq(triggersTable.id, id), inWorkspace(db, workspaceId)));
  if (!row?.heldAt || !row.enabled) return 0;
  const { enabled = true, config = row.config } = change ?? { enabled: false };
  if (!dropsWaiting(row, config, enabled)) return 0;
  if (!enabled || config.kind !== "primitive") return countWaiting(db, row);
  const waiting = await db
    .select({ tableId: events.tableId, operation: events.operation, changedFieldIds: events.changedFieldIds })
    .from(eventFires)
    .innerJoin(events, eq(events.id, eventFires.eventId))
    .where(waitingOn(row).where);
  return waiting.filter((event) => !watches(config, event)).length;
}

/** What waited on a trigger on hold says once a person dropped it: it starts no Job. */
const DROPPED_ON_HOLD = stored("triggers.droppedOnHold");

/** The trigger, locked against a tick's claims and an edit; a webhook's delivery (`FOR KEY SHARE`) doesn't wait for it. */
async function lockForHold(tx: Tx, workspaceId: string, id: string): Promise<Row> {
  const [row] = await tx
    .select()
    .from(triggersTable)
    .where(and(eq(triggersTable.id, id), inWorkspace(tx, workspaceId)))
    .for("no key update");
  if (!row) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return row;
}

/**
 * Puts a trigger on hold, or releases it: it goes on listening, and what arrives waits (`Scheduler.room`) until the tick after its
 * release. Neither is an edit: its owner, who changed it last and `updatedAt` stay, as a Job that fails in passing hands its item
 * back only to a trigger not edited since (`retryPollItem`). One already so is left as it is, but for a person's hold over its
 * agent's own, which becomes theirs. An agent acting unasked releases only a hold it set itself (`refuseOnPersonsHold`).
 */
async function setHold(context: InitialContext & Admitted, id: string, hold: boolean, expected?: number) {
  const row = await context.db.transaction(async (tx) => {
    const current = await lockForHold(tx, context.access.workspaceId, id);
    if (hold && current.kind === "manual") throw new ORPCError("BAD_REQUEST", message("triggers.cantHold"));
    if (hold && !current.enabled) throw new ORPCError("BAD_REQUEST", message("triggers.offNotHeld"));
    const unasked = !!context.job && !context.approvedBy;
    if (!!current.heldAt === hold && !(hold && current.heldByAgent && !unasked)) return current;
    if (!hold) refuseOnPersonsHold(context, current);
    if (expected !== undefined) await refuseMoreWaiting(tx, current, expected);
    const now = (context.now ?? (() => new Date()))();
    const [updated] = await tx
      .update(triggersTable)
      .set(hold ? { heldAt: current.heldAt ?? now, heldBy: personOfCall(context), heldByAgent: unasked } : { heldAt: null, heldBy: null, heldByAgent: false })
      .where(eq(triggersTable.id, current.id))
      .returning();
    // No tick visits it from now on: what waits names no budget.
    if (hold) await markWaiting(tx, updated!, undefined);
    await recordTrigger(tx, context, hold ? "trigger.held" : "trigger.released", updated!);
    return updated!;
  });
  return view(context, row);
}

const hold = memberProcedure.input(z.object({ id: z.string() })).handler(({ input, context }) => setHold(context, input.id, true));

const release = memberProcedure
  .input(z.object({ id: z.string(), expected: Expected.optional().describe("Leave it out: how many a person's dialog showed waiting.") }))
  .handler(({ input, context }) => setHold(context, input.id, false, input.expected));

/** Drops what waits on a trigger on hold, once no more waits than the person was shown: it starts no Job, and the trigger stays on hold. A person's act only. */
const dropWaiting = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string(), expected: Expected }))
  .handler(async ({ input, context }) => {
    const items = await context.db.transaction(async (tx) => {
      const row = await lockForHold(tx, context.access.workspaceId, input.id);
      // Released meanwhile, what waits is starting: a drop meant for a hold takes none of it.
      if (!row.heldAt) throw new ORPCError("CONFLICT", message("triggers.notHeld"));
      const { table, where } = waitingOn(row);
      await lockFires(tx, takesItems(row.kind) ? { items: where } : { fires: where }, "no key update");
      const dropped = await tx.update(table).set({ status: "stopped", message: DROPPED_ON_HOLD }).where(where).returning({ id: table.id });
      // Counted as dropped, as a delivery is stored without waiting for the trigger's lock: thrown, none is.
      if (dropped.length > input.expected) throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
      if (dropped.length) await recordTrigger(tx, context, "trigger.dropped", row, { items: dropped.length });
      return dropped.length;
    });
    return { items };
  });

const remove = memberProcedure
  .input(z.object({ id: z.string(), expected: Expected.optional().describe("Leave it out: how many a person's dialog showed waiting.") }))
  .handler(async ({ input, context }) => {
    const row = await find(context.db, context.access.workspaceId, input.id);
    await refuseOwnDelete(context.db, row.pluginId);
    // Its budget goes on holding its Jobs until its period ends, and its limit per Job stays theirs (`deleteTriggers`).
    await context.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(triggersTable).where(eq(triggersTable.id, row.id)).for("update");
      if (locked) refuseDropOnPersonsHold(context, locked);
      if (locked && input.expected !== undefined) await refuseMoreWaiting(tx, locked, input.expected);
      // What this call deleted: a concurrent delete or rename isn't recorded as this one's.
      const [gone] = await deleteTriggers(tx, context.access.workspaceId, [input.id]);
      if (gone) await recordTrigger(tx, context, "trigger.deleted", { ...row, name: gone.name });
    });
  });

const list = memberProcedure.input(z.object({ agentId: z.string() })).handler(async ({ input, context }) => {
  await requireAgent(context.db, context.access.workspaceId, input.agentId);
  const rows = await context.db
    .select()
    .from(triggersTable)
    .where(eq(triggersTable.agentId, input.agentId))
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
  .input(
    z.union([
      z.object({ id: z.string(), preset: z.enum(WEBHOOK_SIGNATURES), secret: z.string().trim().min(1).max(500) }),
      z.object({ id: z.string(), preset: z.null() }),
    ]),
  )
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
 * are on other people's pages than `personId`'s. Never which pages: a person's page is theirs alone.
 */
export async function triggerForms(db: Db | Tx, workspaceId: string, triggerId: string, personId: string | null) {
  const owners = await db
    .select({ ownerId: widgets.ownerId })
    .from(widgets)
    .innerJoin(pages, eq(pages.id, widgets.pageId))
    .where(and(eq(widgets.triggerId, triggerId), eq(pages.workspaceId, workspaceId)));
  return { forms: owners.length, others: owners.filter((o) => o.ownerId !== personId).length };
}

/** What deleting the trigger takes with it, for its confirmation. */
const forms = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  await find(context.db, context.access.workspaceId, input.id);
  return triggerForms(context.db, context.access.workspaceId, input.id, context.actorId);
});

export const triggers = {
  create,
  update,
  delete: remove,
  list,
  get,
  replaceUrl,
  setSignature,
  forms,
  hold,
  release,
  dropWaiting,
};
