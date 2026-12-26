import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  eventFires,
  fields,
  plugins,
  pollItems,
  polls,
  tables,
  triggerFires,
  TRIGGER_ACCESS,
  triggers as triggersTable,
  WEBHOOK_SIGNATURES,
} from "../db/schema.ts";
import { triggerHold } from "../spending/holds.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { lockAgents, lockFires } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { message, stored } from "../messages/index.ts";
import { managerProcedure, memberProcedure, notJob, type Admitted, type InitialContext } from "../rpc/context.ts";
import { readableIds } from "../workspace/access.ts";
import { recordingReads, TRIGGERS } from "../workspace/private-reads.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblem } from "../tools/pollable.ts";
import { cronProblem, nextFireAfter } from "../workflows/schedule.ts";
import { overriddenAfter, refuseOwnDelete, sameValue } from "../plugins/overrides.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { AuditAction } from "../audit/model.ts";
import { pages, user, widgets, workspaces } from "../db/schema.ts";
import { authorize } from "../workspace/authorize.ts";
import { closedTriggers, openAgent, openTrigger, recordedName, type TriggerReader, triggerReader } from "./access.ts";
import { dropsOf, dropsUnnamed, endedPolls } from "./drops.ts";
import { canonicalJson, Concurrency, configChecked, JOB, needsPrimitive, RateCap, TriggerConfig, TriggerFields } from "./model.ts";
import {
  AccountsShown,
  holdsPrivate,
  isChat,
  openedNow,
  openedTo,
  privatePolled,
  privateUse,
  privateUseAfter,
  sharedUse,
  unopenedUse,
  usesPrivate,
} from "./private-use.ts";
import { replaceWebhookSecret } from "./webhooks.ts";
import { signingSecretAad } from "./signatures.ts";
import { ownershipAfter, ownershipChanges, personOfCall } from "../runners/grants.ts";

/** The workspace's triggers: a trigger is its agent's. */
const inWorkspace = (db: Db | Tx, workspaceId: string) =>
  inArray(triggersTable.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId)));

type Row = typeof triggersTable.$inferSelect;
type Times = Pick<Row, "nextFireAt" | "lastCheckedAt" | "pollCursor">;

/** The trigger's agent, open to `reader` (`openAgent`). */
export async function requireAgent(db: Db | Tx, workspaceId: string, agentId: string, reader: TriggerReader) {
  const [row] = await db
    .select({ id: agents.id, workspaceId: agents.workspaceId, bundles: agents.bundles, dataTables: tableScope })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), openAgent({ ...reader, db })));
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

type Caller = { db: Db | Tx } & Pick<InitialContext, "job"> & Pick<Admitted, "actorId">;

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
async function pollView(context: Caller, row: Row) {
  const { db } = context;
  const triggerId = row.id;
  const latest = await db.select().from(polls).where(eq(polls.triggerId, triggerId)).orderBy(desc(polls.at), desc(polls.id)).limit(5);
  const items = await db
    .select({ itemId: pollItems.itemId, firstSeen: pollItems.firstSeen, status: pollItems.status, runId: pollItems.runId, message: pollItems.message })
    .from(pollItems)
    // One left from when the trigger was private is told to nobody (`leavePrivatePeriod`), though the poll that found it goes on.
    .where(and(eq(pollItems.triggerId, triggerId), or(ne(pollItems.status, "baseline"), isNull(pollItems.contentRemovedAt))))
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
async function deliveryView(context: Caller, row: Row) {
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
    // One left from when the trigger was private keeps only its key, for its sender's repeats (`leavePrivatePeriod`).
    .where(and(eq(pollItems.triggerId, row.id), ne(pollItems.status, "baseline")))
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
async function changedByOf(db: Db | Tx, row: Row) {
  const [found] = await db.select({ name: user.name }).from(user).where(eq(user.id, row.changedBy!));
  return found ? { name: found.name, at: row.updatedAt } : null;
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
  const uses = await privateUse(db, row);
  const reader = { ownerId: context.actorId, job: context.job };
  const [shared, without] = [sharedUse(reader, row, uses), unopenedUse(reader, row, uses)];
  const drops = context.job ? null : await dropsOf(db, row, context.actorId);
  return {
    id,
    /** The plugin it is a trigger of, and the fields its owner changed. */
    plugin: row.pluginId ? ((await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(eq(plugins.id, row.pluginId)))[0] ?? null) : null,
    overridden,
    agentId,
    name,
    kind,
    enabled,
    // Whose it is to see: its owner's alone, or everyone's here (`openTrigger`).
    ...({ access: row.access } as { access?: Row["access"] }),
    // To its owner: that people here can change what it reads with their account.
    ...(shared ? { information: shared } : {}),
    // To its owner: the tools it runs without their account on until they allow it (`allowAccount`).
    ...(without.length ? { withoutAccount: without } : {}),
    // What opening it, or taking it over, drops: never to a Job.
    ...(drops ? { drops } : {}),
    instructions,
    concurrency,
    rateCap,
    config,
    ...(nextFireAt ? { nextFireAt } : {}),
    // Who its Jobs are, so who gets their approval requests first: its owner, whoever edits it (`ownershipAfter`). A chat's or
    // a button's are whoever starts them, so none is named, but where its agent has a private account: only its owner says who may open a button.
    ...(kind === "manual" && !uses.any && !(isChat(config) && (await holdsPrivate(db, agentId))) ? {} : { owner: await ownerOf(context, row) }),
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
    // A poll trigger's latest polls: what each found, and what each new item did.
    lastPolls: row.kind === "poll" ? await pollView(context, row) : [],
    // A webhook trigger's URL: when it was made (never the URL: it is shown once), and its latest deliveries.
    // Its signature check: the preset only, never the secret.
    ...(row.kind === "webhook"
      ? { webhookUrlAt: row.webhookUrlAt, webhookSignature: row.webhookSignature, lastDeliveries: await deliveryView(context, row) }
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

/** The views of the triggers `read` gives. For a Job, that its conversation read its person's private ones is kept with it (`recordingReads`). */
const told = (context: Caller & { db: Db }, read: (db: Db | Tx) => Promise<Row[]>) =>
  recordingReads(context, async (db) => {
    const rows = await read(db);
    const value = await Promise.all(rows.map((row) => view({ ...context, db }, row)));
    return { value, from: rows.some((r) => r.access === "private") ? [TRIGGERS] : [] };
  });

/**
 * A trigger's Audit row, in its change's transaction: its agent, name (`recordedName`: never a private one's) and kind, never its
 * config or instructions, only that a manual trigger's `instructions` changed; and, as it is made or changed, who it is open to (`status`).
 */
export async function recordTrigger(
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: Extract<AuditAction, `trigger.${string}`>,
  row: Pick<Row, "id" | "agentId" | "name" | "kind" | "access">,
  {
    instructions = false,
    fields,
    owned = {},
    access,
  }: { instructions?: boolean; fields?: number; owned?: ReturnType<typeof ownershipChanges>; access?: Row["access"] } = {},
) {
  await recordAudit(tx, {
    ...calledBy(context),
    action,
    resource: { type: "trigger", id: row.id },
    details: {
      agentId: row.agentId,
      triggerName: recordedName(row),
      triggerKind: row.kind,
      ...(instructions ? { instructions: "changed" as const } : {}),
      ...(fields === undefined ? {} : { fields }),
      ...(access ? { status: access } : {}),
      ...owned,
    },
  });
}

/** Whether the caller manages the workspace themselves: a Job never does. */
export const managing = ({ access, job }: Pick<Admitted, "access"> & { job?: unknown }) => !job && (access.role === "owner" || access.role === "manager");

/** The trigger, open to the caller (`openTrigger`), or one a manager may delete (`toDelete`). */
async function find(context: { db: Db | Tx } & Pick<InitialContext, "job" | "approvedBy"> & Admitted, id: string, toDelete = false) {
  const { db } = context;
  const [row] = await db
    .select()
    .from(triggersTable)
    .where(
      and(
        eq(triggersTable.id, id),
        inWorkspace(db, context.access.workspaceId),
        toDelete && managing(context) ? undefined : openTrigger(triggerReader(context)),
      ),
    );
  if (!row) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return row;
}

/** Who may open it: only its owner says otherwise, in their own name (`privateUseAfter`). */
const Access = z
  .enum(TRIGGER_ACCESS)
  .optional()
  .describe("private: only its owner sees, runs or edits it, and its Jobs are theirs alone. workspace: everyone in the workspace. Only its owner changes it");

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
  .input(TriggerFields.extend({ agentId: z.string(), access: Access, accounts: AccountsShown.optional(), workspaceKey: Ownership.workspaceKey }))
  .handler(async ({ input, context }) => {
    const agent = await requireAgent(context.db, context.access.workspaceId, input.agentId, triggerReader(context));
    await checkConfig(context.db, agent, input.config);
    checkInstructions(input.config, input.instructions);
    const now = (context.now ?? (() => new Date()))();
    const { agentId, name, instructions, concurrency, rateCap, config } = input;
    const row = await context.db.transaction(async (tx) => {
      // A plugin's trigger names its plugin: held before the agent, as the plugin's update and removal take them.
      if (context.pluginElement) await tx.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, context.pluginElement.pluginId)).for("key share");
      // Its agent held as it is, whose access decides the trigger's (`setAccess` takes it too): made private since, it takes nobody else's.
      await lockAgents(tx, eq(agents.id, agentId), "share");
      await requireAgent(tx, context.access.workspaceId, agentId, triggerReader(context));
      // Its maker's (a Job's: its item's approver), on the workspace's key when no person approved it.
      const { ownerId, workspaceKey } = await ownershipAfter(tx, context, null, { workspaceKey: input.workspaceKey });
      const person = personOfCall(context);
      const use = await privateUseAfter(tx, null, { agentId, config, ownerId, person, asked: input.access, shown: context.approvedAccounts ?? input.accounts });
      const [created] = await tx
        .insert(triggersTable)
        .values({
          id: newId("trigger"),
          ownerId,
          workspaceKey,
          changedBy: person ?? context.actorId,
          agentId,
          kind: config.kind,
          ...use,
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
      await recordTrigger(tx, context, "trigger.created", created!, {
        instructions: config.kind === "manual" && instructions !== "",
        ...(created!.access === "private" ? { access: created!.access } : {}),
      });
      return created!;
    });
    return view(context, row);
  });

/** Refuses the items a poll of the trigger, held locked, found waiting under another source or account. */
async function dropWaiting(tx: Tx, triggerId: string): Promise<void> {
  const waiting = and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred"));
  // By id first, as every path that locks several takes them (`lockFires`).
  await lockFires(tx, { items: waiting }, "no key update");
  await tx
    .update(pollItems)
    .set({ status: "refused", message: stored("engine.fire.changed") })
    .where(waiting);
}

/**
 * As a private trigger, held locked (`for update`), is opened to the workspace or to a new owner: what it took so far goes, whoever reads
 * it next. Its polls, but one under way, whose result is then the workspace's; and all of its items but what tells one seen before from a new one (its
 * id, and when: `{{lastPoll}}`), so that none starts a Job. Every path that records one holds the trigger too, so none comes in between.
 */
async function leavePrivatePeriod(tx: Tx, triggerId: string, now: Date): Promise<void> {
  const items = eq(pollItems.triggerId, triggerId);
  await lockFires(tx, { items }, "no key update");
  await tx.update(pollItems).set({ status: "baseline", content: "", message: null, heldBy: null, contentRemovedAt: now }).where(items);
  await tx.delete(polls).where(endedPolls(triggerId));
}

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
      access: Access,
      // Those the page showed: a page's, never a Job's, whose tools leave it out (`platform/tools.ts`).
      accounts: AccountsShown.optional(),
      ...Ownership,
    }),
  )
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const { row, moves } = await context.db.transaction(async (tx) => {
      const seen = and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId), openTrigger({ ...triggerReader(context), db: tx }));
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
      const turnsOff = previous.enabled && input.enabled === false && canonicalJson(config) === canonicalJson(previous.config);
      if (configChecked(config, input.enabled ?? previous.enabled, turnsOff))
        await checkConfig(tx, await requireAgent(tx, context.access.workspaceId, previous.agentId, triggerReader(context)), config);
      checkInstructions(config, input.instructions ?? previous.instructions);
      const enabled = input.enabled ?? previous.enabled;
      // Whoever saves it, it stays its owner's, but for the explicit acts (`ownershipAfter`).
      const owned = await ownershipAfter(tx, context, previous, { takeOver: input.takeOver, workspaceKey: input.workspaceKey });
      const use = await privateUseAfter(tx, previous, {
        agentId: previous.agentId,
        config,
        ownerId: owned.ownerId,
        person: personOfCall(context),
        asked: input.access,
        shown: context.approvedAccounts ?? input.accounts,
      });
      const { access } = use;
      const opens = previous.access === "private" && access === "workspace";
      // An approved item drops no kind its card didn't name, whatever the count.
      if (context.job && (opens || owned.ownerId !== previous.ownerId) && dropsUnnamed(await dropsOf(tx, previous, owned.ownerId), context.approvedDropKinds))
        throw new ORPCError("CONFLICT", message("triggers.dropsUnnamed"));
      // A poll of a private account starts from the present once whose it reads changes, or it reads it again, as one that reads something else.
      const polled = await privatePolled(tx, config);
      const pollTaken =
        polled !== null &&
        (owned.ownerId !== previous.ownerId || (await openedTo(tx, previous, polled)) !== (await openedTo(tx, { ownerId: owned.ownerId, ...use }, polled)));
      if (opens || (previous.access === "private" && owned.ownerId !== previous.ownerId)) {
        await leavePrivatePeriod(tx, previous.id, now);
      } else if (pollTaken || rebaselines(previous, config, enabled)) {
        // Items a poll found waiting under the trigger's old source are never told under the new one.
        await dropWaiting(tx, previous.id);
      }
      const [updated] = await tx
        .update(triggersTable)
        .set({
          name: input.name ?? previous.name,
          instructions: input.instructions ?? previous.instructions,
          concurrency: input.concurrency ?? previous.concurrency,
          rateCap: input.rateCap ?? previous.rateCap,
          enabled,
          ...use,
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
          ...(pollTaken ? { pollCursor: null, lastCheckedAt: null } : {}),
          ...owned,
          changedBy: personOfCall(context) ?? context.actorId,
          updatedAt: now,
        })
        .where(eq(triggersTable.id, input.id))
        .returning();
      // How many settings the call gave, never their values.
      await recordTrigger(tx, context, "trigger.updated", updated!, {
        instructions: config.kind === "manual" && updated!.instructions !== previous.instructions,
        fields: Object.keys(input).filter((k) => k !== "id" && k !== "accounts" && input[k as keyof typeof input] !== undefined).length,
        owned: ownershipChanges(previous, owned),
        ...(access === previous.access ? {} : { access }),
      });
      // What its plugin's update left to decide of it ends as who may open it changes: a private trigger is in nobody's Approval.
      const moves = access !== previous.access;
      if (moves) await forgetConflicts(tx, [previous.id]);
      return { row: updated!, moves };
    });
    if (moves) context.engine.questionChanged(context.access.workspaceId);
    return (await told(context, () => Promise.resolve([row])))[0]!;
  });

/**
 * Opens the trigger's private use in its owner's name, for the `accounts` their page showed and no other, whatever it was for before: its Jobs then
 * use those, and who sees it stays as it was. A person's own act on their own trigger, never a Job's.
 */
const allowAccount = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string(), accounts: AccountsShown.default([]) }))
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const row = await context.db.transaction(async (tx) => {
      const seen = and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId), openTrigger({ ...triggerReader(context), db: tx }));
      const [previous] = await tx.select().from(triggersTable).where(seen).for("update");
      if (!previous) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
      if (previous.ownerId !== context.actorId || !(await usesPrivate(tx, previous.agentId, previous.config)))
        throw new ORPCError("FORBIDDEN", message("triggers.ownAccount"));
      const use = await openedNow(tx, previous.agentId, previous.config, context.actorId, input.accounts);
      // As in `update`: a poll that didn't read their account does from the present.
      const polled = await privatePolled(tx, previous.config);
      const polls = polled !== null && (await openedTo(tx, previous, polled)) !== (await openedTo(tx, { ownerId: previous.ownerId, ...use }, polled));
      if (polls) await dropWaiting(tx, previous.id);
      const [updated] = await tx
        .update(triggersTable)
        .set({
          ...use,
          changedBy: context.actorId,
          updatedAt: now,
          ...(polls ? { pollCursor: null, lastCheckedAt: null } : {}),
        })
        .where(eq(triggersTable.id, previous.id))
        .returning();
      await recordTrigger(tx, context, "trigger.updated", updated!);
      return updated!;
    });
    return view(context, row);
  });

const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  // Its owner's, or a manager's, who may delete one they can't read.
  const row = await find(context, input.id, true);
  await refuseOwnDelete(context.db, row.pluginId);
  // Its budget goes on holding its Jobs until its period ends, and its limit per Job stays theirs (`deleteTriggers`).
  await context.db.transaction(async (tx) => {
    // What this call deleted: a concurrent delete or rename isn't recorded as this one's.
    const [gone] = await deleteTriggers(tx, context.access.workspaceId, [input.id]);
    if (gone) await recordTrigger(tx, context, "trigger.deleted", { ...row, ...gone });
  });
});

const list = memberProcedure.input(z.object({ agentId: z.string() })).handler(async ({ input, context }) => {
  await requireAgent(context.db, context.access.workspaceId, input.agentId, triggerReader(context));
  return told(context, (db) =>
    db
      .select()
      .from(triggersTable)
      .where(and(eq(triggersTable.agentId, input.agentId), openTrigger({ ...triggerReader(context), db })))
      .orderBy(asc(triggersTable.createdAt), asc(triggersTable.id)),
  );
});

const get = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  return (await told(context, async (db) => [await find({ ...context, db }, input.id)]))[0]!;
});

/**
 * To who manages the workspace, the triggers they can't open, other people's private ones, but those of an agent they can't open either (`agents.closed`): that each is there, on which agent, and
 * whose (`owner` null once they may no longer open the workspace). What it costs is in `spending.month`, by its id; they may delete it. Never a Job's read.
 */
const closed = managerProcedure.use(notJob).handler(async ({ context }) => {
  const { db, access } = context;
  const ids = [...(await closedTriggers(triggerReader(context), access.workspaceId))];
  if (!ids.length) return [];
  const onOpen = inArray(
    triggersTable.agentId,
    db
      .select({ id: agents.id })
      .from(agents)
      .where(openAgent(triggerReader(context))),
  );
  const rows = await db
    .select()
    .from(triggersTable)
    .where(and(inArray(triggersTable.id, ids), onOpen))
    .orderBy(asc(triggersTable.createdAt), asc(triggersTable.id));
  return Promise.all(rows.map(async (row) => ({ id: row.id, agentId: row.agentId, owner: await ownerOf(context, row) })));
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
        .where(and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId), openTrigger({ ...triggerReader(context), db: tx })))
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
        .where(and(eq(triggersTable.id, input.id), inWorkspace(tx, context.access.workspaceId), openTrigger({ ...triggerReader(context), db: tx })))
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
  await find(context, input.id, true);
  return triggerForms(context.db, context.access.workspaceId, input.id, context.actorId);
});

export const triggers = { create, update, allowAccount, delete: remove, list, get, closed, replaceUrl, setSignature, forms };
