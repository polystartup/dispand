import { ORPCError } from "@orpc/server";
import { workflowNameFor } from "../workflows/names.ts";
import { Answer } from "@dispand/runner-protocol";
import { and, count, desc, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { tableCaller } from "../data/table-access.ts";
import type { Db, Tx } from "../db/client.ts";
import type { SecretBox } from "../secrets.ts";
import {
  agents,
  events,
  type JobCause,
  messages,
  pollItems,
  questions as questionsTable,
  runs,
  type RunStatus,
  stepRuns,
  tables,
  triggers,
  workflows,
  workflowVersions,
} from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { attentionKey, failureItemsOf } from "../jobs/failures.ts";
import { awaitsConsentOf, isRunBound, movedBy, type QuestionRow, questionView } from "../engine/views.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { consultsAbove } from "../jobs/consults.ts";
import { MAX_ITEMS, proposalView } from "../platform/proposals.ts";
import { mergeCard, publishCard } from "../git/card.ts";
import { setupsWaiting } from "../platform/setup-inbox.ts";
import {
  acknowledgeNotice,
  alreadyAnswered,
  answererOf,
  closeRelieved,
  exportOf,
  hiddenSource,
  holderOf,
  isNotice,
  muteNotice,
  noticeView,
  withOwnNames,
} from "../spending/items.ts";
import { itemReads } from "../spending/item-reads.ts";
import { ACTIVE_RUN, activeRun, forManagers, fromLimitedRun } from "../engine/discovery.ts";
import { qualifies } from "../engine/routing.ts";
import { lockRuns } from "../engine/step-rows.ts";
import { answerable, closeAnswered, itemJobs, reconcileJobLimits } from "../spending/job-items.ts";
import { lockedZone } from "../spending/periods.ts";
import type { JobLimitPayload } from "../spending/items.ts";
import { waitingCounts } from "../spending/waits.ts";
import { PLUGIN_UPDATE } from "../plugins/conflicts.ts";
import { approvalView } from "../plugins/resolve.ts";
import { message } from "../messages/index.ts";
import { allowed, inStreamScope, memberProcedure, notJob, permittedTo, untilRefused } from "../rpc/context.ts";
import { readableIds, readableRun, type RunReader } from "../workspace/access.ts";
import { type Access, authorize } from "../workspace/authorize.ts";
import { unlessHeld } from "../workspace/gate.ts";
import { permissionsOf } from "../workspace/permissions.ts";
import { pluginScanWords } from "../plugins/scan-notices.ts";
import { lastSummary } from "../notifications/summary.ts";
import { awaySummary } from "./away.ts";
import { failingPolls, heldRunners, lostSignIns } from "./stuck.ts";
import { answerItem, answerTogether as answerAll, inbox, MAX_TOGETHER, ofWorkspace } from "./answer.ts";
import { awaitingConsentOf, waitingFor, waitingTotal } from "./waiting.ts";
import { passItem, receiversOf, takeOverItem } from "./move.ts";
import { memberName } from "./receive.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";
import { nameFor, openAgent, openTrigger, triggerReader } from "../triggers/access.ts";
import { accessWords } from "../triggers/access-wait.ts";
import { JOB } from "../triggers/model.ts";
import { AccountsShown } from "../triggers/private-use.ts";
import { knownTimezone } from "../workflows/schedule.ts";

type ListingContext = {
  db: Db;
  actorId: string;
  access: Pick<Access, "workspaceId" | "role">;
  hub: Parameters<typeof setupsWaiting>[0]["hub"];
  tools: Parameters<typeof setupsWaiting>[0]["tools"];
  engine: { checkEscalation: (id: string, actor: { type: "user"; userId: string }) => Promise<string | null>; questionChanged: (workspaceId: string) => void };
};

/** An Approval's cards: a publish_branch one's staged push; a queue_merge one's pull request, only when it has one. */
async function cards(context: { db: Db; secrets: SecretBox }, q: Parameters<typeof mergeCard>[2] & Parameters<typeof publishCard>[1]) {
  const merge = await mergeCard(context.db, context.secrets, q);
  return { publish: await publishCard(context.db, q), ...(merge ? { merge } : {}) };
}
/** What is checked at use of what waits for this person (escalations, and all a managers' record or a run holding restricted items asks), optionally limited to a particular set of readable runs. */
export function listedEscalations(db: Db, actorId: string, workspaceId: string, subset?: SQL) {
  return db
    .select({
      id: questionsTable.id,
      runId: questionsTable.runId,
      addresseeId: questionsTable.addresseeId,
      route: questionsTable.route,
      rootId: questionsTable.rootId,
      apart: questionsTable.apart,
      proposalId: questionsTable.proposalId,
      payload: questionsTable.payload,
    })
    .from(questionsTable)
    .where(
      and(inbox(db, actorId, workspaceId), eq(questionsTable.status, "pending"), or(isNotNull(questionsTable.route), forManagers, fromLimitedRun), subset),
    );
}

/** What reading the Inbox moves on: nothing in a held workspace, which is read as it is. */
const checkListed = (context: ListingContext) => unlessHeld(() => moveListedOn(context));

async function moveListedOn(context: ListingContext) {
  const escalations = await listedEscalations(context.db, context.actorId, context.access.workspaceId);
  for (const { id } of escalations) await context.engine.checkEscalation(id, { type: "user", userId: context.actorId });
  // The workspace's notices too: a reached budget's item closes once nothing holds it.
  const changed = (await closeRelieved(context.db, context.access.workspaceId)) + (await reconcileJobLimits(context.db, context.access.workspaceId));
  if (changed > 0) context.engine.questionChanged(context.access.workspaceId);
}

/**
 * How an escalation, or an item a person moved, reached the caller: its hop, why, and who could no longer be asked before them or who moved it, for the Inbox's line:
 * by name, or null once they may no longer open the workspace (it may be whoever started the run).
 */
async function escalationOf(db: Db, workspaceId: string, q: typeof questionsTable.$inferSelect) {
  if (!q.route) return null;
  // A person moved it here: who, by the same rule.
  const by = movedBy(q.route);
  if (by)
    return { addresseeId: q.addresseeId, hop: q.route.hop, reason: q.route.reason, previous: null, left: null, by: await memberName(db, by, workspaceId) };
  const before = q.route.tried.length > 1 ? q.route.tried[q.route.tried.length - 2]! : null;
  const previous = before && (await memberName(db, before, workspaceId));
  // `left`: why that person was passed, for "can no longer be asked" or "didn't answer in 72 h".
  return { addresseeId: q.addresseeId, hop: q.route.hop, reason: q.route.reason, previous, left: q.route.left ?? null };
}

/**
 * How many items need the person: after the Inbox's own check at use, what waits for them, the
 * items their failures make (`jobs/failures.ts`, one per source), and their setups (`platform/setup-inbox.ts`, one per
 * conversation), each read with the predicate and the grouping its list reads, so the bell never counts an item the
 * Inbox wouldn't show.
 */
async function pendingCount(context: Parameters<typeof checkListed>[0] & Pick<RunReader, "job">) {
  await checkListed(context);
  const waitingNow = await waitingTotal(context.db, context.actorId, context.access.workspaceId);
  const failed = await failureItemsOf({ db: context.db, job: context.job, ownerId: context.actorId }, context.access.workspaceId);
  const setups = await setupsWaiting(context, context.actorId, context.access);
  const stuck =
    (await lostSignIns(context.db, context.actorId, context.access)).length +
    (await failingPolls(context.db, context.actorId, context.access)).length +
    (await heldRunners({ db: context.db, job: context.job, ownerId: context.actorId }, context.hub, context.access)).length;
  return { count: waitingNow + failed + setups.length + stuck };
}

/** The most done items the Inbox lists (every open one is listed). */
export const MAX_DONE = 100;

/**
 * What started an unattended Job, for an Approval's card: when, and for a table change which table and how. Never the
 * item, the delivery or the row itself (those are behind the run's link). Null for a start by a person (a trial too), a chat or a consult.
 */
function causeView(
  cause: JobCause | null,
  facts: { runAt: Date; itemAt: Date | null; eventAt: Date | null; tableId: string | null; table: string | null; operation: string | null },
) {
  // Another Job's start or end: the built-in primitive of Jobs, which has no table.
  if (cause?.kind === "event" && facts.tableId === JOB) return { kind: "job" as const, at: facts.eventAt ?? facts.runAt, operation: facts.operation };
  if (cause?.kind === "schedule") return { kind: "schedule" as const, at: new Date(cause.scheduledFor) };
  if (cause?.kind === "poll" || cause?.kind === "webhook") return { kind: cause.kind, at: facts.itemAt ?? facts.runAt };
  if (cause?.kind === "event") return { kind: "event" as const, at: facts.eventAt ?? facts.runAt, table: facts.table, operation: facts.operation };
  return null;
}

/**
 * What came of an allowed Approval, for Done. A call Dispand made itself (an installed tool's action, from a CLI
 * session or a cloud agent) says whether it was done or failed (`questions.outcome`). Any other, and one whose result
 * Dispand didn't record (a runner's own tool, a call a remembered answer let run, one cut by a restart), says only
 * whether the answer reached the agent: never that the call didn't run. Null for what waits, a denial, a checkpoint,
 * a proposal (its items say) and a plugin update.
 */
function outcomeOf(q: QuestionRow, runStatus: RunStatus): "done" | "failed" | "reached" | "ended" | null {
  if (q.kind !== "approval" || q.status !== "answered" || q.rootId || q.proposalId) return null;
  if (q.answer?.kind !== "permission" || q.answer.decision === "deny" || (q.answeredBy?.type === "user" && q.answeredBy.replied)) return null;
  if (q.payload.kind === "permission" && q.payload.toolName === PLUGIN_UPDATE) return null;
  if (q.outcome) return q.outcome;
  return q.deliveredAt ? "reached" : ACTIVE_RUN.includes(runStatus) ? null : "ended";
}

/** The most tools an Approval's "so far" line names; the others are counted. */
const SO_FAR_SHOWN = 5;

/**
 * What each Approval's Job did before asking: its tool calls by name, most used first, `SO_FAR_SHOWN` of them and
 * how many other tools. Only calls its session reported ended before it asked (`messages.done_at`), and not refused. Retention empties a
 * call's name: not counted.
 */
async function soFarOf(db: Db, questionIds: string[]) {
  const soFar = new Map<string, { tools: { name: string; count: number }[]; others: number }>();
  if (!questionIds.length) return soFar;
  // Only calls that ended before it asked, and ran: not one still going (the call it asks about, one made beside it), nor one an Approval refused.
  const ran = and(
    eq(messages.runId, questionsTable.runId),
    eq(messages.role, "tool"),
    lte(messages.doneAt, questionsTable.createdAt),
    eq(messages.denied, false),
    ne(messages.text, ""),
  );
  // Dispand's own tools as a cloud session names them: a CLI calls them on the Job's server, `mcp__job__<name>`.
  const name = sql<string>`regexp_replace(${messages.text}, '^mcp__job__', '')`;
  const counted = await db
    .select({ id: questionsTable.id, name, count: count() })
    .from(questionsTable)
    .innerJoin(messages, ran)
    .where(inArray(questionsTable.id, questionIds))
    .groupBy(questionsTable.id, name);
  const byQuestion = new Map<string, { name: string; count: number }[]>();
  for (const c of counted) {
    if (!byQuestion.has(c.id)) byQuestion.set(c.id, []);
    byQuestion.get(c.id)!.push({ name: c.name, count: c.count });
  }
  for (const [id, calls] of byQuestion) {
    const tools = calls.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    soFar.set(id, { tools: tools.slice(0, SO_FAR_SHOWN), others: Math.max(0, tools.length - SO_FAR_SHOWN) });
  }
  return soFar;
}

/** An agent's inbox: the consults addressed to it, which a Job of it answers. */
const agentInbox = (db: Db, workspaceId: string, agentId: string) =>
  and(eq(questionsTable.kind, "consult"), eq(questionsTable.addresseeAgentId, agentId), ofWorkspace(db, workspaceId));

/**
 * The Inbox. `pending`: what waits, newest first. `all`: what waits, then the latest done items
 * (answered or expired), each with its answer, who gave it and when. With `agentId`, that agent's
 * inbox of the caller's workspace instead, read-only. Only questions of runs the caller may read
 * (`readableRun`) are listed, but their own that wait and a checkpoint's Approval, which names no
 * conversation: a person who once received another's question doesn't keep it.
 */
const list = memberProcedure.input(z.object({ status: z.enum(["pending", "all"]), agentId: z.string().optional() })).handler(async ({ input, context }) => {
  if (input.agentId) {
    const [agent] = await context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, context.access.workspaceId), openAgent(triggerReader(context))));
    if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  }
  if (!input.agentId) await checkListed(context);
  const items = input.agentId
    ? agentInbox(context.db, context.access.workspaceId, input.agentId)
    : inbox(context.db, context.actorId, context.access.workspaceId);
  const consents = input.agentId ? undefined : awaitingConsentOf(context.db, context.actorId, context.access.workspaceId);
  const readable = readableRun({ db: context.db, job: context.job, ownerId: context.actorId });
  // A workflow run has its workflow, a Job its agent: neither join may drop the other's questions.
  const select = () =>
    context.db
      .select({
        q: questionsTable,
        workflowId: workflows.id,
        workflowName: workflowNameFor(triggerReader(context)),
        agentId: runs.agentId,
        agentName: jobAgentNameFor(triggerReader(context)),
        triggerId: triggers.id,
        triggerName: nameFor(triggerReader(context)),
        cause: runs.cause,
        trial: sql<boolean>`(${runs.trigger}->>'trial') is not null`,
        runStatus: runs.status,
        runAt: runs.createdAt,
        itemAt: pollItems.firstSeen,
        eventAt: events.createdAt,
        eventTableId: events.tableId,
        eventTable: tables.name,
        eventOperation: events.operation,
        version: runs.version,
        def: runs.def,
        nodeId: stepRuns.nodeId,
        step: {
          status: stepRuns.status,
          placement: stepRuns.placement,
          pendingAction: stepRuns.pendingAction,
          working: stepRuns.working,
          queuedAt: stepRuns.queuedAt,
        },
      })
      .from(questionsTable)
      .innerJoin(runs, eq(runs.id, questionsTable.runId))
      .leftJoin(workflows, eq(workflows.id, runs.workflowId))
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(triggers, eq(triggers.id, runs.triggerId))
      // What started it (`causeView`): a poll's or a webhook's item, or a table change, each gone once retention removed it.
      // An item found again after its poll restarted (a tool moved) is a later one: not this Job's.
      .leftJoin(pollItems, and(eq(pollItems.triggerId, runs.triggerId), eq(pollItems.itemId, runs.causeItemId), lte(pollItems.firstSeen, runs.createdAt)))
      .leftJoin(events, eq(events.id, sql`${runs.cause}->>'eventId'`))
      .leftJoin(tables, eq(tables.id, events.tableId))
      // A checkpoint's Approval may have no step.
      .leftJoin(stepRuns, eq(stepRuns.id, questionsTable.stepRunId));
  // The caller's own: answers awaiting their consent wait with what is pending, as the bell counts them.
  const open = await select()
    .where(input.agentId ? and(items, eq(questionsTable.status, "pending"), readable) : waitingFor(context.db, context.actorId, context.access.workspaceId))
    .orderBy(desc(questionsTable.createdAt), desc(questionsTable.id));
  const done =
    input.status === "all"
      ? await select()
          .where(
            and(
              items,
              ne(questionsTable.status, "pending"),
              consents ? sql`(${consents}) is not true` : undefined,
              input.agentId ? readable : or(readable, isNotNull(questionsTable.rootId)),
            ),
          )
          .orderBy(desc(sql`coalesce(${questionsTable.answeredAt}, ${questionsTable.createdAt})`), desc(questionsTable.id))
          .limit(MAX_DONE)
      : [];
  // Check at use for the caller's history too: a closed escalation is listed only while they may still be asked at its
  // hop, read now in one transaction (an addressee who lost their hop since, or before it closed, doesn't list it).
  const closed = input.agentId ? [] : done.filter((r) => r.q.route !== null);
  const held = new Set<string>();
  if (closed.length)
    await context.db.transaction(async (tx) => {
      // A run deleted meanwhile (retention) has no hop left to hold: not listed, rather than failing the whole history.
      for (const r of closed) if (isRunBound(r.q) && (await qualifies(tx, r.q).catch(() => false))) held.add(r.q.id);
    });
  // Joined on their runs: a run's questions only.
  const rows = [...open, ...done.filter((r) => r.q.route === null || held.has(r.q.id) || !!input.agentId)].flatMap((r) =>
    isRunBound(r.q) ? [{ ...r, q: r.q }] : [],
  );
  const versions = new Map<string, Map<string, string>>();
  const names = (def: WorkflowDef | undefined) => new Map((def ? nodesOf(def) : []).map((n) => [n.id, n.name]));
  const stepName = async (r: (typeof rows)[number]) => {
    // A checkpoint's Approval is about its root cause, not a step.
    if (r.q.rootId) return "Checkpoint";
    // A plugin update's Approval is its Stem Job's, of no step.
    if (!r.nodeId) return r.agentName ?? undefined;
    if (r.def || !r.workflowId) return names(r.def ?? undefined).get(r.nodeId);
    const key = `${r.workflowId}:${r.version}`;
    if (!versions.has(key)) {
      const [v] = await context.db
        .select({ def: workflowVersions.def })
        .from(workflowVersions)
        .where(and(eq(workflowVersions.workflowId, r.workflowId), eq(workflowVersions.version, r.version)));
      versions.set(key, names(v?.def));
    }
    return versions.get(key)!.get(r.nodeId);
  };
  // A checkpoint's Approval and one's own may be of a run the caller can't open: it and those it names go without their ids.
  const opens = await readableIds(
    { db: context.db, job: context.job, ownerId: context.actorId },
    rows.flatMap(({ q }) => [q.runId, q.consultRunId, q.answeredBy?.type === "agent" ? q.answeredBy.runId : null]),
  );
  const openable = (id: string | null) => (id !== null && opens.has(id) ? id : null);
  const working = await consultsAbove(
    { db: context.db, job: context.job, ownerId: context.actorId },
    context.access.workspaceId,
    open.flatMap(({ q, cause }) => (q.runId && openable(q.runId) ? [{ id: q.runId, cause }] : [])),
  );
  // What each open Approval's Job did before asking, outside a chat (a chat shows it): its tool calls by name, for a reader who may open the run.
  const asked = open.filter(({ q }) => q.kind === "approval" && !q.rootId && q.placement !== "chat" && openable(q.runId)).map(({ q }) => q.id);
  const soFar = await soFarOf(context.db, asked);
  const out = [];
  for (const r of rows) {
    out.push({
      ...questionView(r.q, r.step),
      runId: openable(r.q.runId),
      stepRunId: openable(r.q.runId) && r.q.stepRunId,
      // For the caller, read now: theirs to consent to (`questions.consent`).
      ...(awaitsConsentOf(r.q, r.step, context.actorId) ? { yoursToConsent: true } : {}),
      escalation: await escalationOf(context.db, context.access.workspaceId, r.q),
      orphaned: r.q.orphaned,
      workflow: r.workflowId ? { id: r.workflowId, name: r.workflowName! } : null,
      // A Job's agent; `id` null once it was deleted, and its name then says so (`jobs/agent-name.ts`), or in a run the caller can't open (another person's conversation).
      agent: r.agentName !== null ? { id: openable(r.q.runId) && r.agentId, name: r.agentName } : null,
      trigger: r.triggerId && openable(r.q.runId) ? { id: r.triggerId, name: r.triggerName } : null,
      // What started the Job, for whoever may open its run only.
      // A trial is a person's start, though its cause is its trigger's (`startOf`).
      cause:
        openable(r.q.runId) && !r.trial
          ? causeView(r.cause, {
              runAt: r.runAt,
              itemAt: r.itemAt,
              eventAt: r.eventAt,
              tableId: r.eventTableId,
              table: r.eventTable,
              operation: r.eventOperation,
            })
          : null,
      // A trial's Approvals say that what is approved happens for real.
      trial: r.trial,
      kind: r.q.kind,
      outcome: outcomeOf(r.q, r.runStatus),
      soFar: soFar.get(r.q.id) ?? { tools: [], others: 0 },
      answeredAt: r.q.answeredAt,
      answeredBy: r.q.answeredBy?.type === "agent" ? { ...r.q.answeredBy, runId: openable(r.q.answeredBy.runId) } : r.q.answeredBy,
      // A consult's: the Job started to answer it, once made.
      consultRunId: openable(r.q.consultRunId),
      // On one that waits: the consults its Job works on (`consultsAbove`), for a chat to say that the agent it consults waits for an answer.
      consults: working.get(r.q.runId) ?? [],
      run: { id: openable(r.q.runId) },
      step: { name: (await stepName(r)) ?? r.nodeId ?? "" },
      // What the addressee approves when the Approval is for a proposal: its items, from the server's row.
      proposal: r.q.proposalId ? await proposalView(context.db, context.actorId, r.q.proposalId) : null,
      // A publish_branch Approval's staged push, from the server's row; a queue_merge one's pull request, read on GitHub now.
      ...(await cards(context, r.q)),
      // A plugin update's Approval: the plugin, and each of Stem's values still waiting, answered on its own.
      update:
        r.q.payload.kind === "permission" && r.q.payload.toolName === PLUGIN_UPDATE
          ? await approvalView({ ...triggerReader(context), db: context.db }, tableCaller(context), r.q)
          : null,
    });
  }
  return out;
});

/**
 * The workspace's notices the caller reads (`spending/items.ts`), which have no run for `list` to join: what waits,
 * newest first, then, with `all`, the latest done, each with who closed it and when.
 */
const notices = memberProcedure.input(z.object({ status: z.enum(["pending", "all"]) })).handler(async ({ input, context }) => {
  const of = (pending: boolean) =>
    context.db
      .select()
      .from(questionsTable)
      .where(
        and(
          inbox(context.db, context.actorId, context.access.workspaceId),
          eq(questionsTable.kind, "notice"),
          pending ? eq(questionsTable.status, "pending") : ne(questionsTable.status, "pending"),
        ),
      )
      .orderBy(desc(sql`coalesce(${questionsTable.answeredAt}, ${questionsTable.createdAt})`), desc(questionsTable.id));
  await checkListed(context);
  const rows = [...(await of(true)), ...(input.status === "all" ? await of(false).limit(MAX_DONE) : [])];
  const out = [];
  // A reached budget's item that waits: what it holds now, as counts naming nothing, of the runs the
  // caller may read (another person's chats are theirs alone).
  const reader = {
    readable: readableRun({ db: context.db, job: context.job, ownerId: context.actorId }),
    open: openTrigger(triggerReader(context)),
  };
  const { role } = context.access;
  const manages = role === "owner" || role === "manager";
  for (const stored of rows.filter(isNotice)) {
    const p = await withOwnNames(context.db, stored.spendingId!, stored.payload);
    const q = { ...stored, payload: p };
    const by =
      q.status !== "pending" || p.notice !== "reached"
        ? null
        : p.scope === "workspace"
          ? { scope: "workspace" as const, period: p.period }
          : { scope: p.scope, id: (p.scope === "agent" ? p.agentId : p.triggerId)!, period: p.period };
    const reads = await itemReads(context.db, context.access.workspaceId, q);
    // A limit-per-Job item that waits: its Jobs, each by its id, spend, limit and start; of a conversation the caller
    // can't read, only its Job's id and limit, to let it spend more, and since when it is paused: never that it isn't. Neither
    // where they can't let it (a workflow run).
    const held = q.status === "pending" && p.notice === "jobLimit" ? await itemJobs(context.db, context.access.workspaceId, p, context.actorId) : null;
    // Asked after they are read, as `stillReadable` does: sharing may stop meanwhile.
    const hidden = await hiddenSource(context.db, p, context.actorId);
    // A workflow run's steps go on only once their agent's limit is raised (`letGoOn`).
    const mayLetGoOn = manages && p.notice === "jobLimit" && p.source.kind !== "workflowRun";
    // Of someone else's private agent, not even a Job's id.
    const jobs = held && {
      mayLetGoOn,
      jobs: (hidden === "gone" ? [] : held).map((j) =>
        hidden ? { ...j, ...(mayLetGoOn ? {} : { runId: "", limitCents: 0 }), spentMicros: null, startedAt: null, agentId: null, paused: null } : j,
      ),
    };
    out.push({
      ...noticeView(
        q,
        hidden,
        await answererOf(context.db, context.access.workspaceId, q, context.actorId),
        await exportOf(context.db, context.access.workspaceId, q),
      ),
      ...(by ? { waiting: await waitingCounts(context.db, context.access.workspaceId, by, reader) } : {}),
      // The other limits on the same work (which say when a top-up leaves it held), and the trigger spending most.
      ...(reads ?? {}),
      ...(jobs ? { jobLimit: jobs } : {}),
      // A plugin scan's notice: its plugin and who installed it, read now (`plugins/scan-notices.ts`).
      ...(p.notice === "pluginScan" && q.pluginId
        ? { plugin: await pluginScanWords(context.db, context.access.workspaceId, q.pluginId, p.by, context.pluginScans) }
        : {}),
      // Told to a private agent's owner, whose limits only who manages the workspace changes.
      ...(manages ? {} : { managersChange: true as const }),
      ...(p.notice === "automationsHeld" ? { heldBy: await holderOf(context.db, context.access.workspaceId, p.by) } : {}),
      ...(p.notice === "accessHeld"
        ? { access: await accessWords(context.db, context.access.workspaceId, p, context.actorId, await allowed(context, "oversee")) }
        : {}),
    });
  }
  return out;
});

/**
 * The Approvals the workspace's pages asked of the caller (`pages/requests.ts`), which have no run for `list` to join: what waits,
 * newest first, then, with `all`, the latest done. Each with who asked, from which page (its name now), the changes asked and the
 * page's note, which the app shows quoted.
 */
const pageRequests = memberProcedure.input(z.object({ status: z.enum(["pending", "all"]) })).handler(async ({ input, context }) => {
  await checkListed(context);
  const { requestsFor } = await import("../pages/requests.ts");
  return requestsFor(context.db, tableCaller(context), inbox(context.db, context.actorId, context.access.workspaceId), input.status, MAX_DONE);
});

/** The addressee of a page's request takes no more requests from its page: those waiting on them are withdrawn (`pages/requests.ts`). */
const stopPageRequests = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string() }))
  .handler(async ({ input, context }) => {
    const { stopRequests } = await import("../pages/requests.ts");
    return stopRequests(context, input.questionId);
  });

/** Takes requests from a page again, after `stopPageRequests`. */
const resumePageRequests = memberProcedure
  .use(notJob)
  .input(z.object({ pageId: z.string() }))
  .handler(async ({ input, context }) => {
    const { resumeRequests } = await import("../pages/requests.ts");
    await resumeRequests(context, input.pageId);
  });

/** The caller's setups that wait for them, one per conversation: no Question, so none is listed as one or sent as a push. */
const setups = memberProcedure.use(notJob).handler(({ context }) => setupsWaiting(context, context.actorId, context.access));

/** The Inbox's Stuck group (`questions/stuck.ts`): the tools whose sign-in stopped working, for whoever signed each in and managers, the runners that hold work back, for managers, and the polls that keep failing, for their person and managers. */
const stuck = memberProcedure.use(notJob).handler(async ({ context }) => ({
  signIns: await lostSignIns(context.db, context.actorId, context.access),
  runners: await heldRunners({ db: context.db, job: context.job, ownerId: context.actorId }, context.hub, context.access),
  polls: await failingPolls(context.db, context.actorId, context.access),
}));

/** What the person comes back to (`awaySummary`): theirs alone, after the Inbox's own check at use. */
const away = memberProcedure
  .use(notJob)
  .input(z.object({ since: z.date(), until: z.date().optional(), timeZone: z.string().max(64).refine(knownTimezone, "workflows.schedule.unknownTimezone") }))
  .handler(async ({ input, context }) => {
    await checkListed(context);
    return awaySummary(context.db, { userId: context.actorId, workspaceId: context.access.workspaceId }, { ...input, now: context.now?.() });
  });

/** The period of the person's last morning summary in the workspace, for its page; null before their first. */
const summary = memberProcedure
  .use(notJob)
  .handler(({ context }) => lastSummary(context.db, { userId: context.actorId, workspaceId: context.access.workspaceId }));

const countPending = memberProcedure.handler(({ context }) => pendingCount(context));

/** The pending count as it is, and the person's permissions, then again after every change while the client listens. */
const stream = memberProcedure.handler(async function* ({ context, signal }) {
  const { organizationId, workspaceId } = context.access;
  // Its workspace's changes, and the person's own (`Engine.attentionChanged`), heard from before the
  // first count is read, so no change falls between them.
  let changed = false;
  let wake: (() => void) | undefined;
  const heard = () => {
    changed = true;
    wake?.();
  };
  const unsubscribe = [workspaceId, attentionKey(workspaceId, context.actorId)].map((key) => context.engine.questionChanges.subscribe(key, heard));
  // Once aborted, nothing is heard any more, even if the stream is left suspended at a yield.
  const stop = () => {
    for (const off of unsubscribe.splice(0)) off();
    wake?.();
  };
  signal?.addEventListener("abort", stop);
  // Before every count, the person's role there, read again: removed, the stream ends; changed, it says which setups count.
  let { access } = context;
  const admit = async () => {
    if (!context.job) {
      const role = await authorize(context.db, context.actorId, organizationId, workspaceId);
      if (!role) throw new ORPCError("FORBIDDEN", message("workspace.membershipNotFound"));
      access = { ...access, role };
    }
    return { organizationId, workspaceId };
  };
  // With the permissions the person holds now, so open pages follow a team's change without a reload.
  const currentCount = () =>
    inStreamScope({ ...context, ownerId: context.actorId }, admit, async () => ({
      ...(await pendingCount({ ...context, access })),
      permissions: await permissionsOf(context.db, workspaceId, context.actorId, access.role),
    }));
  try {
    yield await currentCount();
    const readmit = () => inStreamScope({ ...context, ownerId: context.actorId }, admit, async () => {});
    while (!signal?.aborted) {
      if (!changed) {
        await untilRefused(context, () => organizationId, readmit, new Promise<void>((resolve) => (wake = resolve)));
        continue;
      }
      changed = false;
      yield await currentCount();
    }
  } finally {
    stop();
    signal?.removeEventListener("abort", stop);
  }
});

/** The Inbox's answer, through the one answer path (`questions/answer.ts`). `dropKinds`: the kinds the proposal's card named of what its items drop; a page from before it sends none. `accounts`: the private accounts it showed, of the triggers its items open. */
const answer = memberProcedure
  .input(
    z.object({
      questionId: z.string(),
      answer: Answer,
      dropKinds: z
        .array(z.object({ item: z.int().nonnegative(), kinds: z.array(z.enum(["waiting", "polls", "changes"])).max(3) }))
        .max(MAX_ITEMS)
        .optional(),
      accounts: z
        .array(z.object({ item: z.int().nonnegative(), shown: AccountsShown }))
        .max(MAX_ITEMS)
        .optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    // An Approval a page asked has no run: Dispand makes its change as the person who answers (`pages/requests.ts`).
    const [asked] = await context.db
      .select({ id: questionsTable.id })
      .from(questionsTable)
      .where(and(eq(questionsTable.id, input.questionId), isNotNull(questionsTable.pageRequestId)));
    // A person's own answer: a Job never approves what a page asked of its person.
    if (asked && context.job) throw new ORPCError("FORBIDDEN", message("questions.notFound"));
    if (asked) {
      const { answerPageRequest } = await import("../pages/requests.ts");
      return answerPageRequest(context, input.questionId, input.answer);
    }
    return answerItem(context, { userId: context.actorId, workspaceId: context.access.workspaceId }, input.questionId, input.answer, input);
  });

/** The people the caller may pass an item of theirs to, for its picker: ids, names and roles only. */
const receivers = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string() }))
  .handler(({ input, context }) => receiversOf(context, { ...context.access, userId: context.actorId }, input.questionId));

/** The caller passes an item that waits on them to a colleague: a person's own act, never a Job's. */
const pass = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string(), to: z.string().max(64) }))
  .handler(({ input, context }) => passItem(context, { userId: context.actorId, workspaceId: context.access.workspaceId }, input.questionId, input.to));

/** The caller, who manages the workspace, takes over an item that has waited a day for someone else. */
const takeOver = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string() }))
  .handler(({ input, context }) => takeOverItem(context, { userId: context.actorId, workspaceId: context.access.workspaceId }, input.questionId));

/**
 * One answer to several Approvals of one agent for one action (`answerTogether`), each its own answer: what came of each,
 * in the order given. A person's own act, never a Job's, and never one that is remembered.
 */
const answerTogether = memberProcedure
  .use(notJob)
  .input(z.object({ questionIds: z.array(z.string()).min(1).max(MAX_TOGETHER), decision: z.enum(["allow", "deny"]) }))
  .handler(({ input, context }) => answerAll(context, { userId: context.actorId, workspaceId: context.access.workspaceId }, input.questionIds, input.decision));

/**
 * A personal action's subscriber consents to continue it with the answer another person gave
 * (`Engine.consent`): theirs alone to give, once, for that answer. Anyone else, or an answer not
 * waiting for them, gets NOT_FOUND and records nothing.
 */
const consent = memberProcedure.input(z.object({ questionId: z.string() })).handler(async ({ input, context }) => {
  if (!(await context.engine.consent(input.questionId, context.actorId, context.access.workspaceId)))
    throw new ORPCError("NOT_FOUND", message("questions.notFound"));
});

/**
 * The caller closes a notice they read as acknowledged, for everyone and as its Audit actor: a person's own act,
 * never a Job's. One another person answered first is a CONFLICT that names them, and anything else NOT_FOUND.
 */
const acknowledge = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const [q] = await context.db
      .select({ status: questionsTable.status })
      .from(questionsTable)
      .where(and(eq(questionsTable.id, input.questionId), eq(questionsTable.kind, "notice"), inbox(context.db, context.actorId, workspaceId)));
    if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    if (!(await context.db.transaction((tx) => acknowledgeNotice(tx, workspaceId, input.questionId, context.actorId))))
      throw await alreadyAnswered(context.db, workspaceId, input.questionId, context.actorId);
    context.engine.questionChanged(workspaceId);
  });

/**
 * "Don't tell me again this month", on an item of an agent's or a trigger's budget: it closes as
 * waited, and that budget opens no item until the month ends (`muteNotice`). Refused as `acknowledge`
 * is, and for any other notice.
 */
const mute = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string() }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const [q] = await context.db
      .select({ status: questionsTable.status })
      .from(questionsTable)
      .where(and(eq(questionsTable.id, input.questionId), eq(questionsTable.kind, "notice"), inbox(context.db, context.actorId, workspaceId)));
    if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    const done = await context.db.transaction((tx) => muteNotice(tx, workspaceId, input.questionId, context.actorId));
    if (done === "notMutable") throw new ORPCError("BAD_REQUEST", message("inbox.budget.notMutable"));
    if (done === "none") throw await alreadyAnswered(context.db, workspaceId, input.questionId, context.actorId);
    context.engine.questionChanged(workspaceId);
  });

/** A cents amount a limit per Job may be let up to: at most a million dollars, as every amount field takes. */
const JobCents = z.number().int().min(1).max(100_000_000);
/** At most this many Jobs an answer names: what the item showed. */
const JobIds = z.array(z.string()).max(10_000);

/** What a pending limit-per-Job item the caller reads (`inbox`) is about: refused once another answered it. Asked again in the write, under its locks. */
async function jobLimitItem(context: { db: Db | Tx; actorId: string; access: { workspaceId: string } }, questionId: string) {
  const [q] = await context.db
    .select({ status: questionsTable.status, payload: questionsTable.payload })
    .from(questionsTable)
    .where(
      and(
        eq(questionsTable.id, questionId),
        eq(questionsTable.kind, "notice"),
        sql`${questionsTable.payload}->>'notice' = 'jobLimit'`,
        inbox(context.db, context.actorId, context.access.workspaceId),
      ),
    );
  if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
  if (q.status !== "pending") throw await alreadyAnswered(context.db, context.access.workspaceId, questionId, context.actorId);
  return q.payload as JobLimitPayload;
}

/**
 * "Let them go on, up to [$10] each": of the Jobs its limit-per-Job item showed (`runIds`), those a
 * limit per Job still holds, by id, each with a limit of its own of `cents`; Jobs
 * that joined since stay on it. A manager's, with `budget.jobLimitAnswered`; the item closes once no Job is left on it.
 */
const letGoOn = permittedTo("budgets")
  .use(notJob)
  .input(z.object({ questionId: z.string(), runIds: JobIds, cents: JobCents }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const about = await jobLimitItem(context, input.questionId);
    // A workflow run's limit is its run's, for all its agent steps: raising one step's alone needs the agent's limit raised in settings.
    if (about.source.kind === "workflowRun") throw new ORPCError("BAD_REQUEST", message("inbox.jobLimit.workflowRun"));
    // Only the item's Jobs are locked, which no chat or workflow run is among, whatever the caller names.
    const shown = await answerable(context.db, workspaceId, about, context.actorId, { runIds: input.runIds });
    let ids: string[] = [];
    const release = await context.db.transaction(async (tx) => {
      // Its Jobs' runs that still go first, in the order the engine locks runs (`lockRuns`, with no asker), then the budget time zone's lock,
      // shared: runs, the zone, then spending rows, the order every spending path takes them (`spending/reservations.ts`).
      // A limit's change takes the zone exclusively, so none commits between this read and this write.
      await lockRuns(tx, [], and(eq(runs.workspaceId, workspaceId), inArray(runs.id, shown), activeRun));
      await lockedZone(tx, workspaceId);
      await jobLimitItem({ ...context, db: tx }, input.questionId);
      // Read again in the write: only the shown Jobs a limit per Job still holds now, under a limit below this one, so an answer
      // never lowers a limit raised since it was shown.
      const asked = new Set(shown);
      const held = (await itemJobs(tx, workspaceId, about, context.actorId)).filter((j) => asked.has(j.runId) && j.limitCents < input.cents);
      // Only raised, checked in the write itself: another answer committed meanwhile with a higher amount keeps its own.
      const raised = held.length
        ? await tx
            .update(runs)
            .set({ jobLimitCents: input.cents })
            .where(and(inArray(runs.id, [...new Set(held.map((j) => j.runId))]), or(isNull(runs.jobLimitCents), sql`${runs.jobLimitCents} < ${input.cents}`)))
            .returning({ id: runs.id })
        : [];
      ids = raised.map((r) => r.id);
      if (ids.length === 0) throw await alreadyAnswered(tx, workspaceId, input.questionId, context.actorId);
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "budget.jobLimitAnswered",
        resource: { type: "budget" },
        details: { scope: "job", answer: "let-go-on", limit: input.cents, jobs: ids.length },
      });
      await closeAnswered(tx, workspaceId, input.questionId, { kind: "notice", action: "let-go-on", cents: input.cents }, context.actorId);
      return context.engine.budgetChanged(tx, workspaceId, "raise");
    });
    // The answer is committed: the bells count again even when what follows it fails.
    try {
      await release();
    } finally {
      context.engine.questionChanged(workspaceId);
    }
    return { jobs: ids.length };
  });

/**
 * "Stop these 3 Jobs", once confirmed: of the Jobs its limit-per-Job item showed, those a limit per
 * Job still holds, by id, checked again under their locks. A manager's, with `budget.jobLimitAnswered`; but a
 * workflow run is its starter's alone to stop while they may open the workspace, and a Job a conversation consulted its person's, shared or not (`itemJobs`).
 */
const stopJobLimit = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string(), runIds: JobIds }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const about = await jobLimitItem(context, input.questionId);
    const ids = await answerable(context.db, workspaceId, about, context.actorId, { runIds: input.runIds, stop: true });
    if (ids.length === 0) throw await alreadyAnswered(context.db, workspaceId, input.questionId, context.actorId);
    const { stopped, out } = await context.db.transaction(async (tx) => {
      const done = await context.engine.stopRuns(tx, ids, (locked) => answerable(tx, workspaceId, about, context.actorId, { runIds: locked, stop: true }));
      // Read once they are locked: still the caller's to answer, and another answer committed meanwhile is told, not repeated.
      await jobLimitItem({ ...context, db: tx }, input.questionId);
      if (done.stopped.length === 0) throw await alreadyAnswered(tx, workspaceId, input.questionId, context.actorId);
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "budget.jobLimitAnswered",
        resource: { type: "budget" },
        details: { scope: "job", answer: "stopped", jobs: done.stopped.length },
      });
      await closeAnswered(tx, workspaceId, input.questionId, { kind: "notice", action: "stopped" }, context.actorId);
      return done;
    });
    context.engine.settled(out);
    // The Jobs they consulted stopped with them: those off their own item too.
    try {
      await reconcileJobLimits(context.db, workspaceId);
    } finally {
      context.engine.questionChanged(workspaceId);
    }
    return { jobs: stopped.length };
  });

export const questions = {
  list,
  notices,
  pageRequests,
  stopPageRequests,
  resumePageRequests,
  setups,
  stuck,
  away,
  summary,
  count: countPending,
  stream,
  answer,
  answerTogether,
  receivers,
  pass,
  takeOver,
  consent,
  acknowledge,
  mute,
  letGoOn,
  stopJobLimit,
};
