import { isRestricted } from "../access/kinds.ts";
import { ChatSelection } from "../harnesses/model.ts";
import { refuseNaming, triggerTables } from "../data/managers-only.ts";
import { tableCaller } from "../data/table-access.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { agents, events, type JobCause, messages, questions, runs, stepRuns, triggers } from "../db/schema.ts";
import { eventOutputs } from "../engine/job-def.ts";
import { JOB } from "../triggers/model.ts";
import { readsTable, recordedChanges, triable } from "../triggers/recorded-changes.ts";
import { messageRow } from "../engine/message-parts.ts";
import { isRunBound, messageView, questionView } from "../engine/views.ts";
import { memberProcedure, notJob, signedInProcedure, type Admitted, type InitialContext } from "../rpc/context.ts";
import { CHECK_SINCE_MS, countCheck, readPoll, rebaselines, trialProblem } from "../triggers/procedures.ts";
import type { KeptInput } from "../engine/kept-input.ts";
import { calledBy, recordAudit } from "../audit/record.ts";
import { knownTimezone } from "../workflows/schedule.ts";
import { engineError, requireOwnedRun, runQuestion } from "../workflows/procedures.ts";
import { jobAgentNameFor } from "./agent-name.ts";
import { consultsOfJob } from "./consults.ts";
import { helpersOfJob, helperWords } from "./helpers.ts";
import { jobDid } from "./did.ts";
import { RerunRefused, rerunJob } from "./rerun.ts";
import { authorize } from "../workspace/authorize.ts";
import { rightsOf } from "../platform/rights.ts";
import { inReadableRun, readableIds, readableRun, runNotFound, type RunReader, stillReadable } from "../workspace/access.ts";
import { recordingReads } from "../workspace/private-reads.ts";
import { message } from "../messages/index.ts";
import { openTrigger, type TriggerReader, triggerReader } from "../triggers/access.ts";

/** A member procedure's caller as a run reader: its person is the actor. */
const asReader = (c: Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId">) => ({ db: c.db, job: c.job, ownerId: c.actorId });

/** The workspace's Jobs a reader may read (`readableRun`), a person and a Job alike. */
export const visibleJobs = (c: Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId" | "access">) =>
  and(eq(runs.workspaceId, c.access.workspaceId), eq(runs.source, "agent"), readableRun(asReader(c)));

/** Starts a Job of a manual trigger, in the owner's `timezone` when the browser gives it; a chat placement also gives the conversation's session. */
const start = memberProcedure
  .input(
    z.object({
      triggerId: z.string(),
      chatSelection: ChatSelection.optional(),
      timezone: z.string().refine(knownTimezone, "workflows.schedule.unknownTimezone").optional(),
      skillId: z.string().max(64).optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    const [trigger] = await context.db
      .select({
        id: triggers.id,
        config: triggers.config,
        access: triggers.access,
        enabled: triggers.enabled,
        agent: { id: agents.id, name: agents.name, workspaceId: agents.workspaceId, harnessId: agents.harnessId },
      })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(and(eq(triggers.id, input.triggerId), eq(agents.workspaceId, context.access.workspaceId), openTrigger(triggerReader(context))));
    if (!trigger) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    if (trigger.config.kind !== "manual") throw new ORPCError("BAD_REQUEST", message("jobs.manualOnly"));
    if (!trigger.enabled) throw new ORPCError("BAD_REQUEST", message("jobs.disabled"));
    // Asked again here: the trigger may have changed since the page was approved.
    // A private or Custom one starts from no page, its owner's press included: whoever wrote the page would choose when.
    if (context.fromPage && (trigger.config.placement === "chat" || isRestricted(trigger))) throw new ORPCError("FORBIDDEN", message("pages.notAllowed"));
    if (context.job && input.chatSelection) throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
    if (context.job && input.skillId) throw new ORPCError("FORBIDDEN", message("workflows.ownerSkill"));
    const runId = await context.engine
      .startJob(trigger.id, context.actorId, input.timezone, input.skillId, input.chatSelection, context.fromPage, context.auditCall)
      .catch(engineError);
    if (trigger.config.placement !== "chat") return { runId };
    const [chat] = await context.db
      .select({ sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, trigger.id)));
    return { runId, ...(chat?.sessionId ? { chatSessionId: chat.sessionId } : {}) };
  });

/** A trigger of the person's workspace open to them, with its workspace: not found otherwise. */
async function triggerOf(context: Pick<InitialContext, "db"> & Admitted, triggerId: string) {
  const [found] = await context.db
    .select({ trigger: triggers, workspaceId: agents.workspaceId })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.id, triggerId), eq(agents.workspaceId, context.access.workspaceId), openTrigger(triggerReader(context))));
  if (!found) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return found;
}

/**
 * Tries a Schedule, Poll or Table change trigger once, on or off: one Job starts now for the person who pressed, marked a
 * trial (`Engine.startFromInput`): every change it wants waits for them, and it runs on their own subscription where the
 * agent would use it for their work (`ownActor`), else on the workspace's credential. A
 * schedule's starts as if it fired now; a poll's on one item a read of the poll finds now (`readPoll`, items since a day ago,
 * as a check): `itemId`'s, or the first; a Table change's on the recorded change `eventId`, one the trigger watches and whose
 * row meets its conditions now (`recorded-changes.ts`). Nothing of the trigger's polls, fires or cap changes. A person's
 * only, never a Job's.
 */
const tryTrigger = memberProcedure
  .use(notJob)
  .input(z.object({ triggerId: z.string(), itemId: z.string().max(500).optional(), eventId: z.string().max(100).optional() }))
  .handler(async ({ input, context }) => {
    const found = await triggerOf(context, input.triggerId);
    const { trigger } = found;
    const config = trigger.config;
    if (config.kind !== "schedule" && config.kind !== "poll" && (config.kind !== "primitive" || config.tableId === JOB))
      throw new ORPCError("BAD_REQUEST", message("jobs.tryKinds"));
    // A member tries nothing on a table only managers open: the trial is theirs, and would show them its rows.
    await refuseNaming(context.db, context, triggerTables(config, trigger.doneWhen), "data.table.managersOnlyUse");
    const refused = await trialProblem(context.db, trigger.agentId, context.actorId);
    if (refused) throw new ORPCError("BAD_REQUEST", message(refused));
    const now = (context.now ?? (() => new Date()))();
    let kept: KeptInput;
    if (config.kind === "schedule") kept = { kind: "schedule", scheduledFor: now.toISOString() };
    else if (config.kind === "primitive") {
      const [event] = input.eventId
        ? await context.db
            .select()
            .from(events)
            .where(and(eq(events.id, input.eventId), eq(events.workspaceId, found.workspaceId)))
        : [];
      if (!event || !(await triable(context.db, trigger, event))) throw new ORPCError("BAD_REQUEST", message("jobs.tryNoChange"));
      if (!(await readsTable(context.db, trigger.agentId, event.tableId))) throw new ORPCError("BAD_REQUEST", message("engine.fail.scope.tableNow"));
      kept = { kind: "event", eventId: event.id, outputs: eventOutputs(event) };
    } else {
      countCheck(context.actorId, now);
      const read = await readPoll(context, { id: trigger.agentId, workspaceId: found.workspaceId }, config, new Date(now.getTime() - CHECK_SINCE_MS), trigger);
      // Its read is a call of the tool outside any Job: recorded as a poll's, with how many items it found.
      await recordAudit(context.db, {
        ...calledBy(context),
        action: "poll.run",
        resource: { type: "trigger", id: trigger.id },
        result: read.ok ? "ok" : read.refused ? "refused" : "failed",
        details: { agentId: trigger.agentId, triggerId: trigger.id, toolId: config.toolId, status: "tried", found: read.ok ? read.items.length : 0 },
      });
      const item = read.ok ? read.items.find((i) => (input.itemId === undefined || i.id === input.itemId) && !i.tooLarge) : undefined;
      if (!item) throw new ORPCError("BAD_REQUEST", message("jobs.tryNoItem"));
      kept = { kind: "poll", itemId: item.id, content: item.content };
    }
    const runId = await context.engine
      .startFromInput(trigger.id, context.actorId, kept, {
        trial: true,
        // A poll's item only under the source that read it, now that the Job's transaction holds the trigger: an edit meanwhile refuses it.
        inTx: async (tx) => {
          const { config } = trigger;
          if (config.kind !== "poll") return;
          const [now] = await tx.select({ config: triggers.config }).from(triggers).where(eq(triggers.id, trigger.id));
          if (!now || rebaselines({ config, enabled: true }, now.config, true)) throw new ORPCError("BAD_REQUEST", message("jobs.tryNoItem"));
        },
      })
      .catch(engineError);
    return { runId };
  });

/** The recorded changes a Table change trigger may be tried on (`recordedChanges`), for its sheet. A person's only. */
const tryChanges = memberProcedure
  .use(notJob)
  .input(z.object({ triggerId: z.string() }))
  .handler(async ({ input, context }) => {
    const { trigger, workspaceId } = await triggerOf(context, input.triggerId);
    await refuseNaming(context.db, context, triggerTables(trigger.config, trigger.doneWhen), "data.table.managersOnlyUse");
    return recordedChanges(context.db, tableCaller(context), workspaceId, trigger);
  });

/**
 * Runs a failed Job again (`rerunJob`): its person, or a person who manages its workspace, never a Job; anyone else
 * gets NOT_FOUND, as for a Job not there. Its person's streams then hear that what needs them changed.
 */
const rerun = signedInProcedure
  .use(notJob)
  .input(z.object({ runId: z.string() }))
  .handler(async ({ input, context }) => {
    const done = await inReadableRun(context, input.runId, async (run, place) => {
      const role = await authorize(context.db, context.ownerId, place.organizationId, place.workspaceId);
      const now = (context.now ?? (() => new Date()))();
      const started = await rerunJob(context, run, context.ownerId, role, now).catch((err: unknown) => {
        if (err instanceof RerunRefused) throw new ORPCError("BAD_REQUEST", message(err.key));
        return engineError(err);
      });
      if (started?.acknowledged && run.ownerId) context.engine.attentionChanged(run.workspaceId, run.ownerId);
      return started;
    });
    if (!done) throw runNotFound();
    return { runId: done.runId };
  });

/** A Job's definition, as it was created: what its run page and its conversation name the steps from. */
const def = signedInProcedure.input(z.object({ runId: z.string() })).handler(({ input, context }) =>
  inReadableRun(context, input.runId, ({ id }) =>
    recordingReads(context, async (db) => {
      const [run] = await db.select({ def: runs.def, conversationId: runs.conversationId }).from(runs).where(eq(runs.id, id));
      if (!run?.def) throw runNotFound();
      return { value: run.def, from: [run.conversationId] };
    }),
  ),
);

/** The consults of a Job, for its page: those it asked, and the one it answers (`consults.ts`). */
const consults = memberProcedure.input(z.object({ runId: z.string() })).handler(({ input, context }) =>
  stillReadable(asReader(context), input.runId, async () => {
    const [run] = await context.db
      .select({ id: runs.id, workspaceId: runs.workspaceId, cause: runs.cause })
      .from(runs)
      .where(and(eq(runs.id, input.runId), visibleJobs(context)));
    if (!run) throw runNotFound();
    return consultsOfJob(asReader(context), run);
  }),
);

/** The helpers of a Job, for its page (`helpers.ts`): whoever may read the Job, through the same check as its consults. */
const helpers = memberProcedure.input(z.object({ runId: z.string() })).handler(({ input, context }) =>
  stillReadable(asReader(context), input.runId, async () => {
    const [run] = await context.db
      .select({ id: runs.id, finishedAt: runs.finishedAt })
      .from(runs)
      .where(and(eq(runs.id, input.runId), visibleJobs(context)));
    if (!run) throw runNotFound();
    return helpersOfJob(context.db, run);
  }),
);

/** What one helper of a Job was asked and wrote, as its row is opened: whoever may read the Job, through the same check. */
const helper = memberProcedure.input(z.object({ runId: z.string(), helperId: z.string() })).handler(({ input, context }) =>
  stillReadable(asReader(context), input.runId, async () => {
    const [run] = await context.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, input.runId), visibleJobs(context)));
    if (!run) throw runNotFound();
    // One it doesn't have says nothing.
    return (await helperWords(context.db, run.id, input.helperId)) ?? { prompt: "", text: "" };
  }),
);

/**
 * A Job as `jobs.list` and `jobs.get` show it: what made it, how it went, never its token or
 * snapshot. A poll item's id is what the tool read (it may be a subject line), so it stays out,
 * as in a trigger's polls for a Job. `agentId` is null once its agent was deleted, and
 * `agentName` then says so (`agent-name.ts`). `readable`: the Jobs of its cause that the reader can open.
 */
function jobView({ run: r, agentName }: JobRow, readable: Set<string>) {
  const { id, agentId, triggerId, status, error, createdAt, finishedAt } = r;
  return { id, agentId, agentName, triggerId, status, cause: r.cause && causeView(r.cause, readable), error, createdAt, finishedAt };
}

/** What made a Job, as its reader sees it: another Job by its id only when they can open that one (`readableIds`). */
function causeView(cause: JobCause, readable: Set<string>) {
  if (cause.kind === "poll" || cause.kind === "webhook") return { kind: cause.kind, triggerId: cause.triggerId, depth: cause.depth };
  if (cause.kind !== "event" && cause.kind !== "consult") return cause;
  // The question is the asking Job's: it goes with its id.
  if (cause.kind === "consult") return readable.has(cause.jobId) ? cause : { kind: cause.kind, depth: cause.depth };
  const { jobId, rootJobId, ...event } = cause;
  return { ...event, ...(jobId && readable.has(jobId) ? { jobId } : {}), ...(rootJobId && readable.has(rootJobId) ? { rootJobId } : {}) };
}

type JobRow = Awaited<ReturnType<typeof selectJobs>>[number];
/** Of these Jobs, and those their causes name, the ones the reader can open. */
const readableCauses = (reader: RunReader, rows: JobRow[]) =>
  readableIds(
    reader,
    rows.flatMap(({ run: { id, cause } }) => [
      id,
      ...(cause?.kind === "event" ? [cause.jobId, cause.rootJobId] : cause?.kind === "consult" ? [cause.jobId] : []),
    ]),
  );

/** Jobs with their agent's name, as `jobView` takes them. */
const selectJobs = (reader: TriggerReader) =>
  reader.db
    .select({ run: runs, agentName: jobAgentNameFor(reader) })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId));

/** How many Jobs `jobs.list` gives, newest first. */
export const JOBS_PAGE = 50;

/**
 * The latest Jobs the reader may read, of one agent or one trigger, or with one status: who ran, why, how it
 * went, and the ids of its Questions and Approvals still waiting. No workflow run.
 */
const list = memberProcedure
  .input(
    z.object({
      agentId: z.string().optional(),
      triggerId: z.string().optional(),
      status: z.enum(["running", "waiting", "succeeded", "failed"]).optional(),
    }),
  )
  .handler(({ input, context }) =>
    recordingReads(context, async (db) => {
      const reader = { ...context, db };
      const rows = await selectJobs({ ...triggerReader(context), db })
        .where(
          and(
            visibleJobs(reader),
            input.agentId ? eq(runs.agentId, input.agentId) : undefined,
            input.triggerId ? eq(runs.triggerId, input.triggerId) : undefined,
            input.status ? eq(runs.status, input.status) : undefined,
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(JOBS_PAGE);
      const ids = rows.map((r) => r.run.id);
      const open = ids.length
        ? await db
            .select({ id: questions.id, runId: questions.runId })
            .from(questions)
            // One asked apart isn't its Job's to wait for: it is in its person's Inbox (`tools/ask-later.ts`).
            .where(and(inArray(questions.runId, ids), eq(questions.status, "pending"), eq(questions.apart, false)))
            .orderBy(asc(questions.createdAt))
        : [];
      const readable = await readableCauses(asReader(reader), rows);
      // Their questions are newer than the rows: one no longer shared since is left out (`stillReadable`).
      const shown = rows.filter((r) => readable.has(r.run.id));
      return {
        value: shown.map((r) => ({ ...jobView(r, readable), openQuestionIds: open.filter((q) => q.runId === r.run.id).map((q) => q.id) })),
        from: shown.map((r) => r.run.conversationId),
      };
    }),
  );

/** How many messages of a transcript `jobs.get` gives at most at once. */
export const MAX_MESSAGES = 200;

/**
 * One Job with its transcript (a page of its messages, oldest first, and how many it has) and
 * its Questions and Approvals, answered ones included.
 */
const get = signedInProcedure
  .input(
    z.object({
      id: z.string(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(MAX_MESSAGES).default(50),
    }),
  )
  .handler(({ input, context }) =>
    inReadableRun(context, input.id, (run) =>
      recordingReads(context, async (db) => {
        const [job] =
          run.source === "agent" ? await selectJobs({ ...triggerReader({ ...context, actorId: context.ownerId }), db }).where(eq(runs.id, run.id)) : [];
        if (!job) throw runNotFound();
        // One after the other: a Job's are on one connection.
        const transcript = await db
          .select(messageRow)
          .from(messages)
          .where(eq(messages.runId, run.id))
          .orderBy(asc(messages.position))
          .offset(input.offset)
          .limit(input.limit);
        const [total] = await db.select({ n: count() }).from(messages).where(eq(messages.runId, run.id));
        const asked = await db.select().from(questions).where(eq(questions.runId, run.id)).orderBy(asc(questions.createdAt));
        const steps = await db.select().from(stepRuns).where(eq(stepRuns.runId, run.id));
        // What its person is asked apart is about their own account: told to them alone.
        const theirs = context.ownerId === run.ownerId && !context.job;
        // Each with its step, as `runs.get` reads it: an answer's consent says whether its Job ended.
        const views = [];
        for (const q of asked.filter(isRunBound).filter((q) => theirs || !q.apart))
          views.push(
            await runQuestion(
              db,
              context.job ?? context.ownerId,
              questionView(
                q,
                steps.find((s) => s.id === q.stepRunId),
              ),
              context.secrets,
            ),
          );
        return {
          value: {
            ...jobView(job, await readableCauses({ ...context, db }, [job])),
            messages: transcript.map(messageView),
            totalMessages: total?.n ?? 0,
            questions: views,
          },
          from: [job.run.conversationId],
        };
      }),
    ),
  );

/**
 * What a Job did, from its own Audit rows (`did.ts`), for anyone who may read it: counts per table and per tool action,
 * what it asked and was answered, memory written, consults, refusals. Another person's private memory is left out, and a
 * reading Job sees only its own tables' rows.
 */
const did = signedInProcedure.input(z.object({ runId: z.string() })).handler(({ input, context }) =>
  inReadableRun(context, input.runId, async (run) => {
    if (run.source !== "agent") throw runNotFound();
    const tables = context.job ? ((await rightsOf(context.db, context.job))?.tables ?? []) : undefined;
    return jobDid(context.db, { id: context.ownerId, job: context.job }, run, tables);
  }),
);

/**
 * The person lets a Job or a conversation they started by hand, with what it consults, go on past the limit they set on
 * their own subscription, when it holds one of them, until the reset they wait for (`Engine.continuePastPlanLimit`): theirs alone, never a Job's nor a manager's.
 */
const continuePastPlanLimit = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string() }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    if (!(await context.engine.continuePastPlanLimit(input.runId, context.actorId))) throw new ORPCError("CONFLICT", message("jobs.notAtPlanLimit"));
  });

/**
 * Its subscriber continues a Job or a conversation paused on an enrollment they stopped, once they enrolled the same CLI
 * on the same runner again (`Engine.continueOnSubscription`): theirs alone, never another person's enrollment.
 */
const continueOnSubscription = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string() }))
  .handler(async ({ input, context }) => {
    await requireOwnedRun(asReader(context), input.runId);
    if (!(await context.engine.continueOnSubscription(input.runId, context.actorId))) throw new ORPCError("CONFLICT", message("jobs.nothingToContinue"));
  });

export const jobs = {
  start,
  try: tryTrigger,
  tryChanges,
  rerun,
  def,
  consults,
  helpers,
  helper,
  list,
  get,
  did,
  continuePastPlanLimit,
  continueOnSubscription,
};
