import { unchangedJobs } from "../jobs/did.ts";
import { retireAccessHeld } from "../spending/items.ts";
import { proofWord } from "../jobs/proof.ts";
import { correcting } from "../jobs/check-proof.ts";
import { ChatSelection } from "../harnesses/model.ts";
import { canonicalHash } from "../platform/approvals.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, ne, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import { MAX_RESULT_FILES } from "@dispand/runner-protocol";
import { type Db, inSnapshot, type Tx } from "../db/client.ts";
import { jobNarrowed } from "../git/narrow.ts";
import {
  agents,
  chatQueue,
  messages,
  questions,
  type RunTrigger,
  runs as runsTable,
  scheduleFires,
  schedules,
  stepRuns,
  triggers,
  user,
  widgets,
  workflows as workflowsTable,
  workflowVersions,
  workspaces,
  type AccessLevel,
} from "../db/schema.ts";
import { agentPrint, agentUpdated as updatedIn, keepPrint } from "../engine/agent-print.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { jobStepOpen, onOwnSubscription, takesContext, unreadContext } from "../jobs/context.ts";
import { EngineError, passOn } from "../engine/errors.ts";
import { messageRow } from "../engine/message-parts.ts";
import { movedOf } from "../engine/moved.ts";
import { hasAgents, privateTo, runIssues } from "../engine/problems.ts";
import { lockAgents } from "../engine/step-rows.ts";
import {
  awaitsConsentOf,
  isRunBound,
  messageView,
  questionView,
  queuedView,
  runBound,
  runView,
  stepView,
  type RowEvent,
  type RunEvent,
} from "../engine/views.ts";
import { waitOf } from "../questions/move.ts";
import { memberName } from "../questions/receive.ts";
import { proposalView } from "../platform/proposals.ts";
import { askedAboutOthers, uncertainOf } from "../tools/effects.ts";
import { mergeCard, publishCard } from "../git/card.ts";
import type { SecretBox } from "../secrets.ts";
import { loadToolSchemas } from "../tools/executor.ts";
import { newId } from "../ids.ts";
import { message, type Message } from "../messages/index.ts";
import { ended, isJob, RUN_ENDS } from "../jobs/counts.ts";
import { acknowledgeFailure, failureOf, failuresOf, mayAcknowledge } from "../jobs/failures.ts";
import { rerunLinks } from "../jobs/rerun.ts";
import { awaitedRunner } from "../questions/stuck.ts";
import { browser } from "./browser.ts";
import { allowed, type InitialContext, inStreamScope, untilRefused, memberProcedure, permittedTo, signedInProcedure, notJob } from "../rpc/context.ts";
import { prepared } from "../db/prepared.ts";
import { inScope } from "../db/scope.ts";
import { authorize, hasRole, isManager, placeOfRun, type Role } from "../workspace/authorize.ts";
import { limitsOpen } from "../access/limits.ts";
import { refuseOrganization } from "../workspace/gate.ts";
import { can } from "../workspace/permissions.ts";
import { refuseNaming, refuseWorkflow, shownDef } from "../data/managers-only.ts";
import { hiddenTables, tableCaller } from "../data/table-access.ts";
import { loadTableSchemas } from "../data/tables.ts";
import { runMarks } from "../spending/job.ts";
import { consultPlanHold } from "../spending/plan-holds.ts";
import { mayContinueWait, mayStopRun } from "../spending/waits.ts";
import { consultMarks } from "../jobs/consults.ts";
import { JOB } from "../triggers/model.ts";
import { setTwice, tableIdsOf, type TableSchema } from "./data-steps.ts";
import { structuralIssues } from "./derive.ts";
import { stepAgentId } from "../engine/tooling.ts";
import { agentIdsOf, defaultWorkflowDef, StorableText, stepTable, WorkflowDef } from "./model.ts";
import { cronProblem, nextFireAfter } from "./schedule.ts";
import { inReadableRun, readableIds, readableRun, runNotFound, type RunReader, stillReadable } from "../workspace/access.ts";
import { privateReadsOf } from "../workspace/private-reads.ts";
import { conversationRunners } from "./conversation-runners.ts";
import { share, sharingOf, unshare } from "./sharing.ts";
import { toolIdsOf } from "./tool-steps.ts";
import { conversations, TITLE_LENGTH } from "./conversations.ts";
import { openAgent, openTrigger, triggerReader } from "../triggers/access.ts";
import { accessible } from "../access/check.ts";
import { workflowNameFor } from "./names.ts";
import { hasLevel, itemRow } from "../access/items.ts";
import { byListAt, restricted } from "../access/kinds.ts";
import { checkWaiting, stopWaiting, waitsFor } from "../imports/held.ts";
import { ownershipAfter, ownershipChanges, type OwnershipAsk, personOfCall } from "../runners/grants.ts";
import { calledBy, recordAudit } from "../audit/record.ts";

/** A member procedure's caller, as the run checks (`readableRun`) take a reader: its person is the actor. */
const asReader = (context: Pick<InitialContext, "db" | "job"> & { actorId: string }): RunReader => ({
  db: context.db,
  job: context.job,
  ownerId: context.actorId,
});

const Name = z.string().trim().min(1).max(100);
/** What a person writes in a chat. */
export const ChatText = StorableText(100_000).trim().min(1);

type WorkflowRow = typeof workflowsTable.$inferSelect;

function toWorkflow(w: WorkflowRow, def: WorkflowDef) {
  return { id: w.id, name: w.name, access: w.access, version: w.currentVersion, def, updatedAt: w.updatedAt, archived: w.archivedAt !== null };
}

/** JSON with sorted keys: jsonb doesn't keep key order, so compare defs through this. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** The workflow with its schedule (null for a manual trigger) and its latest 10 fires. */
async function withSchedule<W extends { id: string }>(reader: RunReader, workflow: W) {
  const { db } = reader;
  const [[schedule], fires] = await Promise.all([
    db.select().from(schedules).where(eq(schedules.workflowId, workflow.id)),
    db.select().from(scheduleFires).where(eq(scheduleFires.workflowId, workflow.id)).orderBy(desc(scheduleFires.scheduledFor)).limit(10),
  ]);
  const readable = await readableIds(
    reader,
    fires.map((f) => f.runId),
  );
  return {
    ...workflow,
    schedule: schedule
      ? { enabled: schedule.enabled, nextFireAt: schedule.nextFireAt, workspaceKey: schedule.workspaceKey, ...(await scheduleOwnership(reader, schedule)) }
      : null,
    fires: fires.map(({ scheduledFor, status, runId, message }) => ({
      scheduledFor,
      status,
      runId: runId && readable.has(runId) ? runId : null,
      message,
    })),
  };
}

/**
 * Whose a workflow's schedule is, by name, and whether it is the reader; null once they may no longer open its workspace.
 * With who saved its current steps and when, when that isn't its owner.
 */
async function scheduleOwnership({ db, ownerId: readerId }: RunReader, schedule: { workflowId: string; ownerId: string | null }) {
  const [current] = await db
    .select({
      by: workflowVersions.ownerId,
      at: workflowVersions.createdAt,
      name: user.name,
      organizationId: workspaces.organizationId,
      workspaceId: workflowsTable.workspaceId,
    })
    .from(workflowsTable)
    .innerJoin(workspaces, eq(workspaces.id, workflowsTable.workspaceId))
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflowsTable.id), eq(workflowVersions.version, workflowsTable.currentVersion)))
    .leftJoin(user, eq(user.id, workflowVersions.ownerId))
    .where(eq(workflowsTable.id, schedule.workflowId));
  const { ownerId } = schedule;
  const [named] = ownerId ? await db.select({ name: user.name }).from(user).where(eq(user.id, ownerId)) : [];
  const member = !!named && !!current && (await authorize(db, ownerId!, current.organizationId, current.workspaceId));
  const waits = await waitsFor(db, schedule.workflowId);
  return {
    // Off until this person, who had it in the workspace it was loaded from, accepts their invitation (`imports/held.ts`).
    ...(waits === null ? {} : { waitsFor: waits }),
    owner: waits !== null ? { name: waits, you: false } : member ? { name: named.name, you: ownerId === readerId } : null,
    ...(current?.by && current.name && current.by !== ownerId ? { changedBy: { name: current.name, at: current.at } } : {}),
  };
}

/** Who asks for a workflow: a person, or their Job. */
type WorkflowCaller = Parameters<typeof triggerReader>[0] & { access: { workspaceId: string } };

/** The workspace's workflows the caller has `level` on: View sees it and its runs and runs it, Edit changes or deletes it. */
const opens = (context: WorkflowCaller, level: AccessLevel) =>
  and(eq(workflowsTable.workspaceId, context.access.workspaceId), accessible("workflow", triggerReader(context), level));

/**
 * The workspace's workflow, while the caller has `level` on it; a deleted one (archived) only when `archived` asks for it,
 * to read its runs' history. One the caller may not open is the same "not found" as none. Given `tx`, the row is locked and
 * checked again there: `access.set` locks it too, so a change of who opens it can't slip in before the write.
 */
async function find(context: WorkflowCaller, id: string, level: AccessLevel | "oversee", archived = false, tx?: Tx) {
  // Whoever oversees private items may delete one they can't open, as an agent (`workflows.closed`).
  const ofWorkspace = eq(workflowsTable.workspaceId, context.access.workspaceId);
  const query = (tx ?? context.db)
    .select()
    .from(workflowsTable)
    .where(
      and(
        eq(workflowsTable.id, id),
        level === "oversee" ? ofWorkspace : opens(tx ? { ...context, db: tx } : context, level),
        archived ? undefined : isNull(workflowsTable.archivedAt),
      ),
    );
  const [row] = await (tx ? query.for("update") : query);
  if (!row) throw new ORPCError("NOT_FOUND", message("workflows.notFound"));
  return row;
}

async function defOf(db: Db | Tx, workflowId: string, version: number): Promise<WorkflowDef> {
  const [row] = await db
    .select({ def: workflowVersions.def })
    .from(workflowVersions)
    .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.version, version)));
  return row!.def;
}

/** A run's definition: a Job's own, or its workflow's at the version it runs. */
const definitionOf = async (db: Db, run: typeof runsTable.$inferSelect) => run.def ?? (run.workflowId ? defOf(db, run.workflowId, run.version) : null);

/** Who saves a workflow, and whose it is or becomes: its owner, or the saver of a new one. */
type Saving = { db: Db | Tx; actorId: string; job?: { runId: string } | undefined; workspaceId: string; ownerId: string | null };

/**
 * Every agent the definition names must be the workspace's. One not everyone may open, other than the own of whom a Private
 * workflow is for (`owner`), refuses the save with its two ways out: the workflow Private (`privateFits`, when each such agent is
 * its owner's), or the agent opened to the workspace (`agents`, those the saver may open, by name; the others counted, when
 * the saved steps already named them: `known`). One the saver may not open and names afresh is as none is: no agent tells it is there.
 */
async function requireAgents(saving: Saving, def: WorkflowDef, owner: string | null, known: string[]) {
  const { db, workspaceId } = saving;
  const ids = agentIdsOf(def);
  const closed = ids.length
    ? await db
        .select({ id: agents.id, ownerId: agents.ownerId })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            inArray(agents.id, ids),
            restricted("agent"),
            owner ? sql`${agents.ownerId} is distinct from ${owner}` : undefined,
          ),
        )
        .orderBy(asc(agents.id))
    : [];
  if (closed.length) {
    const caller = { db, ownerId: saving.actorId, job: saving.job };
    const named = [];
    for (const { id } of closed) {
      const item = { kind: "agent" as const, id };
      const row = await itemRow(db, workspaceId, item, caller);
      if (row) named.push({ id, name: row.name, manage: await hasLevel(caller, workspaceId, item, "manage") });
      else if (!known.includes(id)) throw new ORPCError("NOT_FOUND", message("workflows.agentNotFound"));
    }
    const privateFits = saving.ownerId !== null && closed.every((a) => a.ownerId === saving.ownerId);
    const refused = new ORPCError("BAD_REQUEST", message("workflows.privateAgent"));
    // Its two ways out, for the editor: the agents named to the saver, how many more stay unnamed, and whether Private fits.
    Object.assign(refused.data, { agents: named, restricted: closed.length - named.length, privateFits });
    throw refused;
  }
  if (!(await hasAgents(db, workspaceId, ids, owner))) throw new ORPCError("NOT_FOUND", message("workflows.agentNotFound"));
}

/** Every table the definition's data steps name must be one of the owner's: `tables` are those found. */
function requireTables(tables: TableSchema[], def: WorkflowDef) {
  if (tables.length !== tableIdsOf(def).length) throw new ORPCError("NOT_FOUND", message("workflows.tableNotFound"));
}

/** Every tool the definition's Tool steps name must be one of the workflow's workspace. */
async function requireTools(db: Db, workspaceId: string, def: WorkflowDef) {
  const ids = toolIdsOf(def);
  if ((await loadToolSchemas(db, workspaceId, ids)).length !== ids.length) throw new ORPCError("NOT_FOUND", message("workflows.toolNotFound"));
}

/** Whether a workflow's current version, or the version of a run still going, puts the agent to work. */
export async function agentInUse(db: Db | Tx, workspaceId: string, agentId: string): Promise<boolean> {
  const current = await db
    .select({ def: workflowVersions.def })
    .from(workflowsTable)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflowsTable.id), eq(workflowVersions.version, workflowsTable.currentVersion)))
    .where(and(eq(workflowsTable.workspaceId, workspaceId), isNull(workflowsTable.archivedAt)));
  const running = await db
    .select({ def: workflowVersions.def })
    .from(runsTable)
    .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, runsTable.workflowId), eq(workflowVersions.version, runsTable.version)))
    .where(and(eq(runsTable.workspaceId, workspaceId), inArray(runsTable.status, ["running", "waiting"])));
  return [...current, ...running].some(({ def }) => agentIdsOf(def).includes(agentId));
}

const create = memberProcedure.input(z.object({ name: Name })).handler(async ({ input, context }) => {
  const id = newId("wf");
  const def = defaultWorkflowDef(newId("node"));
  const row = await context.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(workflowsTable)
      .values({ id, ownerId: context.actorId, workspaceId: context.access.workspaceId, name: input.name, currentVersion: 1 })
      .returning();
    await tx.insert(workflowVersions).values({ workflowId: id, version: 1, ownerId: context.actorId, def });
    return row!;
  });
  return toWorkflow(row, def);
});

/**
 * Why the editor refuses to save `def`: a broken structure, a step that sets a field twice (named by its name in `tables`,
 * when given), or a schedule that can't fire. The same check refuses it in a proposal and in a draft.
 */
export function definitionProblem(def: WorkflowDef, tables: TableSchema[] = []): Message | null {
  const [broken] = [...structuralIssues(def), ...setTwice(def, tables)];
  if (broken) return broken.message;
  // A schedule must be able to fire: its next time is computed as it is saved.
  const trigger = def.trigger;
  return trigger.type === "schedule" ? cronProblem(trigger.field.cron, trigger.field.timezone) : null;
}

export const SaveInput = z.object({
  id: z.string().optional().describe("The workflow to save a new version of (workflows_list gives the ids); left out, a new workflow"),
  name: Name,
  def: WorkflowDef.describe("The whole definition, as workflows_get gives it: its trigger, steps and the edges between them"),
  takeOver: z
    .literal(true)
    .optional()
    .describe("Makes its schedule the approver's: its runs, and its subscription unless kept on the workspace's model key. Left out, it stays its owner's"),
  workspaceKey: z
    .boolean()
    .optional()
    .describe("true: its schedule's runs use the workspace's model key. false: its owner's subscription, set only when they approve it. Left out, unchanged"),
  enabled: z.literal(false).optional().describe("false: its schedule is paused. Left out, a new schedule is on, and one it has stays as it is"),
});

/**
 * Saves the name, and the definition as a new version when it changed (runs keep theirs); without
 * an id, a new workflow at version 1. The editor's save and an agent's approved `workflows_save`.
 */
async function save(
  context: Pick<InitialContext, "db" | "job" | "now" | "approvedBy" | "approvedOver" | "expectState"> & {
    actorId: string;
    access: { organizationId: string; workspaceId: string };
  },
  input: z.infer<typeof SaveInput> & { version?: number },
) {
  const workflow = input.id === undefined ? null : await find(context, input.id, "edit");
  const now = (context.now ?? (() => new Date()))();
  const workspaceId = context.access.workspaceId;
  const saved = workflow && (await defOf(context.db, workflow.id, workflow.currentVersion));
  // Before anything a table's fields could be told by, and again in the transaction that writes.
  await refuseWorkflow(context.db, context, saved, input.def);
  const tables = await loadTableSchemas(context.db, workspaceId, tableIdsOf(input.def));
  const problem = definitionProblem(input.def, tables);
  if (problem) throw new ORPCError("BAD_REQUEST", message(problem.key, problem.values));
  // A Private workflow may run its owner's own agents (`privateTo`); a new one starts Workspace.
  const owner = workflow ? privateTo(workflow) : null;
  const saving = { actorId: context.actorId, job: context.job, workspaceId, ownerId: workflow ? workflow.ownerId : context.actorId };
  const known = saved ? agentIdsOf(saved) : [];
  await requireAgents({ ...saving, db: context.db }, input.def, owner, known);
  requireTables(tables, input.def);
  await requireTools(context.db, workspaceId, input.def);
  const ask = { takeOver: input.takeOver, workspaceKey: input.workspaceKey, enabled: input.enabled };
  // Who saved its steps, shown to its schedule's owner: a Job's item's approver, else its person.
  const saver = personOfCall(context) ?? context.actorId;
  const row = await context.db.transaction(async (tx) => {
    // Its agents first, held as they are until it is saved: one deleted meanwhile is in no workflow (`agents.delete`).
    await lockAgents(tx, inArray(agents.id, agentIdsOf(input.def)), "share");
    await requireAgents({ ...saving, db: tx }, input.def, owner, known);
    if (!workflow) {
      await refuseWorkflow(tx, context, null, input.def);
      const id = newId("wf");
      const [row] = await tx.insert(workflowsTable).values({ id, ownerId: context.actorId, workspaceId, name: input.name, currentVersion: 1 }).returning();
      await tx.insert(workflowVersions).values({ workflowId: id, version: 1, ownerId: saver, def: input.def });
      await syncSchedule(tx, context, id, input.def, { ...ask, now });
      return row!;
    }
    await lockSchedule(tx, workflow.id);
    // Locked: concurrent saves get consecutive versions.
    // Read again under its lock: made Private meanwhile, it is saved only by who may still edit it, with the agents it may then run.
    const [current] = await tx
      .select()
      .from(workflowsTable)
      .where(and(eq(workflowsTable.id, workflow.id), opens({ ...context, db: tx }, "edit")))
      .for("update");
    // Deleted meanwhile (an autosave racing the delete), or closed to the saver: nothing more is saved.
    if (!current || current.archivedAt) throw new ORPCError("NOT_FOUND", message("workflows.notFound"));
    if (privateTo(current) !== owner) await requireAgents({ ...saving, db: tx }, input.def, privateTo(current), known);
    const over = context.approvedOver;
    if (over && (over.version !== current.currentVersion || over.name !== current.name)) throw new ORPCError("CONFLICT", message("workflows.moved"));
    const [stored] = await tx
      .select({ def: workflowVersions.def })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflow.id), eq(workflowVersions.version, current.currentVersion)));
    // A save that holds only while the workflow is as it was read (an approved fix): a save meanwhile is never undone.
    if (context.expectState && canonicalHash({ id: workflow.id, name: current.name, def: stored!.def }) !== context.expectState)
      throw new ORPCError("CONFLICT", message("triggers.fieldChanged"));
    await refuseWorkflow(tx, context, stored!.def, input.def);
    let version = current.currentVersion;
    if (canonical(stored!.def) !== canonical(input.def)) {
      if (input.version !== undefined && input.version !== version) throw new ORPCError("CONFLICT", message("workflows.changed"));
      version += 1;
      await tx.insert(workflowVersions).values({ workflowId: workflow.id, version, ownerId: saver, def: input.def });
    }
    const [row] = await tx
      .update(workflowsTable)
      .set({ name: input.name, currentVersion: version, updatedAt: new Date() })
      .where(eq(workflowsTable.id, workflow.id))
      .returning();
    await syncSchedule(tx, context, workflow.id, input.def, { ...ask, now, privateTo: privateTo(current) });
    return row!;
  });
  // As `get` gives it: the editor keeps the saved workflow as its cached `get`. Saved, so its caller may change it.
  return { ...(await withSchedule(asReader(context), toWorkflow(row, input.def))), edits: true };
}

/** `version`: the one the steps were edited from; the save is refused once a newer one holds other steps. */
const UpdateInput = SaveInput.required({ id: true }).extend({ version: z.number().int().min(1).optional() });
const update = memberProcedure.input(UpdateInput).handler(({ input, context }) => save(context, input));

/** An agent's save, made only as an item of a proposal a person approved (`workflows_save`). */
const saveProcedure = memberProcedure.input(SaveInput).handler(({ input, context }) => save(context, input));

/**
 * Locks the workflow's schedule row, if any, before the workflow: the scheduler holds schedule
 * rows while it locks their workflows, so taking them in the other order could deadlock.
 */
async function lockSchedule(tx: Tx, workflowId: string) {
  await tx.select({ id: schedules.workflowId }).from(schedules).where(eq(schedules.workflowId, workflowId)).for("update");
}

/**
 * Keeps the workflow's `schedules` row with its trigger: created for a schedule, its times reset
 * only when the cron or timezone changed (a rename doesn't move the next fire), deleted for a
 * manual trigger. Its owner and key stay as they are whoever saves, but for the explicit acts
 * (`ownershipAfter`); a schedule added now is its maker's.
 */
async function syncSchedule(
  tx: Tx,
  context: Parameters<typeof ownershipAfter>[1],
  workflowId: string,
  def: WorkflowDef,
  { now, enabled, privateTo: owner = null, ...ask }: OwnershipAsk & { now: Date; enabled: false | undefined; privateTo?: string | null },
) {
  if (def.trigger.type !== "schedule") {
    await tx.delete(schedules).where(eq(schedules.workflowId, workflowId));
    await retireAccessHeld(tx, "workflow", [workflowId]);
    await stopWaiting(tx, workflowId);
    return;
  }
  const { cron, timezone } = def.trigger.field;
  const [existing] = await tx.select().from(schedules).where(eq(schedules.workflowId, workflowId));
  if (existing) await checkWaiting(tx, workflowId, ask);
  const own = await ownershipAfter(tx, context, existing ?? null, ask);
  // A Private workflow's schedule is its owner's alone: saved as anyone else's, it is refused.
  if (owner && own.ownerId !== owner) throw new ORPCError("FORBIDDEN", message("triggers.ownOnly"));
  const times =
    existing?.cron === cron && existing.timezone === timezone ? {} : { cron, timezone, nextFireAt: nextFireAfter(cron, timezone, now), lastCheckedAt: now };
  if (existing) {
    await tx
      .update(schedules)
      .set({ ...own, ...times, enabled })
      .where(eq(schedules.workflowId, workflowId));
    // Its missed times are given up (`lastCheckedAt` from now): so is what told of them.
    if ("lastCheckedAt" in times) await retireAccessHeld(tx, "workflow", [workflowId]);
    const owned = ownershipChanges(existing, own);
    if (Object.keys(owned).length)
      await recordAudit(tx, { ...calledBy(context), action: "trigger.workflowSchedule", resource: { type: "workflow", id: workflowId }, details: owned });
    return;
  }
  await tx.insert(schedules).values({ workflowId, ...own, enabled, cron, timezone, nextFireAt: nextFireAfter(cron, timezone, now), lastCheckedAt: now });
}

/** Pauses or resumes the workflow's schedule; resumed, it fires from now on (no catch-up for the pause). */
const setScheduleEnabled = memberProcedure.input(z.object({ id: z.string(), enabled: z.boolean() })).handler(async ({ input, context }) => {
  await find(context, input.id, "edit");
  const now = (context.now ?? (() => new Date()))();
  await context.db.transaction(async (tx) => {
    // The schedule first, then the workflow, in the order `remove` locks them.
    const [s] = await tx.select().from(schedules).where(eq(schedules.workflowId, input.id)).for("update");
    const workflow = await find(context, input.id, "edit", false, tx);
    await refuseWorkflow(tx, context, await defOf(tx, workflow.id, workflow.currentVersion), null);
    if (!s) throw new ORPCError("NOT_FOUND", message("workflows.noSchedule"));
    if (s.enabled === input.enabled) return;
    await checkWaiting(tx, input.id, { enabled: input.enabled });
    const resumed = input.enabled ? { nextFireAt: nextFireAfter(s.cron, s.timezone, now), lastCheckedAt: now } : {};
    if (input.enabled) await retireAccessHeld(tx, "workflow", [input.id]);
    await tx
      .update(schedules)
      .set({ enabled: input.enabled, ...resumed })
      .where(eq(schedules.workflowId, input.id));
  });
});

/**
 * Deletes the workflow, for whoever may change it, or oversees private items: archived, it no longer lists, opens or runs, its schedule
 * and its widgets go, and its runs stay as history. Refused while one of its runs is going.
 */
const remove = memberProcedure.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
  const oversees = !context.job && (await allowed(context, "oversee"));
  const level = oversees ? "oversee" : "edit";
  await find(context, input.id, level);
  await context.db.transaction(async (tx) => {
    await lockSchedule(tx, input.id);
    // Locked: a run starting now (which locks it to share) waits, then finds it archived; a change of who opens it, checked again.
    const workflow = await find(context, input.id, level, true, tx);
    if (workflow.archivedAt) return;
    await refuseWorkflow(tx, context, await defOf(tx, workflow.id, workflow.currentVersion), null);
    const [active] = await tx
      .select({ n: count() })
      .from(runsTable)
      .where(and(eq(runsTable.workflowId, input.id), inArray(runsTable.status, ["running", "waiting"])));
    if (active && active.n > 0) throw new ORPCError("CONFLICT", message("workflows.runGoing"));
    await tx.update(workflowsTable).set({ archivedAt: new Date() }).where(eq(workflowsTable.id, input.id));
    await tx.delete(schedules).where(eq(schedules.workflowId, input.id));
    await retireAccessHeld(tx, "workflow", [input.id]);
    await tx.delete(widgets).where(eq(widgets.workflowId, input.id));
    // By id alone: who deleted it, someone who oversees another person's Private one included, never its name.
    await recordAudit(tx, {
      ...calledBy(context),
      action: "workflow.deleted",
      resource: { type: "workflow", id: input.id },
      details: { access: workflow.access },
    });
  });
});

const list = memberProcedure.handler(async ({ context }) => {
  const rows = await context.db
    .select()
    .from(workflowsTable)
    .where(and(opens(context, "view"), isNull(workflowsTable.archivedAt)))
    .orderBy(desc(workflowsTable.updatedAt), asc(workflowsTable.id));
  return rows.map((w) => ({ id: w.id, name: w.name, access: w.access, version: w.currentVersion, updatedAt: w.updatedAt }));
});

/**
 * To who oversees private items, the workflows they can't open, other people's Private and Custom ones: that each is there, whose (`owner`
 * null once they may no longer open the workspace), when it was made and whether a run of it is going. Never its name; they may delete it.
 * Never a Job's read.
 */
/** Of a workflow's row, that the caller may not open it: an imported Private one with no owner yet included (`is not true`). */
const closedTo = (context: Parameters<typeof triggerReader>[0]) => sql`(${accessible("workflow", triggerReader(context), "view")}) is not true`;

const closedWorkflows = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
    const { db, access } = context;
    const going = sql<boolean>`exists (select 1 from ${runsTable} where ${runsTable.workflowId} = ${workflowsTable.id} and ${runsTable.status} in ('running', 'waiting'))`;
    const rows = await db
      .select({
        id: workflowsTable.id,
        ownerId: workflowsTable.ownerId,
        running: going,
        name: user.name,
        createdAt: workflowsTable.createdAt,
        listed: byListAt(workflowsTable.access),
      })
      .from(workflowsTable)
      .leftJoin(user, and(eq(user.id, workflowsTable.ownerId), hasRole(db, user.id, access.workspaceId)))
      .where(and(eq(workflowsTable.workspaceId, access.workspaceId), isNull(workflowsTable.archivedAt), closedTo(context)))
      .orderBy(asc(workflowsTable.createdAt), asc(workflowsTable.id));
    // `restricted`: a Custom one, which its list keeps from them, told apart from a Private one.
    return rows.map(({ id, name, running, createdAt, listed }) => ({
      id,
      owner: name === null ? null : { name },
      createdAt,
      running,
      ...(listed ? { restricted: true as const } : {}),
    }));
  });

/** Stops every run going of a workflow listed by `closedWorkflows`, for who oversees private items: then they may delete it. */
const stopClosed = permittedTo("oversee")
  .use(notJob)
  .input(z.object({ id: z.string() }))
  .handler(async ({ input, context }) => {
    const workflow = await find(context, input.id, "oversee");
    // Only one `closedWorkflows` lists: any other's runs are stopped by whoever started them (`mayStopRun`).
    const [closed] = await context.db
      .select({ id: workflowsTable.id })
      .from(workflowsTable)
      .where(and(eq(workflowsTable.id, workflow.id), closedTo(context)));
    if (!closed) throw new ORPCError("NOT_FOUND", message("workflows.notFound"));
    // Still closed as the runs are read, in the same statement, and again under their locks: one reopened meanwhile has its runs
    // stopped by their starters.
    const going = (db: Db | Tx, ids?: string[]) =>
      db
        .select({ id: runsTable.id })
        .from(runsTable)
        .innerJoin(workflowsTable, eq(workflowsTable.id, runsTable.workflowId))
        .where(
          and(
            eq(runsTable.workflowId, workflow.id),
            ids ? inArray(runsTable.id, ids) : undefined,
            inArray(runsTable.status, ["running", "waiting"]),
            closedTo({ ...context, db }),
          ),
        )
        .then((rows) => rows.map((r) => r.id));
    const { out } = await context.db.transaction(async (tx) => {
      const done = await context.engine.stopRuns(tx, await going(tx), (locked) => going(tx, locked));
      // Who stopped another person's runs, by the workflow's id alone.
      if (done.stopped.length)
        await recordAudit(tx, {
          ...calledBy(context),
          action: "workflow.runsStopped",
          resource: { type: "workflow", id: workflow.id },
          details: { jobs: done.stopped.length },
        });
      return done;
    });
    context.engine.settled(out);
  });

/** Whether the caller reads a run of the workflow that started on `version`. */
async function ranOn(context: Pick<InitialContext, "db" | "job"> & { actorId: string }, workflowId: string, version: number) {
  const [run] = await context.db
    .select({ id: runsTable.id })
    .from(runsTable)
    .where(and(eq(runsTable.workflowId, workflowId), eq(runsTable.version, version), readableRun(asReader(context))))
    .limit(1);
  return !!run;
}

/** The workflow with its current definition, or the definition of `version` (what a run started on). */
const get = memberProcedure.input(z.object({ id: z.string(), version: z.number().int().min(1).optional() })).handler(async ({ input, context }) => {
  // A version asked for is a run's: its history reads on once the workflow is deleted.
  const row = await find(context, input.id, "view", input.version !== undefined);
  const version = input.version ?? row.currentVersion;
  if (version > row.currentVersion) throw new ORPCError("NOT_FOUND", message("workflows.versionNotFound"));
  // An earlier version, to whoever reads a run that started on it: it may have been saved while the workflow was Private.
  if (version !== row.currentVersion && !(await ranOn(context, row.id, version))) throw new ORPCError("NOT_FOUND", message("workflows.versionNotFound"));
  const def = await defOf(context.db, row.id, version);
  const shown = shownDef(def, await hiddenTables(context.db, tableCaller(context), tableIdsOf(def)));
  // Whether the caller may change it: View opens and runs it, no more.
  const edits = await hasLevel(triggerReader(context), context.access.workspaceId, { kind: "workflow", id: row.id }, "edit");
  return { ...(await withSchedule(asReader(context), toWorkflow(row, shown))), version, edits };
});

export const workflows = { create, update, save: saveProcedure, delete: remove, list, get, closed: closedWorkflows, stopClosed, setScheduleEnabled };

// Runs

/** Changing a run is its person's alone, whoever else reads it (`readableRun`). */
export async function requireOwnedRun(context: RunReader, runId: string) {
  const [row] = await context.db
    .select()
    .from(runsTable)
    .where(and(eq(runsTable.id, runId), eq(runsTable.ownerId, context.ownerId), readableRun(context)));
  if (!row) throw runNotFound();
  return row;
}

/**
 * A question as a run shows it. Keep proposal scope after a decision so the conversation
 * retains what was approved or declined; authorization still depends on question status. Its
 * items go to whoever reads the run, its decision to its addressee alone (`QuestionFlow.answer`).
 * `waitsFor`: on one that waits for someone else than the reader, that person's id, or null for an agent.
 * `answeredBy`: "you", another person's id, or the agent's name. `consultRunId`: the Job a consult made, in the same
 * conversation. `waitingSince`, `takeOver`: for a reader who manages the workspace, since when an item waits on someone else, and whether they may take it over (`waitOf`). A Job is told none of these, nor who passed or took over an item (`escalation.by`), by name while they may open the workspace.
 */
export async function runQuestion(
  db: Db,
  reader: Parameters<typeof proposalView>[1],
  { addresseeId, answeredBy, consultRunId, escalation, ...q }: ReturnType<typeof questionView>,
  secrets?: SecretBox,
) {
  const moved =
    typeof reader === "string" && escalation?.by
      ? { reason: escalation.reason, by: await memberName(db, escalation.by, sql`(select workspace_id from runs where id = ${q.runId})`) }
      : {};
  const by =
    answeredBy?.type === "user"
      ? answeredBy.userId === reader
        ? ("you" as const)
        : { userId: answeredBy.userId }
      : answeredBy?.type === "agent"
        ? { name: answeredBy.name }
        : null;
  return {
    ...q,
    ...(escalation ? { escalation: { addresseeId: escalation.addresseeId, hop: escalation.hop, ...moved } } : {}),
    ...(addresseeId !== undefined && addresseeId !== reader ? { waitsFor: addresseeId } : {}),
    // A manager's read of an item that waits on someone else: since when, and whether they may take it over now.
    ...(typeof reader === "string" && addresseeId !== undefined && addresseeId !== reader ? await waitOf(db, reader, q.id) : {}),
    ...(typeof reader === "string" && by ? { answeredBy: by } : {}),
    ...(typeof reader === "string" && consultRunId ? { consultRunId } : {}),
    proposal: q.proposalId ? await proposalView(db, reader, q.proposalId) : null,
    // A publish_branch Approval's: the staged push it lands, from the server's row.
    publish: await publishCard(db, q),
    // A queue_merge Approval's, for a person: the pull request as GitHub shows it now.
    ...(typeof reader === "string" && secrets ? await mergeOf(db, secrets, q) : {}),
  };
}

/** A queue_merge Approval's pull request, read on GitHub now, as `{ merge }`; nothing for any other question. */
async function mergeOf(db: Db, secrets: SecretBox, q: Parameters<typeof mergeCard>[2]) {
  const merge = await mergeCard(db, secrets, q);
  return merge ? { merge } : {};
}

async function readRun(context: RunReader, runId: string) {
  const [run] = await context.db
    .select()
    .from(runsTable)
    .where(and(eq(runsTable.id, runId), readableRun(context)));
  if (!run) throw runNotFound();
  return run;
}

/**
 * The Jobs that started these runs, by their triggers, and that the reader can't open: a private conversation's no
 * longer starts one nor says it consults, but rows made before that name it, in the trigger and in the steps it fed.
 */
async function hiddenJobs(reader: RunReader, triggers: RunTrigger[]): Promise<string[]> {
  const named = triggers.flatMap((t) => {
    if (t.type === "event" && t.outputs.table_id === JOB) return t.outputs.job_id ?? [];
    return (t.type === "consult" && t.outputs.asking_job_id) || [];
  });
  const readable = await readableIds(reader, named);
  return named.filter((id) => !readable.has(id));
}
const withoutJobs = (text: string, hidden: string[]) => hidden.reduce((left, id) => left.replaceAll(id, "(private)"), text);
const outputsWithoutJobs = (outputs: Record<string, string>, hidden: string[]) =>
  Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, withoutJobs(value, hidden)]));
/** A run and a step as their reader sees them: without the ids `hidden` (`hiddenJobs`). */
function shownRun(run: ReturnType<typeof runView>, hidden: string[]) {
  const { trigger } = run;
  return hidden.length && "outputs" in trigger ? { ...run, trigger: { ...trigger, outputs: outputsWithoutJobs(trigger.outputs, hidden) } } : run;
}
function shownStep(step: ReturnType<typeof stepView>, hidden: string[]) {
  if (!hidden.length) return step;
  return {
    ...step,
    outputs: step.outputs && outputsWithoutJobs(step.outputs, hidden),
    prompt: step.prompt && withoutJobs(step.prompt, hidden),
  };
}

/** Hydrate only an authorized run. The actor's own permissions still apply to related proposals. */
/** Its calls whose outcome is unknown (`tool_effects`): the tool and the action, never what was sent; whether a person was asked. */
/** Who `mayKnow` reads a Job's calls for: its person, or nobody for a Job. */
const callReader = (reader: RunReader) => (reader.job ? null : reader.ownerId);

const uncertainLine = async (reader: RunReader, runId: string) =>
  (await uncertainOf(reader.db, runId, callReader(reader))).map((u) => ({
    id: u.id,
    tool: u.toolName,
    action: u.action,
    at: u.startedAt,
    ...(u.questionId ? { asked: true as const } : {}),
  }));

async function snapshot(reader: RunReader & { secrets?: SecretBox }, run: typeof runsTable.$inferSelect) {
  const { db, ownerId } = reader;
  const runId = run.id;
  const [steps, transcript, asked, queued] = await Promise.all([
    db.select().from(stepRuns).where(eq(stepRuns.runId, runId)),
    db.select(messageRow).from(messages).where(eq(messages.runId, runId)).orderBy(asc(messages.position)),
    db.select().from(questions).where(eq(questions.runId, runId)).orderBy(asc(questions.createdAt)),
    ownerId !== run.ownerId
      ? []
      : db
          .select()
          .from(chatQueue)
          .where(and(eq(chatQueue.runId, runId), inArray(chatQueue.state, ["pending", "failed"])))
          .orderBy(asc(chatQueue.position)),
  ]);
  // A workflow run keeps no def: its version's says whether its chat can continue.
  const def = await definitionOf(db, run);
  const hidden = await hiddenJobs(reader, [run.trigger]);
  // What its person is asked apart is about their own account: told to them alone.
  const theirs = ownerId === run.ownerId && !reader.job;
  // Nor one about a call made with another's private account (`mayKnow`), whoever the Job's person is now.
  const others = await askedAboutOthers(
    db,
    asked.map((q) => q.id),
    callReader(reader),
  );
  const told = asked.filter(isRunBound).filter((q) => (theirs || !q.apart) && !others.has(q.id));
  const uncertain = await uncertainLine(reader, runId);
  return {
    ...(uncertain.length ? { uncertain } : {}),
    run: shownRun(runView(run, def), hidden),
    steps: steps.map((s) => shownStep(stepView(s), hidden)),
    messages: transcript.map(messageView),
    queue: queued.map(queuedView),
    // Each with its step's state (`recovery`), and, for the reader, read now, whether it is theirs to consent to.
    questions: await Promise.all(
      told.map((q) => {
        const step = steps.find((s) => s.id === q.stepRunId);
        return runQuestion(
          db,
          ownerId,
          { ...questionView(q, step), ...(awaitsConsentOf(q, step, ownerId) ? { yoursToConsent: true as const } : {}) },
          reader.secrets,
        );
      }),
    ),
  };
}

/**
 * The rows a `changed` event names, as they are now and in the order named, each as the row event
 * the engine would publish: none for a row of another run than `runId`. Undefined once a named
 * row is gone. What the reader may see of them is checked as they go out, like any row event.
 */
async function reread(db: Db, runId: string, rows: Extract<RunEvent, { type: "changed" }>["rows"]): Promise<RowEvent[] | undefined> {
  const events: RowEvent[] = [];
  for (const { kind, id } of rows) {
    if (kind === "run") {
      const [run] = await db.select().from(runsTable).where(eq(runsTable.id, id));
      if (!run) return undefined;
      if (run.id === runId) events.push({ type: "run", run: runView(run, await definitionOf(db, run)) });
    } else if (kind === "step") {
      const [step] = await db.select().from(stepRuns).where(eq(stepRuns.id, id));
      if (!step) return undefined;
      if (step.runId === runId) events.push({ type: "step", step: stepView(step) });
    } else if (kind === "message") {
      const [row] = await db.select(messageRow).from(messages).where(eq(messages.id, id));
      if (!row) return undefined;
      if (row.runId === runId) events.push({ type: "message", message: messageView(row) });
    } else if (kind === "question") {
      const [q] = await db.select().from(questions).where(eq(questions.id, id));
      if (!q) return undefined;
      if (q.runId !== runId) continue;
      // With its step's state (`recovery`), as `snapshot` reads it.
      const [step] = q.stepRunId ? await db.select().from(stepRuns).where(eq(stepRuns.id, q.stepRunId)) : [];
      events.push({ type: "question", question: questionView(runBound(q), step) });
    } else {
      const [item] = await db.select().from(chatQueue).where(eq(chatQueue.id, id));
      if (!item) return undefined;
      if (item.runId === runId) events.push({ type: "queued", queued: queuedView(item) });
    }
  }
  return events;
}

export function engineError(err: unknown): never {
  if (!(err instanceof EngineError)) throw err;
  const code = { NOT_FOUND: "NOT_FOUND", INVALID: "BAD_REQUEST", CLOSED: "CONFLICT", NOT_PENDING: "CONFLICT", STOPPED: "CONFLICT", FORBIDDEN: "FORBIDDEN" }[
    err.code
  ];
  throw new ORPCError(code, passOn(err));
}

const start = memberProcedure.input(z.object({ workflowId: z.string(), chatSelection: ChatSelection.optional() })).handler(async ({ input, context }) => {
  const workflow = await find(context, input.workflowId, "view");
  const def = await defOf(context.db, workflow.id, workflow.currentVersion);
  const [issue] = await runIssues(context.db, workflow.workspaceId, def, privateTo(workflow));
  if (issue) {
    // On a table the caller may not open, its words would name it: a manager reads them.
    const at = def.steps.find((s) => s.id === issue.nodeId);
    const table = stepTable(at);
    if (table) await refuseNaming(context.db, context, [table], "data.table.managersOnlyUse");
    throw new ORPCError("BAD_REQUEST", message(issue.message.key, issue.message.values));
  }
  if (context.job && input.chatSelection) throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
  // Asked again here: the workflow may have changed since the page was approved.
  if (context.fromPage && def.trigger.field.type === "chat") throw new ORPCError("FORBIDDEN", message("pages.notAllowed"));
  const runId = await context.engine
    // A page's start is its presser's own, as by hand; a Job's run follows that Job (`ownActor`).
    .startRun(workflow.id, context.actorId, input.chatSelection, context.auditCall, context.job ? { job: context.job.runId } : { own: true })
    .catch(engineError);
  if (def.trigger.field.type !== "chat") return { runId };
  const [chat] = await context.db
    .select({ sessionId: stepRuns.sessionId })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, def.trigger.field.id)));
  return { runId, ...(chat?.sessionId ? { chatSessionId: chat.sessionId } : {}) };
});

/**
 * Adds a person's words to a running or waiting Job that runs for them (`takesContext`): kept in its record as theirs, its agent
 * reads them at its next turn. Their own alone: anyone else is refused as for a run not there. It never answers an Approval,
 * nor lifts a hold, a budget, a checkpoint, a wait or a stop (`Engine.addContext`).
 */
const addContext = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), text: ChatText }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    // The Job's own organization, whichever workspace the request names: one its install refuses takes nothing.
    const place = await placeOfRun(context.db, input.runId);
    if (place) refuseOrganization(context.db, place.organizationId);
    return context.engine.addContext(input.runId, context.actorId, input.text).catch(engineError);
  });

const setChatSelection = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), chatSelection: ChatSelection }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    await context.engine.setChatSelection(input.runId, input.chatSelection, context.actorId).catch(engineError);
  });

const sendChat = memberProcedure
  .input(
    z.object({
      runId: z.string(),
      text: ChatText,
      continueChat: z.boolean().optional(),
      skillId: z.string().max(64).optional(),
      attachmentIds: z.array(z.string().max(64)).max(MAX_RESULT_FILES).optional(),
      /** The Approvals waiting in the conversation as the person wrote: the message answers them, and approves none. */
      answers: z.array(z.string().max(64)).max(100).optional(),
      /** The agent's hash its page had when it said that it was updated (`runs.agentUpdated`): said once, it goes. One made since is said after the message. */
      updateSeen: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const run = await requireOwnedRun(asReader(context), input.runId);
    if (context.job && input.skillId) throw new ORPCError("FORBIDDEN", message("workflows.ownerSkill"));
    if (context.job && input.answers?.length) throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
    // Files held for the owner (`files.hold`) go only with the owner's own message.
    if (context.job && input.attachmentIds?.length) throw new ORPCError("FORBIDDEN", message("data.file.agentOnly"));
    // Their first message here: the agent is as they find it. Kept before it goes, so that two sent at once both have it.
    const found = run.agentPrint === null && !context.job ? await agentPrint(context.db, run, await definitionOf(context.db, run)) : null;
    if (found) await keepPrint(context.db, run.id, found, true);
    const sent = await context.engine
      .replyChat(input.runId, {
        text: input.text,
        skillId: input.skillId,
        attachmentIds: input.attachmentIds ?? [],
        continueChat: !context.job && !!input.continueChat,
        answers: input.answers,
      })
      .catch(engineError);
    if (input.updateSeen && !context.job) await keepPrint(context.db, run.id, input.updateSeen, false);
    return sent;
  });

/** The owner sends a pending queued message now, into the agent's running turn (`Engine.steerQueued`). */
const steerQueued = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), queuedId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    await context.engine.steerQueued(input.runId, input.queuedId).catch(engineError);
  });

/** The owner changes a message queued while the chat was busy, while it is still pending. */
const editQueued = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), queuedId: z.string().max(64), text: ChatText }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    await context.engine.editQueued(input.runId, input.queuedId, input.text).catch(engineError);
  });

/** The owner takes back a queued message not sent yet (pending, or failed). */
const removeQueued = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), queuedId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    await context.engine.removeQueued(input.runId, input.queuedId).catch(engineError);
  });

const interruptChat = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string(), turnId: z.string().min(1).max(256) }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    return context.engine.interruptChat(input.runId, input.turnId).catch(engineError);
  });

/** Whether the person, holding `role` in the run's workspace, stops other people's Jobs there: a Job stops none, whoever its person is. */
const stopsOthers = async (context: Pick<InitialContext, "db" | "job">, workspaceId: string, userId: string, role: Role | null) =>
  !context.job && (await can(context.db, workspaceId, userId, "budgets", role));

/**
 * Stops a run or a Job still going: its open steps fail with "Stopped" and its sessions end. Its person's, or, for a
 * person who manages the run's workspace, any Job but another person's conversation, what it consulted or, while
 * they may open the workspace, their workflow run (`mayStopRun`); to who oversees private items, a Job they can't open too (`closedJobs`).
 */
const stop = memberProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) => {
  await requireStoppable(context, input.runId, true);
  await context.engine.stopRun(input.runId).catch(engineError);
});

type StopContext = Pick<InitialContext, "db" | "job"> & { actorId: string; access: { workspaceId: string; userId: string | null; role: Role | null } };

/**
 * The Jobs still going in the reader's workspace, in no conversation, that they can't open for a restricted item each used (`limitsOpen`):
 * what they may stop unseen while they oversee private items (`runs.closed`), as nobody who can open such a Job may be left to answer or stop it.
 */
const closedJobs = (context: StopContext) => {
  const workspace = sql`${runsTable.workspaceId}`;
  const open = limitsOpen({ db: context.db, ownerId: context.actorId }, runsTable, workspace);
  return and(
    eq(runsTable.workspaceId, context.access.workspaceId),
    eq(runsTable.source, "agent"),
    isNull(runsTable.conversationId),
    inArray(runsTable.status, ACTIVE_RUN),
    // Closed by what it used alone: a managers' record stays its managers', as `readableRun` keeps it.
    or(not(runsTable.managersOnly), isManager(context.db, context.actorId, runsTable.workspaceId)),
    sql`(${open}) is not true`,
  );
};

/**
 * To who oversees private items, the Jobs still going they can't open (`closedJobs`): that each is there, when it started, its status, what it cost and
 * whether it is paused, nothing else; they may stop it (`stop`). Never a Job's read.
 */
const closed = permittedTo("oversee")
  .use(notJob)
  .handler(async ({ context }) => {
    // Under one snapshot: a Job marked for managers meanwhile tells nothing since.
    const { rows, marks } = await inSnapshot(context.db, async (tx) => {
      const rows = await tx
        .select({ id: runsTable.id, status: runsTable.status, createdAt: runsTable.createdAt })
        .from(runsTable)
        .where(closedJobs({ ...context, db: tx }))
        // Every one, unpaged: each is a Job still going, so as many as the workspace runs at once.
        .orderBy(desc(runsTable.createdAt), desc(runsTable.id));
      return {
        rows,
        marks: await runMarks(
          tx,
          rows.map((r) => r.id),
        ),
      };
    });
    return rows.map((r) => ({ ...r, ...marks.get(r.id)! }));
  });

/** Who may stop the run (`stop`): anyone else is told it doesn't exist. `closed`: one of `closedJobs` too, to who oversees private items. */
async function requireStoppable(context: StopContext, runId: string, closed = false): Promise<void> {
  const [run] = await context.db
    .select({ workspaceId: runsTable.workspaceId })
    .from(runsTable)
    .where(and(eq(runsTable.id, runId), readableRun(asReader(context))));
  if (!run && closed && !context.job && (await allowed(context, "oversee"))) {
    const [unseen] = await context.db
      .select({ id: runsTable.id })
      .from(runsTable)
      .where(and(eq(runsTable.id, runId), closedJobs(context)));
    if (unseen && (await mayStopRun(context.db, { id: context.actorId, manages: true }, runId))) return;
  }
  // The role the request holds counts in its own workspace only: a manager here manages no other workspace's Jobs.
  const role = run?.workspaceId === context.access.workspaceId ? context.access.role : null;
  if (!run || !(await mayStopRun(context.db, { id: context.actorId, manages: await stopsOthers(context, run.workspaceId, context.actorId, role) }, runId)))
    throw runNotFound();
}

/** Stops one helper of a Job still going, its session going on: whoever may stop the Job, by the same check (`stop`). */
const stopHelper = memberProcedure.input(z.object({ runId: z.string(), helperId: z.string().max(64) })).handler(async ({ input, context }) => {
  await requireStoppable(context, input.runId);
  return context.engine.stopHelper({ ...input, userId: context.actorId }).catch(engineError);
});

/** Who may end the run's wait or move its deadline: who may stop it, but only its subscriber on a personal subscription (`mayContinueWait`). */
async function requireContinuable(context: StopContext, { runId, waitId }: { runId: string; waitId: string }): Promise<void> {
  const [run] = await context.db
    .select({ workspaceId: runsTable.workspaceId })
    .from(runsTable)
    .where(and(eq(runsTable.id, runId), readableRun(asReader(context))));
  const role = run?.workspaceId === context.access.workspaceId ? context.access.role : null;
  if (
    !run ||
    !(await mayContinueWait(context.db, { id: context.actorId, manages: await stopsOthers(context, run.workspaceId, context.actorId, role) }, runId, waitId))
  )
    throw runNotFound();
}

const WaitRef = z.object({ runId: z.string().max(64), waitId: z.string().max(64) });

/**
 * Go on now: whoever may continue its wait (`mayContinueWait`) ends it at once, with no confirmation (it spends a turn, nothing else); its agent is
 * told a person had it go on (`Engine.endWait`). One that settled or was replaced meanwhile: CONFLICT, nothing changed.
 */
const goOn = memberProcedure
  .use(notJob)
  .input(WaitRef)
  .handler(async ({ input, context }) => {
    await requireContinuable(context, input);
    if (!(await context.engine.endWait(input.waitId, input.runId, context.actorId))) throw new ORPCError("CONFLICT", message("jobs.waitEnded"));
  });

/** Whoever may continue its wait (`mayContinueWait`) moves its deadline: after now, and at most 90 days after the wait began (`Engine.moveDeadline`). */
const changeDeadline = memberProcedure
  .use(notJob)
  .input(WaitRef.extend({ dueAt: z.iso.datetime({ offset: true }) }))
  .handler(async ({ input, context }) => {
    await requireContinuable(context, input);
    const moved = await context.engine.moveDeadline(input.waitId, input.runId, new Date(input.dueAt), context.actorId);
    if (moved === "gone") throw new ORPCError("CONFLICT", message("jobs.waitEnded"));
    if (moved === "invalid") throw new ORPCError("BAD_REQUEST", message("jobs.waitDeadline"));
  });

const runInput = z.object({ runId: z.string() });
/**
 * What the reader may do on the run: manage it (its person: its chat, its Audit), stop it (`canStop`, as `stop`
 * checks: its person, or a person who manages its workspace, `mayStopRun`), end its wait or move its deadline (`canContinueWait`, `mayContinueWait`), and see to its failure (`jobs/failures.ts`): when it was acknowledged and by whom, and
 * whether they may acknowledge it now (`mayAcknowledge`), and its links to its run again (`rerunLinks`). `startedBy`: the name of its person to anyone else,
 * null once they may no longer open its workspace.
 * With who reads the conversation it is in (`sharingOf`), and `consultPlan`, what a consult under it waits for at its
 * person's plan limit, as that consult's own step says it (`consultPlanHold`), and `waitsForRunner`, the name of a runner that isn't connected which it needs to go on (`awaitedRunner`): no change of the run
 * itself tells either. Polled by the run page and the chat page, so what changed
 * elsewhere shows there. `workspaceId`: the run's own, which the page that opened it may not be in.
 * `managersOnly`: it is a managers' record, which only they are answered. `narrowed`: it opened a repository that isn't
 * public, and its runner said its session is narrowed to the package registries and Dispand (`jobNarrowed`).
 */
const access = signedInProcedure.input(runInput).handler(async ({ input, context }) => {
  return inReadableRun(context, input.runId, async (run, place) => {
    const failure = await failureOf(context.db, input.runId);
    // Only whoever may see to a failure sees who did and when;
    // a Job never does (`runs.acknowledge` refuses it).
    const role = await authorize(context.db, context.ownerId, place.organizationId, place.workspaceId);
    const may = !!failure && !context.job && (await mayAcknowledge(context.db, place.workspaceId, run, context.ownerId, role));
    const [starter] =
      run.ownerId && run.ownerId !== context.ownerId
        ? await context.db
            .select({ name: user.name })
            .from(user)
            .where(and(eq(user.id, run.ownerId), hasRole(context.db, run.ownerId, place.workspaceId)))
        : [];
    const consultPlan = await consultPlanHold(context.db, run);
    const waitsForRunner = run.finishedAt ? null : await awaitedRunner(context.db, context.hub, run.id);
    const narrowed = await jobNarrowed(context.db, run.id);
    // Whether context may be added to it (`runs.addContext`), by its person alone; whether it goes on their own subscription,
    // which the page says to anyone else as why they can't.
    const open = takesContext(run) && (await jobStepOpen(context.db, run.id));
    const others = await stopsOthers(context, place.workspaceId, context.ownerId, role);
    return {
      workspaceId: place.workspaceId,
      managersOnly: run.managersOnly,
      canManage: run.ownerId === context.ownerId,
      canStop: await mayStopRun(context.db, { id: context.ownerId, manages: others }, run.id),
      canContinueWait: await mayContinueWait(context.db, { id: context.ownerId, manages: others }, run.id),
      takesContext: open,
      canAddContext: !context.job && run.ownerId === context.ownerId && open,
      // Named use of a person's subscription is theirs and their managers' to know: anyone else reads the general line.
      onSubscription: open && (run.ownerId === context.ownerId || others) && (await onOwnSubscription(context.db, run)),
      unreadContext:
        run.finishedAt && run.source === "agent" && run.conversationId === null && !context.job ? await unreadContext(context.db, run.id, context.ownerId) : [],
      startedBy: starter?.name ?? null,
      acknowledged: may && failure?.at ? { at: failure.at, by: failure.by } : null,
      canAcknowledge: may && !!failure?.open,
      rerun: await rerunLinks(context, run, may),
      conversation: await sharingOf(context.db, run, context.ownerId),
      ...(consultPlan ? { consultPlan } : {}),
      ...(waitsForRunner === null ? {} : { waitsForRunner }),
      ...(narrowed ? { narrowed } : {}),
    };
  });
});

/** The run as it is; its own person's conversation also with what it read of their others (`privateReadsOf`) and the runners that keep a copy (`conversationRunners`), which nobody else is told. */
const getRun = signedInProcedure.input(runInput).handler(({ input, context }) =>
  inReadableRun(context, input.runId, async (run) => {
    const theirs = run.conversationId === run.id && run.ownerId === context.ownerId && !context.job;
    return {
      ...(await snapshot(context, run)),
      ...(theirs
        ? { privateReads: await privateReadsOf(context.db, run.id), runners: await conversationRunners(context.db, run, await definitionOf(context.db, run)) }
        : {}),
    };
  }),
);

/** Whether the person's conversation goes elsewhere from now on (`movedOf`); null for anyone else, who doesn't write there. Polled by the open chat. */
const moved = signedInProcedure
  .input(runInput)
  .handler(({ input, context }) =>
    inReadableRun(context, input.runId, async (run) =>
      run.ownerId === context.ownerId && !context.job ? movedOf(context.db, run, await definitionOf(context.db, run)) : null,
    ),
  );

/** Its agent's hash if it was updated since the person's last message in their conversation; null if not, and for anyone else. Polled by the open chat. */
const agentUpdated = signedInProcedure
  .input(runInput)
  .handler(({ input, context }) =>
    inReadableRun(context, input.runId, async (run) =>
      run.ownerId === context.ownerId && !context.job ? updatedIn(context.db, run, await definitionOf(context.db, run)) : null,
    ),
  );

/**
 * Each started step's instructions as its session started with them, while the agent they came from still exists: a
 * deleted one's go with it, someone else's private one's aren't told, as did another person's own Stem (`0186_one_stem_per_workspace`), whose workflow runs
 * members still read. Memory, which may be private, skills and the harness's own are added as they are sent.
 */
const instructions = signedInProcedure.input(runInput).handler(({ input, context }) =>
  inReadableRun(context, input.runId, async (run) => {
    const { db } = context;
    const def = await definitionOf(db, run);
    const steps = await db.select().from(stepRuns).where(eq(stepRuns.runId, run.id));
    const of = await Promise.all(steps.map((s) => stepAgentId(db, { ...run, def }, s.nodeId)));
    const ids = of.filter((id) => id !== undefined);
    const found = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, run.workspaceId), inArray(agents.id, ids), openAgent({ db, ownerId: context.ownerId, job: context.job })));
    const live = new Set(found.map((a) => a.id));
    const hidden = await hiddenJobs(context, [run.trigger]);
    return steps.flatMap<{ stepRunId: string; text: string | null }>((s, i) => {
      const known = live.has(of[i]!);
      const text = s.start?.systemPrompt;
      if (text && known) return [{ stepRunId: s.id, text: withoutJobs(text, hidden) }];
      // `null`: a session ran, and its instructions are no longer told, its agent gone or the run's content removed.
      // Whether a gone agent's were empty is not told either.
      // A session ran if its step has a harness or still names an agent, or is a Job's (always an agent's): a workflow
      // step may lose its harness, and a Job loses its agent and then its harness.
      const gone = s.start ? !known : run.contentRemovedAt && s.startedAt && (s.harnessId || of[i] || run.source === "agent");
      return gone ? [{ stepRunId: s.id, text: null }] : [];
    });
  }),
);

/** A placeholder where a condition takes an id: the prepared statement fills it in at each call. */
const slot = (name: string) => sql.placeholder(name) as unknown as string;
/**
 * In one statement, in the run's place: whether its reader still holds a role there (`authorize`),
 * and whether `readableRun` still lets them read the run. No row: the run is no longer there. A
 * Job's reads are another shape (`readableRun`), so another statement.
 */
const viewOf = (db: Db | Tx, job: boolean) =>
  db
    .select({
      admitted: sql<boolean>`${hasRole(db, slot("ownerId"), slot("workspaceId"), slot("organizationId"))}`,
      readable: sql<boolean>`(${readableRun({ db, ownerId: slot("ownerId"), job: job ? { runId: slot("jobId"), agentId: slot("agentId"), ownerId: slot("ownerId"), workspaceId: slot("workspaceId") } : undefined })}) is true`,
      ownerId: runsTable.ownerId,
    })
    .from(runsTable)
    .where(and(eq(runsTable.id, slot("runId")), eq(runsTable.workspaceId, slot("workspaceId"))));
const personView = prepared("runs.view", (db) => viewOf(db, false));
const jobView = prepared("runs.view.job", (db) => viewOf(db, true));
const readerOfRun = ({ db, ownerId, job }: RunReader, runId: string, place: { organizationId: string; workspaceId: string }) =>
  job ? jobView(db, { runId, ownerId, ...place, jobId: job.runId, agentId: job.agentId }) : personView(db, { runId, ownerId, ...place });

/** The run as it is, then every change to it while the client listens. */
const stream = signedInProcedure.input(runInput).handler(async function* ({ input, context, signal }) {
  // Before every read, the person's access, live. At the first, the run's workspace under SYSTEM,
  // then their membership there under them alone. A run never moves: once admitted, each next
  // read re-admits them and checks the run in that workspace, in one statement (`readerOfRun`).
  let place: { organizationId: string; workspaceId: string } | undefined;
  const admit = async () => {
    if (place) {
      const at = place;
      const [view] = await inScope({ userId: context.ownerId, ...at }, () => readerOfRun(context, input.runId, at));
      if (!view?.admitted) throw runNotFound();
      return { ...at, view };
    }
    const placed = await placeOfRun(context.db, input.runId);
    if (!placed || !(await authorize(context.db, context.ownerId, placed.organizationId, placed.workspaceId))) throw runNotFound();
    place = placed;
    return { ...placed, view: undefined };
  };
  const scoped = <T>(read: (admitted: Awaited<ReturnType<typeof admit>>) => Promise<T>) => inStreamScope(context, admit, read);
  // Subscribed before the snapshot is read, so no change falls between them. A client that falls
  // more than STREAM_BUFFER changes behind gets a fresh snapshot instead: nothing is dropped unseen.
  const queue: RunEvent[] = [];
  let behind = false;
  let wake: (() => void) | undefined;
  const unsubscribe = context.engine.events.subscribe(input.runId, (change) => {
    if (queue.length >= STREAM_BUFFER) {
      behind = true;
      queue.length = 0;
    } else if (!behind) queue.push(change);
    wake?.();
  });
  const stop = () => wake?.();
  signal?.addEventListener("abort", stop);
  // What started the run never changes: kept from the snapshot, for the rows that come after it.
  let trigger: RunTrigger;
  const whole = () =>
    scoped(() =>
      stillReadable(context, input.runId, async () => {
        const run = await readRun(context, input.runId);
        trigger = run.trigger;
        return snapshot(context, run);
      }),
    );
  try {
    yield { type: "snapshot" as const, ...(await whole()) };
    while (!signal?.aborted) {
      if (behind) {
        behind = false;
        yield { type: "snapshot" as const, ...(await whole()) };
      } else if (queue.length > 0) {
        const change = queue.shift()! satisfies RunEvent;
        // A call whose outcome is unknown recorded or settled: the line, read again as this reader may see it.
        if (change.type === "effects") {
          const uncertain = await scoped(async ({ view }) => {
            if (!view?.readable) throw runNotFound();
            // Checked again after it is read: sharing ended meanwhile gives nothing recorded since (`stillReadable`).
            return stillReadable(context, input.runId, () => uncertainLine(context, input.runId));
          });
          yield { type: "effects" as const, uncertain };
          continue;
        }
        if (change.type === "changed") {
          // Rows changed elsewhere, read again: each then goes out as a row event, checked like
          // any other. One gone takes a fresh snapshot.
          const rows = await scoped(() => reread(context.db, input.runId, change.rows));
          // Fallen behind meanwhile: the snapshot that comes next is newer than these rows.
          if (behind) continue;
          if (rows) queue.unshift(...rows);
          else {
            behind = true;
            queue.length = 0;
          }
          continue;
        }
        // A row event comes after the snapshot, so `admit` has checked the run (fails closed otherwise).
        const out = await scoped(async ({ view }) => {
          if (!view?.readable) throw runNotFound();
          const others = view.ownerId !== context.ownerId;
          if (others && (change.type === "queued" || (change.type === "question" && change.question.apart))) return null;
          if (change.type === "question" && (await askedAboutOthers(context.db, [change.question.id], callReader(context))).size) return null;
          if (change.type === "question") return { ...change, question: await runQuestion(context.db, context.ownerId, change.question, context.secrets) };
          if (change.type === "run") return { ...change, run: shownRun(change.run, await hiddenJobs(context, [trigger])) };
          if (change.type === "step") return { ...change, step: shownStep(change.step, await hiddenJobs(context, [trigger])) };
          return change;
        });
        if (out) yield out;
      } else
        await untilRefused(
          context,
          () => place?.organizationId ?? "",
          () => scoped(async () => {}),
          new Promise<void>((resolve) => (wake = resolve)),
        );
    }
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", stop);
  }
});

/** How many changes a run stream holds for a slow client before it resynchronizes it. */
export const STREAM_BUFFER = 1000;

/** How many runs `runs.list` gives at a time. */
export const RUNS_PAGE = 50;

/**
 * Where the next page of runs starts: the last run's `created_at` as PostgreSQL prints it (a
 * JavaScript date would lose its microseconds, and skip the runs of that millisecond) and its id.
 */
const RunCursorFields = z.object({
  // A real instant PostgreSQL takes: a date that rolls over (30 February) or year 0 would fail its cast instead.
  at: z
    .string()
    .regex(/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    .refine((at) => new Date(at).toISOString().slice(0, 19) === at.slice(0, 19)),
  id: z.string().regex(/^[\w-]{1,200}$/),
});
const RunCursor = z
  .string()
  .max(400)
  .transform((cursor, ctx) => {
    try {
      return RunCursorFields.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid cursor" });
      return z.NEVER;
    }
  });

/**
 * The latest runs of one workflow, the latest Jobs of one agent or of one trigger, or the latest
 * runs of both kinds when none is given, of those the reader may read (`readableRun`) in the
 * workspace it is called in: `RUNS_PAGE` at a time, newest first, and when more follow, the last
 * run carries `next`, the next page's `cursor`. `mine` keeps the reader's own, as everything that
 * reopens a run asks; else `startedBy` names the person of one that isn't theirs, while they may open the workspace.
 * `kind: "chat"` keeps the Jobs that are conversations (their own definition opens with a chat);
 * `status` keeps those that ended one way, as an agent's record counts them (`jobs/counts.ts`); `from` and `to`, those that
 * started from one instant until before the other. `jobsOnly` leaves out conversations and consults, as the record does.
 * `underWay` keeps those still running or waiting (`ACTIVE_RUN`), as the sidebar lists an agent's work under way.
 * `title` is the first words of a conversation's first message, null before it has one.
 * `waitingOn` and `consultedBy`: the agent a Job's pending consult waits on, and the agent that
 * consulted it (`jobs/consults.ts`).
 */
const listRuns = memberProcedure
  .input(
    z.object({
      workflowId: z.string().optional(),
      agentId: z.string().optional(),
      triggerId: z.string().optional(),
      kind: z.literal("chat").optional(),
      mine: z.boolean().optional(),
      status: z.enum(RUN_ENDS).optional(),
      jobsOnly: z.boolean().optional(),
      underWay: z.boolean().optional(),
      from: z.date().optional(),
      to: z.date().optional(),
      cursor: RunCursor.optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.triggerId) {
      const [trigger] = await context.db
        .select({ id: triggers.id })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(triggers.id, input.triggerId), eq(agents.workspaceId, context.access.workspaceId), openTrigger(triggerReader(context))));
      if (!trigger) throw new ORPCError("NOT_FOUND", message("workflows.triggerNotFound"));
    }
    if (input.workflowId) await find(context, input.workflowId, "view", true);
    if (input.agentId) {
      const [agent] = await context.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, context.access.workspaceId), openAgent(triggerReader(context))));
      if (!agent) throw new ORPCError("NOT_FOUND", message("workflows.agentNotFound"));
    }
    // Each run with its workflow's name (a deleted workflow's included: the list names its runs), whether a step of it
    // waits for a slot of its harness (`engine/slots.ts`), and its owner's first message, cut in the database (a message
    // can be long), in one statement.
    // With its marks under one snapshot: a person who stops sharing meanwhile leaves nothing said since in it, and no page cut short.
    const { found, marks, spent, unchanged } = await inSnapshot(context.db, async (tx) => {
      const reader = { ...asReader(context), db: tx };
      const found = await tx
        .select({
          run: runsTable,
          at: sql<string>`to_char(${runsTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          // Its name now, to whoever may open it now: a run started before it became Private is still read, its new name never.
          workflowName: workflowNameFor(triggerReader({ ...context, db: tx })),
          startedBy: user.name,
          queued: sql<boolean>`exists (select 1 from ${stepRuns} where ${stepRuns.runId} = ${runsTable.id} and ${stepRuns.queuedAt} is not null)`,
          title: sql<
            string | null
          >`(select left(${messages.text}, ${TITLE_LENGTH}) from ${messages} where ${messages.runId} = ${runsTable.id} and ${messages.role} = 'user' order by ${messages.position} limit 1)`,
        })
        .from(runsTable)
        .leftJoin(workflowsTable, eq(workflowsTable.id, runsTable.workflowId))
        .leftJoin(user, and(eq(user.id, runsTable.ownerId), ne(user.id, context.actorId), hasRole(tx, runsTable.ownerId, runsTable.workspaceId)))
        .where(
          and(
            input.mine ? eq(runsTable.ownerId, context.actorId) : undefined,
            eq(runsTable.workspaceId, context.access.workspaceId),
            readableRun(reader),
            input.workflowId ? eq(runsTable.workflowId, input.workflowId) : undefined,
            input.agentId ? eq(runsTable.agentId, input.agentId) : undefined,
            input.triggerId ? eq(runsTable.triggerId, input.triggerId) : undefined,
            input.kind ? sql`${runsTable.def} -> 'trigger' -> 'field' ->> 'type' = ${input.kind}` : undefined,
            input.status ? ended[input.status] : undefined,
            input.jobsOnly ? isJob : undefined,
            input.underWay ? inArray(runsTable.status, ACTIVE_RUN) : undefined,
            input.from ? gte(runsTable.createdAt, input.from) : undefined,
            input.to ? lt(runsTable.createdAt, input.to) : undefined,
            input.cursor ? sql`(${runsTable.createdAt}, ${runsTable.id}) < (${input.cursor.at}::timestamptz, ${input.cursor.id})` : undefined,
          ),
        )
        .orderBy(desc(runsTable.createdAt), desc(runsTable.id))
        .limit(RUNS_PAGE + 1);
      const rows = found.slice(0, RUNS_PAGE).map((f) => f.run);
      // Each run's spend by kind, and whether it is paused (`spending/job.ts`).
      return {
        found,
        marks: await consultMarks(reader, rows),
        spent: await runMarks(
          tx,
          rows.map((r) => r.id),
        ),
        // The Jobs that finished having changed nothing, as their pages say (`jobs/did.ts`).
        unchanged: await unchangedJobs(tx, { id: context.actorId, job: context.job }, context.access.workspaceId, rows),
      };
    });
    const last = found.length > RUNS_PAGE ? found[RUNS_PAGE - 1]! : null;
    const next = last ? Buffer.from(JSON.stringify({ at: last.at, id: last.run.id })).toString("base64url") : null;
    return found.slice(0, RUNS_PAGE).map(({ run: r, workflowName, startedBy, queued, title }) => ({
      // A list says only its word for the proof, and which try its agent corrects: its claims are read on its page.
      ...runView({ ...r, proof: null }),
      // Waiting for GitHub's part only while the Job runs: one stopped before it never gets it.
      proofWord: proofWord(r.proof, ACTIVE_RUN.includes(r.status) && "doneWhen" in r.trigger && !!r.trigger.doneWhen?.passes?.github),
      ...(r.status === "running" && correcting(r.proof, r.trigger) ? { correcting: correcting(r.proof, r.trigger)! } : {}),
      // What started it, without what that firing gave: an event's or a consult's may name a run its reader can't open.
      trigger: r.trigger.type === "schedule" ? r.trigger : { type: r.trigger.type },
      // Started by a person's Try it (`jobs.try`): its lists tag it.
      trial: "trial" in r.trigger && r.trigger.trial === true,
      workflowName: r.workflowId ? workflowName : null,
      startedBy,
      queued,
      ...spent.get(r.id)!,
      title: title?.replace(/\s+/g, " ").trim() || null,
      ...marks.get(r.id)!,
      unchanged: unchanged.has(r.id),
      ...(next && r.id === last!.run.id ? { next } : {}),
    }));
  });

/** The caller's failures that need them in this workspace, one item per source, newest first: the Inbox's Needs you (`jobs/failures.ts`). */
const failures = memberProcedure.handler(({ context }) => failuresOf(asReader(context), context.access.workspaceId));

/**
 * Acknowledges a run's failure (`acknowledgeFailure`): whoever may (`mayAcknowledge`); anyone else gets NOT_FOUND, as for a run not there. Its status stays failed.
 * With `earlier`, the Inbox's item it is the latest of: the earlier failures from its source too.
 * With `seen`, the chat showing the failure to its reader: only the run's own person acknowledges
 * it so, never a manager looking on (NOT_FOUND, as for anyone it isn't theirs to acknowledge).
 * Its person's streams then hear that what needs them changed.
 */
const acknowledge = signedInProcedure
  .use(notJob)
  .input(runInput.extend({ earlier: z.boolean().optional(), seen: z.boolean().optional() }))
  .handler(async ({ input, context }) => {
    // In the run's own workspace, with the caller's role there, as `runs.access` offers it.
    const done = await inReadableRun(context, input.runId, async (_run, place) => {
      // Seen: no role, so `mayAcknowledge` admits the run's own person alone.
      const role = input.seen ? null : await authorize(context.db, context.ownerId, place.organizationId, place.workspaceId);
      const done = await acknowledgeFailure(context.db, context, { workspaceId: place.workspaceId, role }, input.runId, input.earlier);
      // Before access is checked again: what is done is told, though its answer may no longer be.
      if (done?.acknowledged && done.ownerId) context.engine.attentionChanged(done.workspaceId, done.ownerId);
      return done;
    });
    if (!done) throw runNotFound();
    return { acknowledged: done.acknowledged };
  });

export const runs = {
  access,
  moved,
  agentUpdated,
  instructions,
  start,
  sendChat,
  addContext,
  setChatSelection,
  steerQueued,
  editQueued,
  removeQueued,
  interruptChat,
  stop,
  closed,
  stopHelper,
  goOn,
  changeDeadline,
  share,
  unshare,
  get: getRun,
  stream,
  browser,
  list: listRuns,
  conversations,
  failures,
  acknowledge,
};
