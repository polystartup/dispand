import { byList, isRestricted, openToAllAt, ownersAlone } from "../access/kinds.ts";
import { accessible } from "../access/check.ts";
import { hasLevel, withLevel } from "../access/items.ts";
import { opensFrom } from "../access/settings.ts";
import { ORPCError } from "@orpc/server";
import { findAssistant, stemChange } from "../agents/builtin.ts";
import { retireAccessHeld } from "../spending/items.ts";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { refuseChange, refuseNaming, shownConfig, shownDoneWhen, triggerTables } from "../data/managers-only.ts";
import { hiddenTables, inScope, type TableCaller, type TableMark, tableCaller, tableMark } from "../data/table-access.ts";
import {
  agents,
  eventFires,
  events,
  fields,
  harnesses,
  runners,
  plugins,
  pollItems,
  polls,
  subscriptionEnrollments,
  tables,
  tools,
  type AccessLevel,
  TRIGGER_ACCESS,
  type TriggerAccess,
  triggers as triggersTable,
  WEBHOOK_SIGNATURES,
  type Permission,
} from "../db/schema.ts";
import { deleteTriggers } from "../spending/kept.ts";
import { webhookEvent } from "../engine/job-def.ts";
import { lockAgents, lockFires, lockTriggers } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { type Message, message, type MessageKey, say, stored } from "../messages/index.ts";
import { type Admitted, allowed, type InitialContext, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { readableIds } from "../workspace/access.ts";
import { recordingReads, TRIGGERS } from "../workspace/private-reads.ts";
import { tableScope } from "../platform/rights.ts";
import { pollProblem } from "../tools/pollable.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInOf } from "../tools/catalog.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import { fillLastPoll, itemsOf, nextToken, pollCaller } from "../tools/poll.ts";
import { cronProblem, nextFireAfter } from "../workflows/schedule.ts";
import { builtPowers } from "../pages/built.ts";
import { holdPlugin, recordCreated } from "../plugins/created.ts";
import { overriddenAfter, refuseOwnDelete, sameValue } from "../plugins/overrides.ts";
import { forgetConflicts } from "../plugins/conflicts.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { AuditAction } from "../audit/model.ts";
import { pages, user, widgets, workspaces } from "../db/schema.ts";
import { authorize } from "../workspace/authorize.ts";
import {
  canonicalJson,
  Concurrency,
  configChecked,
  DoneWhen,
  filterFieldsOf,
  JOB,
  leavesOut,
  needsPrimitive,
  PollConfig,
  RateCap,
  standardKey,
  startsByItself,
  takesItems,
  TriggerConfig,
  TriggerFields,
  triesOf,
  webhookEvents,
} from "./model.ts";
import { clearList, dropTakeWaiting, priorityProblem, takes, takeWaiting } from "../engine/take-next.ts";
import { closedTriggers, openAgent, openTrigger, recordedName, type TriggerReader, triggerReader } from "./access.ts";
import { dropsOf, dropsUnnamed, endedPolls } from "./drops.ts";
import { latestEvents, pastTablesOf, viewReads } from "./view-reads.ts";
import {
  AccountsShown,
  dropLists,
  isChat,
  openedNow,
  openedTo,
  privateHeld,
  privatePolled,
  privateUse,
  privateUseAfter,
  sharedUse,
  unopenedUse,
  usesPrivate,
} from "./private-use.ts";
import { doneWhenProblem } from "../engine/done-when.ts";
import { decidesForSome, handsOver } from "../engine/check-decider.ts";
import type { Out } from "../engine/views.ts";
import { githubRepository } from "../git/check-token.ts";
import { watches } from "../engine/watch.ts";
import { filtersRelisted } from "../engine/source-waits.ts";
import { markWaiting } from "../spending/waits.ts";
import { replaceWebhookSecret, replayHeld } from "./webhooks.ts";
import { queryProblem } from "../data/query.ts";
import { fieldSchemas } from "../data/rows.ts";
import { signingSecretAad } from "./signatures.ts";
import { checkWaiting } from "../imports/held.ts";
import { ownershipAfter, ownershipChanges, personOfCall, personalOnly } from "../runners/grants.ts";
import { liveEnrollments } from "../runners/enrollments.ts";
import { runnerTakesSteering } from "../engine/steering.ts";

/** The workspace's triggers: a trigger is its agent's. */
const inWorkspace = (db: Db | Tx, workspaceId: string) =>
  inArray(triggersTable.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.workspaceId, workspaceId)));

type Row = typeof triggersTable.$inferSelect;
/** The secret a webhook trigger's sender signs with, as a person types it. */
export const SigningSecret = z.string().trim().min(1).max(500);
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
 * workspace the agent may change, or every Job would fail it; a check command only for an agent on a runner, whose Job
 * leaves a run folder there.
 */
async function checkDoneWhen(db: Db | Tx, agent: Awaited<ReturnType<typeof requireAgent>>, config: TriggerConfig, check: DoneWhen) {
  if (config.kind === "manual" && config.placement === "chat") throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenChat"));
  if (check.passes) {
    const [harness] = await db
      .select({ runnerId: harnesses.runnerId })
      .from(agents)
      .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
      .where(eq(agents.id, agent.id));
    if (!harness?.runnerId) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenRunner"));
    // A publication is recorded for a GitHub repository's owner/name only (`git/publish.ts`): any other would never have one to check.
    if (check.passes.published && !githubRepository(check.passes.repository)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.publishedGithub"));
    // GitHub's checks are read on a GitHub repository only: any other would never be read.
    if (check.passes.github && !githubRepository(check.passes.repository)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.githubChecks"));
  }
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
      .select(tableMark)
      .from(tables)
      .where(and(eq(tables.id, check.wroteIn), eq(tables.workspaceId, agent.workspaceId)));
    if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    // One only managers open is no part of "all": the agent writes in it only named.
    if (!agent.bundles.includes("data") || !inScope(agent.dataTables, table)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenTable"));
  }
}

/**
 * A trigger's decider (`engine/check-decider.ts`), set with its check command and by whoever may set that (`checkPassesBy`): an agent
 * of the workspace everyone opens, never a private one nor the trigger's own, on a trigger that isn't private. Deciders are leaves:
 * its own triggers name none, and this trigger's agent decides for no trigger, so no two agents decide for each other. Read again at use.
 */
async function checkDecider(db: Db | Tx, trigger: { id: string | null; agentId: string; workspaceId: string; access: string }, decider: string) {
  if (ownersAlone(trigger)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.deciderPrivate"));
  if (decider === trigger.agentId) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.deciderSelf"));
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, decider), eq(agents.workspaceId, trigger.workspaceId), openToAllAt(agents.access)));
  if (!agent) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.deciderNotFound"));
  if (await handsOver(db, decider, trigger.id ?? undefined)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.deciderHandsOver"));
  if (await decidesForSome(db, trigger.agentId, trigger.id ?? undefined)) throw new ORPCError("BAD_REQUEST", message("triggers.invalid.deciderDecides"));
}

/**
 * A check command is a person's, set on the trigger's sheet: never one a Job (an approved proposal, a drafted setup) or a
 * plugin sets or changes, which would choose what proves its own work or run its own command on a runner.
 */
async function checkPassesBy(
  context: Pick<InitialContext, "db"> & Admitted & { job?: unknown; pluginRecord?: unknown },
  before: DoneWhen | null,
  after: DoneWhen | null,
) {
  // Who manages runners', as a harness's permissions are: on a plain install it runs as the runner's user, past what they set.
  // A check saved before its tries has none: read with the default it runs with, so keeping it as it was changes nothing.
  const passes = (d: DoneWhen | null) => (d?.passes ? { ...d.passes, tries: triesOf(d.passes) } : null);
  if ((context.pluginRecord || !(await managing(context, "runners"))) && canonicalJson(passes(before)) !== canonicalJson(passes(after)))
    throw new ORPCError("BAD_REQUEST", message("triggers.invalid.doneWhenByJob"));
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
  let watched: TableMark | undefined;
  const refused = await needsPrimitive(config, async (tableId) => {
    const [table] = await db
      .select({ ...tableMark, primitive: tables.primitive })
      .from(tables)
      .where(and(eq(tables.id, tableId), eq(tables.workspaceId, agent.workspaceId)));
    if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    watched = table;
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
  const priority = config.take && priorityProblem(await fieldSchemas(db, config.tableId), config.take.priorityFieldId);
  if (priority) throw new ORPCError("BAD_REQUEST", message(priority));
  // A managers-only table is read only by an agent that names it.
  if (!watched || !inScope(agent.dataTables, watched)) {
    throw new ORPCError("BAD_REQUEST", message("triggers.cantReadTable"));
  }
  const problem = tableProblem(agent.bundles, agent.dataTables, config.tableId);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
}

const tableOf = (config: TriggerConfig) => (config.kind === "primitive" ? config.tableId : null);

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

/** Whether a change gives a webhook trigger another event list. */
const relists = (previous: TriggerConfig, config: TriggerConfig) => canonicalJson(webhookEvents(previous)) !== canonicalJson(webhookEvents(config));

/** A webhook trigger's waiting deliveries that this config's event list leaves out, by id. */
async function leftWaiting(db: Db | Tx, triggerId: string, config: TriggerConfig): Promise<string[]> {
  const waiting = await db
    .select({ id: pollItems.id, content: pollItems.content })
    .from(pollItems)
    .where(and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred")));
  return waiting.filter((d) => leavesOut(config, webhookEvent(d.content))).map((d) => d.id);
}

/**
 * Whether a change loses what a trigger on hold keeps: it is turned off, a poll reads something else (`rebaselines`), a
 * webhook has another event list, or a table-change trigger or a schedule has another config, whose waiting changes or
 * missed time may no longer be its own.
 */
function dropsWaiting(previous: { config: TriggerConfig; enabled: boolean }, config: TriggerConfig, enabled: boolean): boolean {
  if (previous.enabled && !enabled) return true;
  if (config.kind === "webhook") return relists(previous.config, config);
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

/** `personsHold` of a trigger open to `reader`, for the item that proposes its change, its deletion or its release. */
export async function personsHoldOf(reader: TriggerReader, workspaceId: string, id: string): Promise<string | undefined> {
  const row = await rowOf(reader, workspaceId, id);
  return row && personsHold(row);
}

type Caller = { db: Db | Tx } & Pick<InitialContext, "job"> & Pick<Admitted, "actorId" | "access">;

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
function pollView(context: Caller, row: Row, reads: Reads) {
  // Its latest five, and its latest twenty items (`viewReads`). A Job's own items belong to no poll: they mustn't take the latest
  // ones' places. One left from when the trigger was private is told to nobody (`leavePrivatePeriod`), though the poll that found it goes on.
  const latest = reads.polls.get(row.id) ?? [];
  const items = reads.pollItems.get(row.id) ?? [];
  const open = reads.itemOpen;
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
function deliveryView(context: Caller, row: Row, reads: Reads) {
  if (context.job) return [];
  // Its latest twenty (`viewReads`), but one left from when the trigger was private, which keeps only its key, for its sender's
  // repeats (`leavePrivatePeriod`). Its size: its content is JSON until retention empties it (`removePollContent`).
  const items = reads.deliveries.get(row.id) ?? [];
  const open = reads.itemOpen;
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

/** What a webhook trigger's event list filtered, newest first; `name` null: no name. The names are the sender's text: a Job is told none. */
function filteredView(context: Caller, row: Row) {
  if (context.job) return [];
  return Object.entries(row.webhookFiltered)
    .map(([name, { count, at }]) => ({ name: name || null, count, at: new Date(at) }))
    .sort((a, b) => b.at.getTime() - a.at.getTime());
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
function changedByOf(reads: Reads, row: Row) {
  const name = reads.names.get(row.changedBy!);
  return name === undefined ? null : { name, at: row.updatedAt };
}

/** A trigger's hold, and what waits to start its Jobs (a budget's and the hour's cap's included): how many, since when the oldest. */
async function holdView(
  db: Db,
  row: Row,
  hidden: Set<string>,
  reads: Reads,
): Promise<{ heldAt: Date | null; heldBy: string | null; waiting?: number; oldestWaiting?: Date | null }> {
  const by = (row.heldBy && reads.names.get(row.heldBy)) ?? null;
  // A list's rows are its table's: to someone who can't open the table, nothing of them, not even how many wait.
  if (takes(row) && hidden.has(tableOf(row.config)!)) return { heldAt: row.heldAt, heldBy: by };
  const waiting = takes(row) ? await takeWaiting(db, row) : (reads.waiting.get(row.id) ?? { n: 0, oldest: null });
  return { heldAt: row.heldAt, heldBy: by, waiting: waiting.n, oldestWaiting: waiting.oldest };
}

/** Of `edits`, those left once Stem's triggers not their owner's alone are taken out for a caller `refuseStemTrigger` refuses: one check in all. */
async function stemEdits(context: Caller, rows: Row[], edits: Set<string>): Promise<Set<string>> {
  const shared = rows.filter((r) => edits.has(r.id) && !ownersAlone(r));
  if (!shared.length) return edits;
  const stem = await findAssistant(context.db, context.access.workspaceId);
  const onStem = shared.filter((r) => r.agentId === stem?.agentId);
  if (onStem.length && (await stemChange(context.db, context.access.workspaceId, context.actorId, onStem[0]!.agentId)))
    for (const r of onStem) edits.delete(r.id);
  return edits;
}

/**
 * `viewReads`, and what `view` reads once an agent or an owner, for all of `rows`: their views cost a few statements more
 * than one's. Read for this call only, never kept.
 */
async function readsFor(context: Caller, rows: Row[]) {
  const { db } = context;
  const reads = await viewReads(db, rows);
  const once = <A, V>(key: (a: A) => string, read: (a: A) => Promise<V>) => {
    const done = new Map<string, Promise<V>>();
    return (a: A) => done.get(key(a)) ?? done.set(key(a), read(a)).get(key(a))!;
  };
  return {
    ...reads,
    // Which of them the caller may change, read for all at once, Stem's as `refuseStemTrigger` has it.
    edits: await stemEdits(
      context,
      rows,
      await withLevel(
        triggerReader(context),
        context.access.workspaceId,
        "trigger",
        rows.map((r) => r.id),
        "edit",
      ),
    ),
    // A schedule's fires' Jobs the caller can open: the Jobs of every schedule shown, each looked up by its own fires' runs.
    scheduleOpen: await opens(context, [...reads.fires.values()].flat()),
    // A poll's items' and a webhook's deliveries' Jobs the caller can open; a Job is shown no delivery.
    itemOpen: await opens(context, [...reads.pollItems.values(), ...(context.job ? [] : reads.deliveries.values())].flat()),
    held: once(
      (agentId: string) => agentId,
      (agentId) => privateHeld(db, agentId),
    ),
    trial: once(
      (agentId: string) => agentId,
      (agentId) => trialProblem(db, agentId, context.actorId),
    ),
    owner: once(
      (row: Row) => `${row.ownerId}:${row.agentId}`,
      (row) => ownerOf(context, row),
    ),
    fields: once(
      (tableId: string) => tableId,
      (tableId) => fieldSchemas(db, tableId),
    ),
    doneWhen: once(
      (row: Row) => JSON.stringify([row.doneWhen, row.config.kind === "primitive" ? row.config.tableId : null]),
      (row) => doneWhenProblem(db, row.doneWhen!, row.config.kind === "primitive" ? row.config.tableId : null),
    ),
    ...(await tableReads(context, rows)),
  };
}

/**
 * What a trigger's view reads of tables for all of `rows`: which of their tables the caller can't open (each table is
 * decided alone, so one read of them all tells each trigger's), and a table change trigger's latest events, but of a
 * hidden table, and the Jobs they started the caller can open.
 */
async function tableReads(context: Caller, rows: Row[]) {
  const { db } = context;
  const caller = tableCaller(context);
  const hidden = await hiddenTables(db, caller, [
    ...new Set(rows.flatMap((r) => [...(takes(r) ? [tableOf(r.config)!] : []), ...triggerTables(r.config, r.doneWhen)])),
  ]);
  // A list's changes are its table's rows': to someone who can't open the table, none of them.
  const listHidden = (r: Row) => takes(r) && hidden.has(tableOf(r.config)!);
  const shown = rows.filter((r) => r.kind === "primitive" && !listHidden(r)).map((r) => r.id);
  // A trigger moved off a table keeps that table's events: each is shown only to one who may open the table it came from.
  const past = await pastTablesOf(db, shown);
  const pastHidden = await hiddenTables(db, caller, [...new Set([...past.values()].flat())]);
  const withHidden = shown.filter((id) => (past.get(id) ?? []).some((t) => pastHidden.has(t)));
  const lastEvents = await latestEvents(db, shown, [...pastHidden], withHidden);
  return { hidden, listHidden, lastEvents, eventOpen: await opens(context, [...lastEvents.values()].flat()) };
}
type Reads = Awaited<ReturnType<typeof readsFor>>;

/** No private account used. */
const NO_USE = { any: false, some: false, without: [] as string[] };

async function view(context: Caller, row: Row, given?: Reads) {
  const { db } = context;
  const reads = given ?? (await readsFor(context, [row]));
  const listHidden = reads.listHidden(row);
  const lastFires = (row.kind === "primitive" && !listHidden && reads.lastEvents.get(row.id)) || [];
  const fires = row.kind === "schedule" ? (reads.fires.get(row.id) ?? []) : [];
  // Only a schedule has fires, and only a change of a table its last events.
  const open = row.kind === "schedule" ? reads.scheduleOpen : reads.eventOpen;
  const { id, agentId, name, kind, enabled, instructions, concurrency, rateCap, config, nextFireAt, overridden } = row;
  const hidden = new Set(triggerTables(config, row.doneWhen).filter((t) => reads.hidden.has(t)));
  // A chat uses no private account, and another trigger only those of its agent's tools and the one a poll reads (`privateUse`).
  const polled = config.kind === "poll" && reads.privatePolls.has(config.toolId);
  const uses = isChat(config) || (!polled && !(await reads.held(agentId)).length) ? NO_USE : await privateUse(db, row);
  const reader = { ownerId: context.actorId, job: context.job };
  const [shared, without] = [sharedUse(reader, row, uses), unopenedUse(reader, row, uses)];
  const drops = context.job ? null : await dropsOf(db, row, context.actorId);
  // How many rows wait on a list is its table's to say (`holdView`).
  if (drops && takes(row) && hidden.has(tableOf(row.config)!)) delete drops.changes;
  const waits = reads.waits.get(id) ?? null;
  return {
    id,
    /** The plugin it is a trigger of, and the fields its owner changed. */
    plugin: row.pluginId ? ((await db.select({ id: plugins.id, name: plugins.name }).from(plugins).where(eq(plugins.id, row.pluginId)))[0] ?? null) : null,
    overridden,
    /** Whether the caller may change it: View presses it and reads it, no more. */
    edits: reads.edits.has(id),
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
    // Off until this person, who had it in the workspace it was loaded from, accepts their invitation (`imports/held.ts`).
    ...(waits === null ? {} : { waitsFor: waits }),
    instructions,
    concurrency,
    rateCap,
    config: shownConfig(config, hidden),
    ...(nextFireAt ? { nextFireAt } : {}),
    // When a person last saved it: a trial's page offers to turn it on only while it is as it was tried.
    updatedAt: row.updatedAt,
    // Who its Jobs are, so who gets their approval requests first: its owner, whoever edits it (`ownershipAfter`). A chat's or
    // a button's are whoever starts them, so none is named, but where its agent has a private account: only its owner says who may open a button.
    ...(waits !== null
      ? { owner: { name: waits, you: false } }
      : kind === "manual" && !uses.any && !(isChat(config) && (await reads.held(agentId)).length > 0)
        ? {}
        : { owner: await reads.owner(row) }),
    // A chat or a button is never held: nothing starts it but a person.
    ...(kind === "manual" ? {} : await holdView(db, row, hidden, reads)),
    // A trigger that starts by itself, kept on the workspace's model key: its Jobs never use its owner's subscription (`ownActor`).
    ...(kind === "manual" ? {} : { workspaceKey: row.workspaceKey }),
    // Someone other than its owner changed it last: who, and when.
    ...(kind !== "manual" && row.changedBy && row.changedBy !== row.ownerId ? { changedBy: changedByOf(reads, row) } : {}),
    // A budget holds its new Jobs now, read at use (`triggerHold`): its list row says it waits for a budget.
    waitingForBudget: !!reads.holds.get(row.id),
    lastFires: fires.map((f) => ({
      scheduledFor: f.scheduledFor,
      status: f.status,
      ...(f.runId && open.has(f.runId) ? { runId: f.runId } : {}),
      ...(f.message ? { message: f.message } : {}),
    })),
    // Why it can't be tried now (`trialProblem`): a schedule, a poll or a change of a table, the kinds a person may try.
    ...(kind === "schedule" || kind === "poll" || (config.kind === "primitive" && config.tableId !== JOB)
      ? { tryRefused: await reads.trial(agentId).then((key) => key && stored(key)) }
      : {}),
    // Why its conditions no longer fit its table (a field deleted or retyped since): it starts nothing until fixed.
    ...(config.kind === "primitive" && config.conditions
      ? {
          conditionProblem: await reads
            .fields(config.tableId)
            .then((f) => queryProblem({ filters: config.conditions!, sort: [] }, f))
            .then((m) => m && JSON.stringify(m)),
        }
      : {}),
    doneWhen: shownDoneWhen(row.doneWhen, config, hidden),
    // Why its check can't be read now (its table or a field deleted since): Jobs aren't checked until it is fixed.
    ...(row.doneWhen
      ? {
          doneWhenProblem: await reads.doneWhen(row),
        }
      : {}),
    // A poll trigger's latest polls: what each found, and what each new item did.
    lastPolls: row.kind === "poll" ? pollView(context, row, reads) : [],
    // A webhook trigger's URL: when it was made (never the URL: it is shown once), and its latest deliveries.
    // Its signature check: the preset only, never the secret.
    ...(row.kind === "webhook"
      ? {
          webhookUrlAt: row.webhookUrlAt,
          webhookSignature: row.webhookSignature,
          lastDeliveries: deliveryView(context, row, reads),
          webhookFiltered: filteredView(context, row),
        }
      : {}),
    // A primitive trigger's latest events: what each did.
    lastEvents: lastFires.map((f) => ({
      eventId: f.eventId,
      at: f.createdAt,
      status: f.status,
      // When its Job started: a deferred change starts it later than it was recorded.
      ...(f.runId && open.has(f.runId) ? { runId: f.runId, runStatus: f.runStatus, startedAt: f.startedAt ?? f.createdAt } : {}),
      ...(f.message ? { message: f.message } : {}),
    })),
  };
}

/** The views of the triggers `read` gives. For a Job, that its conversation read its person's private ones is kept with it (`recordingReads`). */
const told = (context: Caller & { db: Db }, read: (db: Db | Tx) => Promise<Row[]>) =>
  recordingReads(context, async (db) => {
    const rows = await read(db);
    const reads = await readsFor({ ...context, db }, rows);
    const value = await Promise.all(rows.map((row) => view({ ...context, db }, row, reads)));
    return { value, from: rows.some(isRestricted) ? [TRIGGERS] : [] };
  });

/**
 * A trigger's Audit row, in its change's transaction: its agent, name (`recordedName`: never a private one's) and kind, never its
 * config or instructions, only that a manual trigger's `instructions` changed, and how many fields agents may filter on as they are set (`filterFields`,
 * never the paths); and, as it is made or changed, who it is open to (`status`).
 */
export async function recordTrigger(
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  action: Extract<AuditAction, `trigger.${string}`>,
  row: Pick<Row, "id" | "agentId" | "name" | "kind" | "access">,
  {
    instructions = false,
    fields,
    items,
    owned = {},
    access,
    filterFields,
    reason,
  }: {
    instructions?: boolean;
    fields?: number;
    items?: number;
    owned?: ReturnType<typeof ownershipChanges>;
    access?: Row["access"];
    filterFields?: number;
    reason?: "accessLost";
  } = {},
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
      ...(items === undefined ? {} : { items }),
      ...(access ? { status: access } : {}),
      ...(filterFields === undefined ? {} : { filterFields }),
      ...(reason ? { reason } : {}),
      ...owned,
    },
  });
}

/** Whether the caller holds `permission` themselves: a Job never does. */
export const managing = async (context: Pick<InitialContext, "db"> & Pick<Admitted, "access"> & { job?: unknown }, permission: Permission) =>
  !context.job && (await allowed(context, permission));

/** The trigger, open to `reader` (`openTrigger`). */
async function rowOf(reader: TriggerReader, workspaceId: string, id: string) {
  const { db } = reader;
  const [row] = await db
    .select()
    .from(triggersTable)
    .where(and(eq(triggersTable.id, id), inWorkspace(db, workspaceId), openTrigger(reader)));
  return row;
}

/**
 * The trigger, if the caller holds `need` on it and may open its agent (`openTrigger`); to delete, Edit, and Manage of a Custom
 * one, as changing who has access takes, or whoever oversees private items, who may delete one they can't read.
 */
export async function find(
  context: { db: Db | Tx } & Pick<InitialContext, "job" | "approvedBy"> & Admitted,
  id: string,
  need: AccessLevel | "delete" = "view",
) {
  const { db } = context;
  const reader = triggerReader(context);
  const oversees = need === "delete" && (await managing(context, "oversee"));
  const level = need === "delete" ? "edit" : need;
  const [row] = await db
    .select()
    .from(triggersTable)
    .where(
      and(
        eq(triggersTable.id, id),
        inWorkspace(db, context.access.workspaceId),
        oversees ? undefined : and(openTrigger(reader), accessible("trigger", reader, level)),
      ),
    );
  const managesIt = async () => hasLevel(reader, context.access.workspaceId, { kind: "trigger", id }, "manage");
  if (!row || (need === "delete" && !oversees && byList(row) && !(await managesIt()))) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return row;
}

/**
 * `find`, for a change, Edit's: the trigger locked, and only then whether the caller may change it, or delete it (`toDelete`):
 * closed to them since, it is changed by nobody else. `mode`: `lockTriggers`'; for a hold and a release, one a webhook's delivery (`FOR KEY SHARE`) doesn't wait for.
 */
export async function holdTrigger(
  tx: Tx,
  context: Omit<Parameters<typeof find>[0], "db">,
  id: string,
  { toDelete = false, mode }: { toDelete?: boolean; mode?: "update" | "no key update" } = {},
) {
  const caller = { ...context, db: tx };
  const need = toDelete ? "delete" : "edit";
  await find(caller, id, need);
  await lockTriggers(tx, eq(triggersTable.id, id), mode);
  return find(caller, id, need);
}

/**
 * Stem's trigger not its owner's alone (its chat, its review) runs it for others: making one, changing or deleting one, or opening a Private
 * one to others takes Change workspace settings (`stemChange`). `accesses`: who opens it before the write and after.
 */
async function refuseStemTrigger(tx: Tx, context: InitialContext & Admitted, agentId: string, ...accesses: Row["access"][]) {
  if (accesses.every((access) => ownersAlone({ access }))) return;
  const refused = await stemChange(tx, context.access.workspaceId, context.approvedBy ?? context.actorId, agentId);
  if (refused) throw new ORPCError("FORBIDDEN", message(refused.key, refused.values));
}

/** Who may open it: only its owner says otherwise, in their own name (`privateUseAfter`). */
// Custom takes a list, which `access.set` alone writes.
const Access = z
  .enum(["private", "workspace"])
  .optional()
  .describe("private: only its owner sees, runs or edits it, and its Jobs are theirs alone. workspace: everyone in the workspace. Only its owner changes it");

/** The explicit acts on its owner and key (`ownershipAfter`): only a schedule is kept on the workspace's key. */
const Ownership = {
  takeOver: z
    .literal(true)
    .optional()
    .describe(
      "Makes the trigger the approver's: its Jobs, and, for one that starts by itself, their subscription unless kept on the workspace's model key. Left out, it stays its owner's",
    ),
  workspaceKey: z
    .boolean()
    .optional()
    .describe(
      "A trigger that starts by itself (schedule, table change, poll, webhook). true: its Jobs use the workspace's model key. false: its owner's subscription, set only when they approve it. Left out, unchanged",
    ),
};

const create = memberProcedure
  .input(TriggerFields.extend({ agentId: z.string(), access: Access, accounts: AccountsShown.optional(), workspaceKey: Ownership.workspaceKey }))
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const { agentId, name, instructions, concurrency, rateCap, config } = input;
    // A Job's trigger that starts by itself waits for a person to turn it on, unless the approved call said otherwise.
    const enabled = input.enabled ?? !(context.job && startsByItself(config.kind));
    const row = await context.db.transaction(async (tx) => {
      // A plugin's trigger names its plugin: held before the agent, as the plugin's update and removal take them.
      if (context.pluginRecord) await holdPlugin(tx, context.pluginRecord.pluginId);
      // Its agent, held to the end: one deleted since the check above is there no more.
      if (!(await lockAgents(tx, eq(agents.id, agentId), "key share")).length) throw new ORPCError("NOT_FOUND", message("triggers.agentNotFound"));
      const agent = await requireAgent(tx, context.access.workspaceId, agentId, triggerReader(context));
      await refuseChange(tx, context, { agentIds: [agentId] });
      await refuseNaming(tx, context, triggerTables(config, input.doneWhen), "data.table.managersOnlyTrigger");
      await checkConfig(tx, agent, config);
      if (input.doneWhen) await checkDoneWhen(tx, agent, config, input.doneWhen);
      await checkPassesBy({ ...context, db: tx }, null, input.doneWhen ?? null);
      checkInstructions(config, instructions);
      // Its maker's (a Job's: its item's approver), on the workspace's key when no person approved it.
      const { ownerId, workspaceKey } = await ownershipAfter(tx, context, null, { workspaceKey: input.workspaceKey });
      const person = personOfCall(context);
      const use = await privateUseAfter(tx, null, { agentId, config, ownerId, person, asked: input.access, shown: context.approvedAccounts ?? input.accounts });
      await refuseStemTrigger(tx, context, agentId, use.access);
      const decider = input.doneWhen?.passes?.decider;
      if (decider) await checkDecider(tx, { id: null, agentId, workspaceId: context.access.workspaceId, access: use.access }, decider);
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
      await recordTrigger(tx, context, "trigger.created", created!, {
        instructions: config.kind === "manual" && instructions !== "",
        ...(filterFieldsOf(config).length ? { filterFields: filterFieldsOf(config).length } : {}),
        ...(isRestricted(created!) ? { access: created!.access } : {}),
      });
      return created!;
    });
    return view(context, row);
  });

/** How many a person was shown waiting before they answered: when more wait now, their answer is refused and changes nothing. */
const Expected = z.number().int().min(0);

/**
 * Refuses the items a poll of the trigger, held locked, found waiting under another source or account, or those `left` out of its new
 * event list, and gives how many.
 */
async function refuseWaiting(tx: Tx, triggerId: string, left?: string[]): Promise<number> {
  const waiting = left ? inArray(pollItems.id, left) : and(eq(pollItems.triggerId, triggerId), eq(pollItems.status, "deferred"));
  // By id first, as every path that locks several takes them (`lockFires`).
  await lockFires(tx, { items: waiting }, "no key update");
  const refused = await tx
    .update(pollItems)
    .set({ status: "refused", message: stored(left ? "engine.fire.notWatching" : "engine.fire.changed") })
    .where(waiting)
    .returning({ id: pollItems.id });
  return refused.length;
}

/**
 * As a private trigger, held locked (`for update`), is opened to the workspace or to a new owner: what it took so far goes, whoever reads
 * it next. Its polls, but one under way, whose result is then the workspace's; and all of its items but what tells one seen before from a new one (its
 * id, when, `{{lastPoll}}`, and whether a Job of its own made it), so that none starts a Job: those kept while its workspace was held too, handed over as
 * `update` locks it. Every path that records one holds the trigger too, so none comes in between.
 */
async function leavePrivatePeriod(tx: Tx, triggerId: string, now: Date): Promise<void> {
  const items = eq(pollItems.triggerId, triggerId);
  await lockFires(tx, { items }, "no key update");
  const status = sql`case when ${pollItems.status} = 'own' then 'own' else 'baseline' end`;
  await tx.update(pollItems).set({ status, content: "", message: null, heldBy: null, contentRemovedAt: now }).where(items);
  await tx.delete(polls).where(endedPolls(triggerId));
}

/** A private trigger, held, opened or given another owner: what waits on it goes, counted (`countWaiting`), with what it took (`leavePrivatePeriod`). */
async function leavePrivate(tx: Tx, previous: Row, now: Date): Promise<number> {
  const gone = takesItems(previous.kind) ? await countWaiting(tx, previous) : 0;
  await leavePrivatePeriod(tx, previous.id, now);
  return gone;
}

/**
 * A removed person's trigger `id`, held, given to `ownerId` as a take-over's save gives it (`workspace/hand-over.ts`): what its workspace
 * held for it first; a private one's taken and waiting items go (`leavePrivate`), its filtered counts too; a poll of a private account
 * refuses what waits from it and starts from the present. The new owner gets none of it. On the workspace's key until they take it over.
 */
export async function handTrigger(tx: Tx, context: Parameters<typeof calledBy>[0], id: string, ownerId: string, now: Date): Promise<void> {
  const [previous] = await tx.select().from(triggersTable).where(eq(triggersTable.id, id));
  if (!previous) return;
  await replayHeld(tx, context.access.workspaceId, previous);
  const pollTaken = (await privatePolled(tx, previous.config)) !== null;
  const leaves = ownersAlone(previous);
  const gone = leaves ? await leavePrivate(tx, previous, now) : pollTaken ? await refuseWaiting(tx, previous.id) : 0;
  if (previous.heldAt && gone) await recordDropped(tx, context, previous, gone);
  await tx
    .update(triggersTable)
    .set({
      ownerId,
      workspaceKey: true,
      ...(leaves ? { webhookFiltered: {} } : {}),
      ...(pollTaken ? { pollCursor: null, lastCheckedAt: null } : {}),
      updatedAt: now,
    })
    .where(eq(triggersTable.id, id));
}

const UpdateInput = z.object({
  id: z.string(),
  name: TriggerFields.shape.name.optional(),
  enabled: z.boolean().optional(),
  instructions: TriggerFields.shape.instructions.unwrap().optional(),
  concurrency: Concurrency.optional(),
  rateCap: RateCap.optional(),
  config: TriggerConfig.optional(),
  expected: Expected.optional().describe("Leave it out: how many waiting items a person was told this change drops."),
  access: Access,
  // Those the page showed: a page's, never a Job's, whose tools leave it out (`platform/tools.ts`).
  accounts: AccountsShown.optional(),
  ...Ownership,
  /** Its check; null removes it. */
  doneWhen: DoneWhen.nullable().optional(),
});

/**
 * An update's Audit rows: how many settings the call gave, never their values; who may open it is a row of its own, and a call
 * that changed only that writes no other.
 */
/** An update's input, Custom too: through `access.set` alone, which writes its list. */
type Updated = Omit<z.infer<typeof UpdateInput>, "access"> & { access?: TriggerAccess | undefined };

async function recordUpdate(
  tx: Tx,
  context: Parameters<typeof calledBy>[0],
  input: Updated,
  { previous, updated, ownedNow, refiltered }: { previous: Row; updated: Row; ownedNow: ReturnType<typeof ownershipChanges>; refiltered: boolean },
): Promise<void> {
  const fields = Object.keys(input).filter((k) => !["id", "expected", "accounts", "access"].includes(k) && input[k as keyof typeof input] !== undefined).length;
  // Which of its owner's private accounts it may use changed, never which: a setting of its own.
  const accounts = canonicalJson([previous.privateOpenedBy, previous.privateOpenedFor]) !== canonicalJson([updated.privateOpenedBy, updated.privateOpenedFor]);
  if (fields || accounts || Object.keys(ownedNow).length || input.access === undefined)
    await recordTrigger(tx, context, "trigger.updated", updated, {
      instructions: updated.config.kind === "manual" && updated.instructions !== previous.instructions,
      fields: fields + Number(accounts),
      owned: ownedNow,
      ...(refiltered ? { filterFields: filterFieldsOf(updated.config).length } : {}),
    });
  if (updated.access !== previous.access)
    await recordAudit(tx, {
      ...calledBy(context),
      action: "trigger.accessChanged",
      resource: { type: "trigger", id: previous.id },
      details: { agentId: previous.agentId, triggerName: recordedName(updated), access: updated.access },
    });
}

/**
 * A trigger's update in `tx`, the one path that writes who may open it (`privateUseAfter`), whether from its own form or from
 * `access.set` (`managed`: the caller manages its access, checked there).
 */
export async function updateIn(
  tx: Tx,
  context: InitialContext & Admitted,
  input: Updated,
  now: Date,
  { managed = false }: { managed?: boolean } = {},
): Promise<{ row: Row; moves: boolean; settle: Out[] }> {
  // Locked: the scheduler moves a schedule's times under the same lock.
  const previous = await holdTrigger(tx, context, input.id);
  // What it was sent while its workspace was held is its items first, as it is now: every count and drop below sees them.
  await replayHeld(tx, context.access.workspaceId, previous);
  // A write that holds only while a field is as it was read (a Stem decision): checked with the row locked.
  if (
    context.expectField &&
    !sameValue("trigger", context.expectField.field, (previous as Record<string, unknown>)[context.expectField.field], context.expectField.value)
  ) {
    throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
  }
  await refuseChange(tx, context, { agentIds: [previous.agentId], tableIds: triggerTables(previous.config, previous.doneWhen) });
  const config = input.config ?? previous.config;
  await refuseNaming(tx, context, triggerTables(config, input.doneWhen === undefined ? previous.doneWhen : input.doneWhen), "data.table.managersOnlyTrigger");
  if (config.kind !== previous.kind) throw new ORPCError("BAD_REQUEST", message("triggers.kindFixed"));
  const turnsOff = previous.enabled && input.enabled === false && canonicalJson(config) === canonicalJson(previous.config);
  if (configChecked(config, input.enabled ?? previous.enabled, turnsOff))
    await checkConfig(tx, await requireAgent(tx, context.access.workspaceId, previous.agentId, triggerReader(context)), config);
  checkInstructions(config, input.instructions ?? previous.instructions);
  const doneWhen = input.doneWhen === undefined ? previous.doneWhen : input.doneWhen;
  const kept = input.doneWhen === undefined || canonicalJson(input.doneWhen) === canonicalJson(previous.doneWhen);
  await checkPassesBy({ ...context, db: tx }, previous.doneWhen, doneWhen);
  // Checked when it or the config it applies to changes: one a deletion broke since is kept, and skipped (`done-when.ts`).
  // Kept as it was, only what the config bears on is checked again: a table deleted since doesn't refuse a new schedule.
  if (doneWhen && (!kept || canonicalJson(config) !== canonicalJson(previous.config)))
    await checkDoneWhen(
      tx,
      await requireAgent(tx, context.access.workspaceId, previous.agentId, triggerReader(context)),
      config,
      kept ? { rowMeets: doneWhen.rowMeets } : doneWhen,
    );
  await checkWaiting(tx, previous.id, input);
  const enabled = input.enabled ?? previous.enabled;
  // Whoever saves it, it stays its owner's, but for the explicit acts (`ownershipAfter`).
  const owned = await ownershipAfter(tx, context, previous, { takeOver: input.takeOver, workspaceKey: input.workspaceKey });
  // Made someone else's, a Custom one is Manage's to take, as its list is (`access.set`).
  if (owned.ownerId !== previous.ownerId && byList(previous) && !managed)
    if (!(await hasLevel(triggerReader({ ...context, db: tx }), context.access.workspaceId, { kind: "trigger", id: previous.id }, "manage")))
      throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  const use = await privateUseAfter(tx, previous, {
    agentId: previous.agentId,
    config,
    ownerId: owned.ownerId,
    person: personOfCall(context),
    asked: input.access,
    shown: context.approvedAccounts ?? input.accounts,
    managed,
  });
  const { access } = use;
  await refuseStemTrigger(tx, context, previous.agentId, previous.access, access);
  // A decider named anew is checked, and a trigger made private keeps none (cleared first); one cleared or changed decides nothing open any more (`takeBackDecisions`).
  const decider = doneWhen?.passes?.decider;
  const decided = previous.doneWhen?.passes?.decider;
  if (decider && (decider !== decided || ownersAlone({ access })))
    await checkDecider(tx, { id: previous.id, agentId: previous.agentId, workspaceId: context.access.workspaceId, access }, decider);
  const settle = decided && (decider !== decided || ownersAlone({ access })) ? await context.engine.takeBackDecisions(tx, [previous.id]) : [];
  const opens = opensFrom(previous.access, access);
  // An approved item drops no kind its card didn't name, whatever the count.
  if (context.job && (opens || owned.ownerId !== previous.ownerId) && dropsUnnamed(await dropsOf(tx, previous, owned.ownerId), context.approvedDropKinds))
    throw new ORPCError("CONFLICT", message("triggers.dropsUnnamed"));
  // A poll of a private account starts from the present once whose it reads changes, or it reads it again, as one that reads something else.
  const polled = await privatePolled(tx, config);
  const pollTaken =
    polled !== null &&
    (owned.ownerId !== previous.ownerId || (await openedTo(tx, previous, polled)) !== (await openedTo(tx, { ownerId: owned.ownerId, ...use }, polled)));
  const leaves = opens || (ownersAlone(previous) && owned.ownerId !== previous.ownerId);
  const drops = pollTaken || (leaves && takesItems(previous.kind)) || dropsWaiting(previous, config, enabled);
  if (drops) refuseDropOnPersonsHold(context, previous);
  if (input.expected !== undefined) await refuseMoreWaiting(tx, previous, input.expected);
  // A poll that starts from the present as a change of who has access ends its account's use (a sign-in that stopped working
  // meanwhile): what waits goes only once the person was told how many, in the dialog (`expected`) or on the card they approved,
  // whatever count a Job gives.
  const told = context.job ? context.approvedDropKinds?.includes("waiting") : !managed || input.expected !== undefined;
  if (pollTaken && !told) await refuseMoreWaiting(tx, previous, 0);
  // The run a schedule on hold missed is no item to count: an edit that skips it is refused unless the person was told of it.
  if (input.expected === 0 && drops && enabled && previous.kind === "schedule" && previous.heldAt && previous.nextFireAt && previous.nextFireAt <= now)
    throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
  // What the save loses goes with it, as the person was told: a later save or tick brings none of it back.
  if (drops) await dropLost(tx, context, previous, config, enabled);
  const relisted = relists(previous.config, config);
  const refiltered =
    canonicalJson(filterFieldsOf(previous.config).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))) !==
    canonicalJson(filterFieldsOf(config).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  let gone = 0;
  if (leaves) {
    gone = await leavePrivate(tx, previous, now);
  } else if (pollTaken || rebaselines(previous, config, enabled)) {
    // Items a poll found waiting under the trigger's old source are never told under the new one.
    gone = await refuseWaiting(tx, previous.id);
  } else if (relisted) {
    // A new event list refuses the waiting deliveries it leaves out now, so they don't keep the places of wanted ones.
    const left = await leftWaiting(tx, previous.id, config);
    gone = await refuseWaiting(tx, previous.id, left);
    if (left.length && !previous.heldAt)
      // As the scheduler records the ones it refuses; on hold, they are recorded as dropped, below.
      await recordAudit(tx, {
        workspaceId: context.access.workspaceId,
        ownerId: previous.ownerId,
        actor: { type: "agent", agentId: previous.agentId },
        action: "job.skipped",
        resource: { type: "trigger", id: previous.id },
        result: "refused",
        details: {
          triggerId: previous.id,
          triggerName: recordedName(previous),
          agentId: previous.agentId,
          firing: "webhook",
          reason: "refused",
          items: left.length,
        },
      });
  }
  // Refused by the new event list: on hold, recorded as dropped; either way, its access item goes once nothing waits.
  if (gone && previous.heldAt) await recordDropped(tx, context, previous, gone);
  else if (gone) await accessEndsIfEmpty(tx, context, previous);
  if (byList(previous) && !byList({ access })) await dropLists(tx, [previous.id]);
  const upstream = context.pluginUpstream ?? previous.upstream;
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
      // Its filtered counts are those of its event list, and the names in them came to whoever it was private to.
      ...(relisted || leaves ? { webhookFiltered: {} } : {}),
      ...(pollTaken ? { pollCursor: null, lastCheckedAt: null } : {}),
      ...owned,
      changedBy: personOfCall(context) ?? context.actorId,
      updatedAt: now,
    })
    .where(eq(triggersTable.id, input.id))
    .returning();
  // Leaving Take next or its table, its decisions go: back on Take next, its table's rows wait as they are then.
  if (takes(previous) && (!takes(updated!) || tableOf(updated!.config) !== tableOf(previous.config))) await clearList(tx, previous.id);
  await recordUpdate(tx, context, input, { previous, updated: updated!, ownedNow: ownershipChanges(previous, owned), refiltered });
  // Its open waits are checked again: one whose filters name a field no longer listed can't be met, told so now.
  if (refiltered) await filtersRelisted(tx, previous.id);
  // What its plugin's update left to decide of it ends as who may open it changes: a private trigger is in nobody's Approval.
  const moves = access !== previous.access;
  if (moves) await forgetConflicts(tx, [previous.id]);
  await context.pageAct?.(tx, previous.id);
  return { row: updated!, moves, settle };
}

const update = memberProcedure.input(UpdateInput).handler(async ({ input, context }) => {
  const now = (context.now ?? (() => new Date()))();
  const { row, moves, settle } = await context.db.transaction((tx) => updateIn(tx, context, input, now));
  context.engine.settled(settle);
  if (moves) context.engine.questionChanged(context.access.workspaceId);
  return (await told(context, () => Promise.resolve([row])))[0]!;
});

/**
 * Opens the trigger's private use in its owner's name, for the `accounts` their page showed and no other, whatever it was for before: its Jobs then
 * use those, and who sees it stays as it was. A person's own act on their own trigger, never a Job's.
 */
const allowAccount = memberProcedure
  .use(notJob)
  // `access`: who could open it as the page that allows showed it, which allowing is for.
  .input(z.object({ id: z.string(), accounts: AccountsShown.default([]), access: z.enum(TRIGGER_ACCESS) }))
  .handler(async ({ input, context }) => {
    const now = (context.now ?? (() => new Date()))();
    const row = await context.db.transaction(async (tx) => {
      const previous = await holdTrigger(tx, context, input.id);
      if (previous.access !== input.access) throw new ORPCError("CONFLICT", message("triggers.accessChanged"));
      await refuseChange(tx, context, { agentIds: [previous.agentId], tableIds: triggerTables(previous.config, previous.doneWhen) });
      if (previous.ownerId !== context.actorId || !(await usesPrivate(tx, previous.agentId, previous.config)))
        throw new ORPCError("FORBIDDEN", message("triggers.ownAccount"));
      // Stem's, open to others, runs for them: which account it uses is changed as its settings are.
      await refuseStemTrigger(tx, context, previous.agentId, previous.access);
      const use = await openedNow(tx, previous.agentId, previous.config, context.actorId, input.accounts);
      // As in `update`: a poll that didn't read their account does from the present.
      const polled = await privatePolled(tx, previous.config);
      const polls = polled !== null && (await openedTo(tx, previous, polled)) !== (await openedTo(tx, { ownerId: previous.ownerId, ...use }, polled));
      const gone = polls ? await refuseWaiting(tx, previous.id) : 0;
      if (previous.heldAt && gone) await recordDropped(tx, context, previous, gone);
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

/** What waits on a trigger to start its Jobs: its items, or its table changes. */
function waitingOn(row: Pick<Row, "id" | "kind">) {
  const table = takesItems(row.kind) ? pollItems : eventFires;
  return { table, where: and(eq(table.triggerId, row.id), eq(table.status, "deferred")) };
}

async function countWaiting(db: Db | Tx, row: Pick<Row, "id" | "kind" | "config" | "agentId">): Promise<number> {
  if (takes(row)) return (await takeWaiting(db, row)).n;
  const { table, where } = waitingOn(row);
  const [waiting] = await db.select({ n: count() }).from(table).where(where);
  return waiting!.n;
}

/**
 * What waited on a trigger, dropped: recorded as `trigger.dropped`. With nothing left waiting, a tick visits it no more, so what
 * told its owner it waited for access goes too (`retireAccessHeld`), as when it is turned off; a schedule or a poll's time visits it anyway.
 */
async function recordDropped(tx: Tx, context: Parameters<typeof calledBy>[0], row: Row, items: number) {
  await recordTrigger(tx, context, "trigger.dropped", row, { items });
  await accessEndsIfEmpty(tx, context, row);
}

/** With nothing left waiting on it, what told its owner it waited for access goes (`recordDropped`), held or not. */
async function accessEndsIfEmpty(tx: Tx, context: Parameters<typeof calledBy>[0], row: Row) {
  if (row.kind === "schedule" || row.kind === "poll" || (await countWaiting(tx, row)) > 0) return;
  if (await retireAccessHeld(tx, "trigger", [row.id])) await recordTrigger(tx, context, "trigger.released", row, { reason: "accessLost" });
}

/** Refuses an answer about fewer than wait now, the trigger locked. */
async function refuseMoreWaiting(tx: Tx, row: Pick<Row, "id" | "kind" | "config" | "agentId">, expected: number) {
  if ((await countWaiting(tx, row)) > expected) throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
}

/**
 * How many of the items that wait on a trigger on hold a proposed change (its `triggers.update` input), or its deletion
 * (`change` null), would drop now, for the proposal's card, none of one closed to `reader`. A table change that still watches what waits
 * drops none of it, nor an event list that names it.
 */
export async function wouldDrop(
  reader: TriggerReader,
  workspaceId: string,
  id: string,
  change: { enabled?: boolean | undefined; config?: TriggerConfig | undefined } | null,
): Promise<number> {
  const { db } = reader;
  const row = await rowOf(reader, workspaceId, id);
  if (!row?.heldAt || !row.enabled) return 0;
  const { enabled = true, config = row.config } = change ?? { enabled: false };
  // A list's rows go when it leaves Take next or its table; a change of its conditions or priority keeps them.
  // Turned off, they wait still: turned on again, it takes them as they are then. Deleted, they all go.
  if (takes(row)) {
    if (change && takes({ config }) && tableOf(config) === tableOf(row.config)) return 0;
    // A list's rows are its table's: to a reader who can't open the table, nothing of them, not even how many.
    if (typeof reader.ownerId === "string") {
      const caller: TableCaller = reader.job ? { type: "job", runId: reader.job.runId, workspaceId } : { type: "user", userId: reader.ownerId, workspaceId };
      if ((await hiddenTables(db, caller, [tableOf(row.config)!])).size > 0) return 0;
    }
    return (await takeWaiting(db, row)).n;
  }
  if (!dropsWaiting(row, config, enabled)) return 0;
  if (enabled && config.kind === "webhook") return (await leftWaiting(db, row.id, config)).length;
  if (!enabled || config.kind !== "primitive") return countWaiting(db, row);
  const waiting = await db
    .select({ tableId: events.tableId, operation: events.operation, changedFieldIds: events.changedFieldIds })
    .from(eventFires)
    .innerJoin(events, eq(events.id, eventFires.eventId))
    .where(waitingOn(row).where);
  return waiting.filter((event) => !watches({ ...row, config }, event)).length;
}

/**
 * Drops, in the transaction of the save that loses it (`dropsWaiting`), what waits on a trigger: all of it when the save turns
 * the trigger off, and on a table-change trigger on hold what its new config no longer watches. A poll whose source changes
 * starts over in the save (`rebaselines`), and a webhook's new event list refuses there what it leaves out, recorded there.
 * Recorded as `trigger.dropped`, with how many.
 */
async function dropLost(tx: Tx, context: InitialContext & Admitted, previous: Row, config: TriggerConfig, enabled: boolean) {
  const off = previous.enabled && !enabled;
  // Off, it waits for nothing: so is what told its owner it waited for access.
  if (off && (await retireAccessHeld(tx, "trigger", [previous.id]))) await recordTrigger(tx, context, "trigger.released", previous, { reason: "accessLost" });
  if (takes(previous)) {
    // As `wouldDrop` counts: leaving Take next or its table, its waiting rows go (`clearList` forgets them as it leaves).
    const dropped = !takes({ config }) || tableOf(config) !== tableOf(previous.config) ? await dropTakeWaiting(tx, previous, context.access.workspaceId) : 0;
    if (dropped) await recordDropped(tx, context, previous, dropped);
    return;
  }
  if (!off && !(previous.heldAt && config.kind === "primitive")) return;
  const { table, where } = waitingOn(previous);
  await lockFires(tx, takesItems(previous.kind) ? { items: where } : { fires: where }, "no key update");
  let dropped: number;
  if (off) {
    const message = stored(takesItems(previous.kind) ? "engine.poll.triggerOff" : "engine.fire.notWatching");
    dropped = (await tx.update(table).set({ status: "refused", message }).where(where).returning({ id: table.id })).length;
  } else {
    const waiting = await tx
      .select({ id: eventFires.id, tableId: events.tableId, operation: events.operation, changedFieldIds: events.changedFieldIds })
      .from(eventFires)
      .innerJoin(events, eq(events.id, eventFires.eventId))
      .where(where);
    const gone = waiting.filter((event) => !watches({ ...previous, config }, event)).map((event) => event.id);
    if (gone.length)
      await tx
        .update(eventFires)
        .set({ status: "refused", message: stored("engine.fire.notWatching") })
        .where(inArray(eventFires.id, gone));
    dropped = gone.length;
  }
  if (dropped) await recordDropped(tx, context, previous, dropped);
}

/** What waited on a trigger on hold says once a person dropped it: it starts no Job. */
const DROPPED_ON_HOLD = stored("triggers.droppedOnHold");

/**
 * Puts a trigger on hold, or releases it: it goes on listening, and what arrives waits (`Scheduler.room`) until the tick after its
 * release. Neither is an edit: its owner, who changed it last and `updatedAt` stay, as a Job that fails in passing hands its item
 * back only to a trigger not edited since (`retryPollItem`). One already so is left as it is, but for a person's hold over its
 * agent's own, which becomes theirs. An agent acting unasked releases only a hold it set itself (`refuseOnPersonsHold`).
 */
async function setHold(context: InitialContext & Admitted, id: string, hold: boolean, expected?: number) {
  const row = await context.db.transaction(async (tx) => {
    const current = await holdTrigger(tx, context, id, { mode: "no key update" });
    // A person's word on what names a table only managers open is a manager's; an agent holds its own trigger unasked.
    if (!context.job || context.approvedBy)
      await refuseChange(tx, context, { agentIds: [current.agentId], tableIds: triggerTables(current.config, current.doneWhen) });
    if (hold && current.kind === "manual") throw new ORPCError("BAD_REQUEST", message("triggers.cantHold"));
    if (hold && !current.enabled) throw new ORPCError("BAD_REQUEST", message("triggers.offNotHeld"));
    const unasked = !!context.job && !context.approvedBy;
    if (!!current.heldAt === hold && !(hold && current.heldByAgent && !unasked)) return current;
    // A release proposed before the person's hold that stands is refused: theirs is the later word.
    if (!hold) refuseDropOnPersonsHold(context, current);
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
  return (await told(context, () => Promise.resolve([row])))[0]!;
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
      const row = await holdTrigger(tx, context, input.id, { mode: "no key update" });
      await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
      // Released meanwhile, what waits is starting: a drop meant for a hold takes none of it.
      if (!row.heldAt) throw new ORPCError("CONFLICT", message("triggers.notHeld"));
      if (takes(row)) {
        const dropped = await dropTakeWaiting(tx, row, context.access.workspaceId);
        if (dropped > input.expected) throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
        if (dropped) await recordDropped(tx, context, row, dropped);
        return dropped;
      }
      const { table, where } = waitingOn(row);
      await lockFires(tx, takesItems(row.kind) ? { items: where } : { fires: where }, "no key update");
      const dropped = await tx.update(table).set({ status: "stopped", message: DROPPED_ON_HOLD }).where(where).returning({ id: table.id });
      // Counted as dropped, as a delivery is stored without waiting for the trigger's lock: thrown, none is.
      if (dropped.length > input.expected) throw new ORPCError("CONFLICT", message("triggers.moreWaiting"));
      if (dropped.length) await recordDropped(tx, context, row, dropped.length);
      return dropped.length;
    });
    return { items };
  });

const remove = memberProcedure
  .input(z.object({ id: z.string(), expected: Expected.optional().describe("Leave it out: how many a person's dialog showed waiting.") }))
  .handler(async ({ input, context }) => {
    // Its budget goes on holding its Jobs until its period ends, and its limit per Job stays theirs (`deleteTriggers`).
    const settle = await context.db.transaction(async (tx) => {
      // Its owner's, or a manager's, who may delete one they can't read.
      const row = await holdTrigger(tx, context, input.id, { toDelete: true });
      await refuseStemTrigger(tx, context, row.agentId, row.access);
      await refuseOwnDelete(tx, row.pluginId);
      await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
      refuseDropOnPersonsHold(context, row);
      if (input.expected !== undefined) await refuseMoreWaiting(tx, row, input.expected);
      // Its decider decides nothing open any more: those Questions are their people's now, found while its Jobs still name it.
      const settle = row.doneWhen?.passes?.decider ? await context.engine.takeBackDecisions(tx, [input.id]) : [];
      // What this call deleted: a concurrent delete or rename isn't recorded as this one's.
      const [gone] = await deleteTriggers(tx, context.access.workspaceId, [input.id]);
      if (gone) await recordTrigger(tx, context, "trigger.deleted", { ...row, ...gone });
      return settle;
    });
    context.engine.settled(settle);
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
    if (input.agentId !== undefined) await requireAgent(db, workspaceId, input.agentId, triggerReader(context));
    else {
      const [table] = await db
        .select({ id: tables.id })
        .from(tables)
        .where(and(eq(tables.id, input.tableId!), eq(tables.workspaceId, workspaceId)));
      if (!table) throw new ORPCError("NOT_FOUND", message("triggers.tableNotFound"));
    }
    return told(context, (db) =>
      db
        .select()
        .from(triggersTable)
        .where(
          and(
            input.agentId !== undefined
              ? eq(triggersTable.agentId, input.agentId)
              : and(inWorkspace(db, workspaceId), eq(triggersTable.kind, "primitive"), sql`${triggersTable.config}->>'tableId' = ${input.tableId}`),
            openTrigger({ ...triggerReader(context), db }),
          ),
        )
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
const closed = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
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
      const row = await holdTrigger(tx, context, input.id);
      await refuseStemTrigger(tx, context, row.agentId, row.access);
      await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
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
      const row = await holdTrigger(tx, context, input.id);
      await refuseStemTrigger(tx, context, row.agentId, row.access);
      await refuseChange(tx, context, { agentIds: [row.agentId], tableIds: triggerTables(row.config, row.doneWhen) });
      if (row.kind !== "webhook") throw new ORPCError("BAD_REQUEST", message("triggers.notWebhook"));
      if (input.preset === "standard" && !standardKey(input.secret)) throw new ORPCError("BAD_REQUEST", message("triggers.notStandardSecret"));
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
  await find(context, input.id, "delete");
  return triggerForms(context.db, context.access.workspaceId, input.id, context.actorId);
});

/**
 * One read of a poll's first page, as a real poll reads it (`pollProblem`, a tool waiting for its sign-in calls nothing,
 * `pollCaller`, `itemsOf`), for items since `since`: what a check shows and what a trial starts from. Stores nothing.
 * `trigger` is the one it reads for, null for one not saved yet. A private account is read only for its own person, who asks and owns the
 * trigger that uses it (`signInFor`): anyone else is shown nothing of it.
 */
export async function readPoll(
  context: Pick<InitialContext, "db" | "secrets" | "tools" | "hub"> & Pick<Admitted, "actorId">,
  agent: { id: string; workspaceId: string },
  config: PollConfig,
  since: Date,
  trigger: Pick<Row, "id" | "ownerId"> | null,
) {
  const { db } = context;
  const { toolId, action, arguments: args, itemsPath, idPath, continuation } = config;
  const [tool] = await db
    .select()
    .from(tools)
    .where(and(eq(tools.id, toolId), eq(tools.workspaceId, agent.workspaceId)));
  const problem = await pollProblem(db, agent.id, toolId, action, trigger ? { triggerId: trigger.id } : {});
  // No trigger has an empty id.
  const work = { triggerId: trigger?.ownerId === context.actorId ? trigger.id : "", previewer: context.actorId };
  const chosen = tool && (await signInFor(db, tool, work));
  const refused = problem
    ? stored(problem.key, problem.values)
    : !tool
      ? stored("tools.poll.gone")
      : signInOf(tool) === "needed"
        ? stored("tools.fail.pollNeedsSignIn")
        : chosen && "refused" in chosen
          ? chosen.refused
          : null;
  if (refused || !tool) return { ok: false as const, tool, refused: true, message: refused ?? stored("tools.poll.gone") };
  const called = await pollCaller(new InstalledTools(db, context.secrets, context.tools), context.hub).call(
    tool,
    work,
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
 * Why a trial of the agent's trigger can't run now for `actorId`, who would press Try, as a stored message, or null when it
 * can. A trial runs steered, on `actorId`'s own subscription where the agent would use it for their work (`ownActor`), else
 * on the workspace's credential: never on a runner whose CLI only its subscribers' own work may use (`personalOnly`) when
 * `actorId` has no subscription enrolled there, nor on a runner too old for a steered start.
 */
export async function trialProblem(db: Db | Tx, agentId: string, actorId: string): Promise<"triggers.try.personalOnly" | "triggers.try.oldRunner" | null> {
  // shortcut: reads the agent's own harness; an agent on "Match tags" may be placed elsewhere at its start, which then decides.
  const [row] = await db
    .select({
      kind: harnesses.kind,
      runner: { id: runners.id, clis: runners.clis },
      place: { workspaceId: agents.workspaceId, organizationId: workspaces.organizationId },
    })
    .from(agents)
    .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .leftJoin(runners, eq(runners.id, harnesses.runnerId))
    .where(eq(agents.id, agentId));
  if (!row?.runner) return null;
  if (await personalOnly(db, { id: row.runner.id, clis: row.runner.clis ?? {} }, row.kind)) {
    // As `placementFor` reads it: one that needs a new sign-in pauses the trial at its start, as their other Jobs.
    const [own] = await liveEnrollments(
      db,
      row.place,
      and(
        eq(subscriptionEnrollments.runnerId, row.runner.id),
        eq(subscriptionEnrollments.harness, row.kind as typeof subscriptionEnrollments.$inferSelect.harness),
        eq(subscriptionEnrollments.userId, actorId),
      ),
    );
    if (!own) return "triggers.try.personalOnly";
  }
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
    const agent = await requireAgent(db, context.access.workspaceId, input.agentId, triggerReader(context));
    // The check is recorded on the trigger only when it is this agent's poll trigger.
    let trigger: Row | null = null;
    if (input.triggerId) {
      trigger = await find(context, input.triggerId);
      if (trigger.agentId !== agent.id || trigger.kind !== "poll") throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    }
    const { toolId, action } = input.config;
    const since = new Date(now.getTime() - CHECK_SINCE_MS);
    const read = await readPoll(context, agent, input.config, since, trigger);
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

export const triggers = {
  checkPoll,
  create,
  update,
  allowAccount,
  delete: remove,
  list,
  get,
  replaceUrl,
  setSignature,
  forms,
  closed,
  hold,
  release,
  dropWaiting,
};
