import { ORPCError } from "@orpc/server";
import { Answer, type QuestionPayload, storable, TEXT } from "@dispand/runner-protocol";
import { and, count, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, questions as questionsTable, runs, spending, stepRuns, triggers, user, workflows, workflowVersions } from "../db/schema.ts";
import { recordAudit } from "../audit/record.ts";
import { answerText } from "../engine/answers.ts";
import { attentionKey, failureItemsOf } from "../jobs/failures.ts";
import { EngineError, passOn } from "../engine/errors.ts";
import { awaitsConsentOf, isRunBound, questionView } from "../engine/views.ts";
import { jobAgentNameSql } from "../jobs/agent-name.ts";
import { consultsAbove } from "../jobs/consults.ts";
import { proposalView } from "../platform/proposals.ts";
import { acknowledgeNotice, closeRelieved, isNotice, muteNotice, noticeView, readdressNotices } from "../spending/items.ts";
import { itemReads } from "../spending/item-reads.ts";
import { activeRun } from "../engine/discovery.ts";
import { qualifies } from "../engine/routing.ts";
import { lockRuns } from "../engine/step-rows.ts";
import { answerable, hiddenSource, itemJobs, reconcileJobLimits } from "../spending/job-items.ts";
import { lockedZone } from "../spending/periods.ts";
import type { JobLimitPayload } from "../spending/items.ts";
import { waitingCounts } from "../spending/waits.ts";
import { approvalView, PLUGIN_UPDATE } from "../plugins/resolve.ts";
import { message } from "../messages/index.ts";
import { inStreamScope, untilRefused, managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import { readableIds, readableRun, type RunReader } from "../workspace/access.ts";
import { authorize, hasRole } from "../workspace/authorize.ts";
import { awaitingPersonalConsent } from "./consent.ts";
import { nodesOf, type WorkflowDef } from "../workflows/model.ts";

/** Questions of the workspace's runs, and its items about spending, which hang on its spending rows instead (`spending/items.ts`). */
const ofWorkspace = (db: Db, workspaceId: string) =>
  or(
    inArray(questionsTable.runId, db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId))),
    inArray(questionsTable.spendingId, db.select({ id: spending.id }).from(spending).where(eq(spending.workspaceId, workspaceId))),
  );

/** A person's Inbox items in a workspace: every Question and Approval addressed to them, never a consult, which an agent's Job answers (`engine/consults.ts`). */
const inbox = (db: Db, userId: string, workspaceId: string) =>
  and(eq(questionsTable.addresseeId, userId), ne(questionsTable.kind, "consult"), ofWorkspace(db, workspaceId));

/**
 * Another person's answers to the caller's own personal actions, waiting for their consent
 * (`awaitsConsentOf`, the same rule as `Engine.consent`). Read on a query that joins each question's step.
 */
const awaitingConsentOf = (db: Db, userId: string, workspaceId: string) => and(awaitingPersonalConsent(userId), ofWorkspace(db, workspaceId));

type ListingContext = {
  db: Db;
  actorId: string;
  access: { workspaceId: string };
  engine: { checkEscalation: (id: string, actor: { type: "user"; userId: string }) => Promise<string | null>; questionChanged: (workspaceId: string) => void };
};

/** Pending escalations addressed to this person, optionally limited to a particular set of readable runs. */
export function listedEscalations(db: Db, actorId: string, workspaceId: string, subset?: SQL) {
  return db
    .select({ id: questionsTable.id, runId: questionsTable.runId, addresseeId: questionsTable.addresseeId, route: questionsTable.route })
    .from(questionsTable)
    .where(and(inbox(db, actorId, workspaceId), eq(questionsTable.status, "pending"), isNotNull(questionsTable.route), subset));
}

async function checkListed(context: ListingContext) {
  const escalations = await listedEscalations(context.db, context.actorId, context.access.workspaceId);
  for (const { id } of escalations) await context.engine.checkEscalation(id, { type: "user", userId: context.actorId });
  // The workspace's notices too: a reached budget's item closes once nothing holds it, and each goes to whoever it goes to now.
  const changed =
    (await closeRelieved(context.db, context.access.workspaceId)) +
    (await readdressNotices(context.db, context.access.workspaceId)) +
    (await reconcileJobLimits(context.db, context.access.workspaceId));
  if (changed > 0) context.engine.questionChanged(context.access.workspaceId);
}

/**
 * How an escalation reached the caller: its hop, why, and who could no longer be asked before them, for the Inbox's line:
 * by name, or null once they may no longer open the workspace (it may be whoever started the run).
 */
async function escalationOf(db: Db, workspaceId: string, q: typeof questionsTable.$inferSelect) {
  if (!q.route) return null;
  const before = q.route.tried.length > 1 ? q.route.tried[q.route.tried.length - 2]! : null;
  const [previous] = before
    ? await db
        .select({ name: user.name })
        .from(user)
        .where(and(eq(user.id, before), hasRole(db, before, workspaceId)))
    : [];
  // `left`: why that person was passed, for "can no longer be asked" or "didn't answer in 72 h".
  return { addresseeId: q.addresseeId, hop: q.route.hop, reason: q.route.reason, previous: previous?.name ?? null, left: q.route.left ?? null };
}

/**
 * Questions that wait for the owner. Chat questions count too: a chat the owner isn't looking at
 * would block silently. They show inline in their chat as well; answering in either place works.
 */
const waiting = (db: Db, userId: string, workspaceId: string) => and(inbox(db, userId, workspaceId), eq(questionsTable.status, "pending"));

/** What waits for the person, as the Inbox lists it and the bell counts it: their pending items, and the answers awaiting their consent. */
const waitingFor = (db: Db, userId: string, workspaceId: string) => or(waiting(db, userId, workspaceId), awaitingConsentOf(db, userId, workspaceId));

/**
 * How many items need the person: after the Inbox's own check at use, what waits for them, and the
 * items their failures make (`jobs/failures.ts`, one per source), each read with the predicate and
 * the grouping its list reads, so the bell never counts an item the Inbox wouldn't show.
 */
async function pendingCount(context: Parameters<typeof checkListed>[0] & Pick<RunReader, "job">) {
  await checkListed(context);
  const [row] = await context.db
    .select({ n: count() })
    .from(questionsTable)
    .leftJoin(stepRuns, eq(stepRuns.id, questionsTable.stepRunId))
    .where(waitingFor(context.db, context.actorId, context.access.workspaceId));
  const failed = await failureItemsOf({ db: context.db, job: context.job, ownerId: context.actorId }, context.access.workspaceId);
  return { count: row!.n + failed };
}

/**
 * Throws BAD_REQUEST when the answer doesn't fit the question; returns what to deliver (a listed
 * label exactly as listed, free text trimmed). Free-text "Other" is any string, so a label the question doesn't list can't be told
 * from it: it reaches the agent as the owner's own words.
 */
export function check(payload: QuestionPayload, answer: Answer): Answer {
  if (payload.kind !== answer.kind) throw new ORPCError("BAD_REQUEST", message("questions.answer.mismatch"));
  let delivered = answer;
  if (payload.kind === "choice" && answer.kind === "choice") {
    const answers: Record<string, string | string[]> = {};
    const asked = payload.questions.map((q) => q.question);
    if (Object.keys(answer.answers).some((k) => !asked.includes(k))) throw new ORPCError("BAD_REQUEST", message("questions.answer.notAsked"));
    for (const q of payload.questions) {
      const given = answer.answers[q.question];
      const labels = new Set(q.options.map((o) => o.label));
      // A listed label stays exactly as listed (the runner matches labels exactly); only free text is trimmed.
      const picks = (Array.isArray(given) ? given : given === undefined ? [] : [given]).map((p) => (labels.has(p) ? p : p.trim()));
      if (picks.length === 0 || picks.some((p) => p === "")) throw new ORPCError("BAD_REQUEST", message("questions.answer.missing", { question: q.question }));
      if (!q.multiSelect && picks.length > 1) throw new ORPCError("BAD_REQUEST", message("questions.answer.oneOnly", { question: q.question }));
      if (new Set(picks).size !== picks.length) throw new ORPCError("BAD_REQUEST", message("questions.answer.duplicate", { question: q.question }));
      answers[q.question] = Array.isArray(given) ? picks : picks[0]!;
    }
    delivered = { kind: "choice", answers };
  }
  if (payload.kind === "permission" && answer.kind === "permission" && answer.decision === "allow-always" && !payload.canAlwaysAllow) {
    throw new ORPCError("BAD_REQUEST", message("questions.answer.notForGood"));
  }
  return delivered;
}

/** The most done items the Inbox lists (every open one is listed). */
export const MAX_DONE = 100;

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
      .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, context.access.workspaceId)));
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
        workflowName: workflows.name,
        agentId: runs.agentId,
        agentName: jobAgentNameSql,
        triggerId: triggers.id,
        triggerName: triggers.name,
        cause: runs.cause,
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
      trigger: r.triggerId && openable(r.q.runId) ? { id: r.triggerId, name: r.triggerName! } : null,
      kind: r.q.kind,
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
      // A plugin update's Approval: the plugin, and each of Stem's values still waiting, answered on its own.
      update: r.q.payload.kind === "permission" && r.q.payload.toolName === PLUGIN_UPDATE ? await approvalView(context.db, r.q) : null,
    });
  }
  return out;
});

/**
 * The caller's notices (`spending/items.ts`), which have no run for `list` to join: what waits,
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
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  // caller may read (another person's workflow runs and chats are theirs alone).
  const readable = readableRun({ db: context.db, job: context.job, ownerId: context.actorId });
||||||| 018aaf210
  // caller may read (another person's workflow runs, chats and Assistant triggers are theirs alone).
  const reader = { id: context.actorId, readable: readableRun({ db: context.db, job: context.job, ownerId: context.actorId }) };
=======
  // caller may read (another person's chats and Assistant triggers are theirs alone).
  const reader = { id: context.actorId, readable: readableRun({ db: context.db, job: context.job, ownerId: context.actorId }) };
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  for (const q of rows.filter(isNotice)) {
    const p = q.payload;
    const by =
      q.status !== "pending" || p.notice !== "reached"
        ? null
        : p.scope === "workspace"
          ? { scope: "workspace" as const, period: p.period }
          : { scope: p.scope, id: (p.scope === "agent" ? p.agentId : p.triggerId)!, period: p.period };
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
    const reads = await itemReads(context.db, context.access.workspaceId, q);
    // A limit-per-Job item that waits: its Jobs, each by its id, spend, limit and start, read or not.
    const jobs = q.status === "pending" && p.notice === "jobLimit" ? { jobs: await itemJobs(context.db, context.access.workspaceId, q) } : null;
||||||| 018aaf210
    const reads = await itemReads(context.db, context.access.workspaceId, context.actorId, q);
    // A limit-per-Job item that waits: its Jobs, each by its id, spend, limit and start, read or not.
    const jobs = q.status === "pending" && p.notice === "jobLimit" ? { jobs: await itemJobs(context.db, context.access.workspaceId, q) } : null;
=======
    const reads = await itemReads(context.db, context.access.workspaceId, context.actorId, q);
    // A limit-per-Job item that waits: its Jobs, each by its id, spend, limit and start; of a conversation the caller
    // can't read, only its Job's id and limit, to let it spend more, and since when it is paused: never that it isn't.
    const held = q.status === "pending" && p.notice === "jobLimit" ? await itemJobs(context.db, context.access.workspaceId, q) : null;
    // Asked after they are read, as `stillReadable` does: sharing may stop meanwhile.
    const hidden = p.notice === "jobLimit" ? await hiddenSource(context.db, q) : null;
    const jobs = held && { jobs: held.map((j) => (hidden ? { ...j, spentMicros: null, startedAt: null, agentId: null, paused: null } : j)) };
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
    out.push({
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
      ...noticeView(q),
      ...(by ? { waiting: await waitingCounts(context.db, context.access.workspaceId, by, readable) } : {}),
||||||| 018aaf210
      ...noticeView(q),
      ...(by ? { waiting: await waitingCounts(context.db, context.access.workspaceId, by, reader) } : {}),
=======
      ...noticeView(q, hidden),
      ...(by ? { waiting: await waitingCounts(context.db, context.access.workspaceId, by, reader) } : {}),
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
      // The other limits on the same work (which say when a top-up leaves it held), and the trigger spending most.
      ...(reads ?? {}),
      ...(jobs ? { jobLimit: jobs } : {}),
    });
  }
  return out;
});

const countPending = memberProcedure.handler(({ context }) => pendingCount(context));

/** The pending count as it is, then again after every change while the client listens. */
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
  // Before every count, the person's role there, read again: removed, the stream ends.
  const admit = async () => {
    if (!context.job && !(await authorize(context.db, context.actorId, organizationId, workspaceId)))
      throw new ORPCError("FORBIDDEN", message("workspace.membershipNotFound"));
    return { organizationId, workspaceId };
  };
  const currentCount = () => inStreamScope({ ...context, ownerId: context.actorId }, admit, () => pendingCount(context));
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

const answer = memberProcedure.input(z.object({ questionId: z.string(), answer: Answer })).handler(async ({ input, context }) => {
  const [q] = await context.db
    .select()
    .from(questionsTable)
    .where(and(eq(questionsTable.id, input.questionId), inbox(context.db, context.actorId, context.access.workspaceId)));
  // A notice is acknowledged (`acknowledge`), never answered: it has no run to deliver to.
  if (!q || !isRunBound(q)) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
  // Before anything reads its payload: a closed question takes no answer, and an escalation answers only to whom it
  // goes now, checked at use (`Engine.checkEscalation`), as listing it is.
  if (!q.route && q.status !== "pending") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
  if (q.route && (q.status !== "pending" || (await context.engine.checkEscalation(q.id, { type: "user", userId: context.actorId })) !== context.actorId)) {
    // Answered (here, or by a request just before) only for an addressee who still holds its hop, as the history lists it.
    const [now] = await context.db.select().from(questionsTable).where(eq(questionsTable.id, q.id));
    const answered =
      now?.status !== "pending" && now?.addresseeId === context.actorId && isRunBound(now) && (await context.db.transaction((tx) => qualifies(tx, now)));
    throw answered ? new ORPCError("CONFLICT", message("questions.answer.notPending")) : new ORPCError("NOT_FOUND", message("questions.notFound"));
  }
  const delivered = check(q.payload, input.answer);
  // An orphaned question's answer goes as a message (its words, with a prefix), and any question
  // can become orphaned before delivery: the message must fit the protocol too, or it would be lost.
  const asMessage = answerText({ payload: q.payload, answer: delivered });
  if (asMessage.length > TEXT || !storable(asMessage)) {
    throw new ORPCError("BAD_REQUEST", message("questions.answer.tooLong", { max: TEXT - 100 }));
  }
  // The engine's pending → answered update is the atomic step: a second answer finds nothing pending.
  await context.engine.answer(q.id, delivered, { type: "user", userId: context.actorId }).catch((err: unknown) => {
    // The engine's errors on this path all carry their message's key (`data`).
    if (err instanceof EngineError && err.code === "INVALID") throw new ORPCError("BAD_REQUEST", passOn(err));
    if (err instanceof EngineError && err.code === "NOT_PENDING") throw new ORPCError("CONFLICT", passOn(err));
    // A question that is no longer the caller's: re-addressed, or an escalation moved on (checked at use by the engine, as it records the answer).
    if (err instanceof EngineError && err.code === "NOT_FOUND") throw new ORPCError("NOT_FOUND", passOn(err));
    throw err;
  });
});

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
 * The caller closes one of their notices as acknowledged, as its Audit actor: a person's own act,
 * never a Job's. One no longer waiting for them is a CONFLICT, and anything else NOT_FOUND.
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
      throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
    context.engine.questionChanged(workspaceId);
  });

/**
 * "Don't tell me again this month", on an item of an agent's or a trigger's budget: it closes as
 * waited, and that budget opens no item until the month ends (`muteNotice`). Its addressee's, as
 * `acknowledge`; any other notice is refused.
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
    if (done === "none") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
    context.engine.questionChanged(workspaceId);
  });

/** A cents amount a limit per Job may be let up to: at most a million dollars, as every amount field takes. */
const JobCents = z.number().int().min(1).max(100_000_000);
/** At most this many Jobs an answer names: what the item showed. */
const JobIds = z.array(z.string()).max(10_000);

/** A pending limit-per-Job item of the workspace addressed to the caller. */
async function jobLimitItem(context: { db: Db; actorId: string; access: { workspaceId: string } }, questionId: string) {
  const [q] = await context.db
    .select()
    .from(questionsTable)
    .where(
      and(
        eq(questionsTable.id, questionId),
        eq(questionsTable.kind, "notice"),
        eq(questionsTable.status, "pending"),
        sql`${questionsTable.payload}->>'notice' = 'jobLimit'`,
        inbox(context.db, context.actorId, context.access.workspaceId),
      ),
    );
  if (!q) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
  return q;
}

/**
 * "Let them go on, up to [$10] each": of the Jobs its limit-per-Job item showed (`runIds`), those a
 * limit per Job still holds, by id, each with a limit of its own of `cents`; Jobs
 * that joined since stay on it. Its addressee's, while they manage the workspace, with
 * `budget.jobLimitAnswered`; the item closes once no Job is left on it.
 */
const letGoOn = managerProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string(), runIds: JobIds, cents: JobCents }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const q = await jobLimitItem(context, input.questionId);
    // A workflow run's limit is its run's, for all its agent steps: raising one step's alone needs the agent's limit raised in settings.
    if ((q.payload as JobLimitPayload).source.kind === "workflowRun") throw new ORPCError("BAD_REQUEST", message("inbox.jobLimit.workflowRun"));
    // Only the item's Jobs are locked, which no chat or workflow run is among, whatever the caller names.
    const shown = await answerable(context.db, workspaceId, q, input.runIds);
    let ids: string[] = [];
    const release = await context.db.transaction(async (tx) => {
      // Its Jobs' runs that still go first, in the order the engine locks runs (`lockRuns`, with no asker), then the budget time zone's lock,
      // shared: runs, the zone, then spending rows, the order every spending path takes them (`spending/reservations.ts`).
      // A limit's change takes the zone exclusively, so none commits between this read and this write.
      await lockRuns(tx, [], and(eq(runs.workspaceId, workspaceId), inArray(runs.id, shown), activeRun));
      await lockedZone(tx, workspaceId);
      // Read again in the write: only the shown Jobs a limit per Job still holds now, under a limit below this one, so an answer
      // never lowers a limit raised since it was shown.
      const asked = new Set(shown);
      const held = (await itemJobs(tx, workspaceId, q)).filter((j) => asked.has(j.runId) && j.limitCents < input.cents);
      // Only raised, checked in the write itself: another answer committed meanwhile with a higher amount keeps its own.
      const raised = held.length
        ? await tx
            .update(runs)
            .set({ jobLimitCents: input.cents })
            .where(and(inArray(runs.id, [...new Set(held.map((j) => j.runId))]), or(isNull(runs.jobLimitCents), sql`${runs.jobLimitCents} < ${input.cents}`)))
            .returning({ id: runs.id })
        : [];
      ids = raised.map((r) => r.id);
      if (ids.length === 0) throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
      await recordAudit(tx, {
        workspaceId,
        ownerId: context.actorId,
        actor: { type: "user", userId: context.actorId },
        action: "budget.jobLimitAnswered",
        resource: { type: "budget" },
        details: { scope: "job", answer: "let-go-on", limit: input.cents, jobs: ids.length },
      });
      return context.engine.budgetChanged(tx, workspaceId, "raise");
    });
    await release();
    await reconcileJobLimits(context.db, workspaceId, {
      answer: { kind: "notice", action: "let-go-on", cents: input.cents },
      by: { type: "user", userId: context.actorId },
      answered: q.id,
    });
    context.engine.questionChanged(workspaceId);
    return { jobs: ids.length };
  });

/**
 * "Stop these 3 Jobs", once confirmed: of the Jobs its limit-per-Job item showed, those a limit per
 * Job still holds, by id, checked again under their locks. Its addressee's (a
 * manager, or a workflow run's starter stopping their own run), with `budget.jobLimitAnswered`. A Job a
 * conversation consulted is its person's alone to stop, shared or not (`itemJobs`).
 */
const stopJobLimit = memberProcedure
  .use(notJob)
  .input(z.object({ questionId: z.string(), runIds: JobIds }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const q = await jobLimitItem(context, input.questionId);
    // A member stops only their own workflow run; others' Jobs take a manager, read now (a demoted addressee's item hasn't moved yet).
    const own = (q.payload as JobLimitPayload).source.kind === "workflowRun";
    if (!own && context.access.role !== "owner" && context.access.role !== "manager") throw new ORPCError("FORBIDDEN", message("workspace.managerOnly"));
    const ids = await answerable(context.db, workspaceId, q, input.runIds, { stop: true });
    if (ids.length === 0) throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
    const { stopped, out } = await context.db.transaction(async (tx) => {
      const done = await context.engine.stopRuns(tx, ids, (locked) => answerable(tx, workspaceId, q, locked, { stop: true }));
      if (done.stopped.length)
        await recordAudit(tx, {
          workspaceId,
          ownerId: context.actorId,
          actor: { type: "user", userId: context.actorId },
          action: "budget.jobLimitAnswered",
          resource: { type: "budget" },
          details: { scope: "job", answer: "stopped", jobs: done.stopped.length },
        });
      return done;
    });
    context.engine.settled(out);
    await reconcileJobLimits(context.db, workspaceId, {
      answer: { kind: "notice", action: "stopped" },
      by: { type: "user", userId: context.actorId },
      answered: q.id,
    });
    context.engine.questionChanged(workspaceId);
    return { jobs: stopped.length };
  });

export const questions = { list, notices, count: countPending, stream, answer, consent, acknowledge, mute, letGoOn, stopJobLimit };
