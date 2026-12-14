import { ChatSelection } from "../harnesses/model.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { agents, messages, questions, runs, stepRuns, triggers, user } from "../db/schema.ts";
import { messageRow } from "../engine/message-parts.ts";
import { isRunBound, messageView, questionView } from "../engine/views.ts";
import { inPlacedScope, memberProcedure, signedInProcedure, type Admitted } from "../rpc/context.ts";
import { placeOfRun } from "../workspace/authorize.ts";
import { knownTimezone } from "../workflows/schedule.ts";
import { engineError, runQuestion } from "../workflows/procedures.ts";
import { jobAgentNameSql } from "./agent-name.ts";
import { consultsOfJob } from "./consults.ts";
import { otherStarter, readableRun } from "../workspace/access.ts";
import { message } from "../messages/index.ts";

/** The workspace's Jobs, whoever started them. */
const jobsOf = (c: Pick<Admitted, "access">) => and(eq(runs.workspaceId, c.access.workspaceId), eq(runs.source, "agent"));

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
      .select({ id: triggers.id, config: triggers.config, enabled: triggers.enabled })
      .from(triggers)
      .innerJoin(agents, eq(agents.id, triggers.agentId))
      .where(
        and(
          eq(triggers.id, input.triggerId),
          eq(agents.workspaceId, context.access.workspaceId),
          or(isNull(agents.builtIn), eq(agents.ownerId, context.actorId)),
        ),
      );
    if (!trigger) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    if (trigger.config.kind !== "manual") throw new ORPCError("BAD_REQUEST", message("jobs.manualOnly"));
    if (!trigger.enabled) throw new ORPCError("BAD_REQUEST", message("jobs.disabled"));
    if (context.job && input.chatSelection) throw new ORPCError("FORBIDDEN", message("auth.ownerOnly"));
    if (context.job && input.skillId) throw new ORPCError("FORBIDDEN", message("workflows.ownerSkill"));
    const runId = await context.engine.startJob(trigger.id, context.actorId, input.timezone, input.skillId, input.chatSelection).catch(engineError);
    if (trigger.config.placement !== "chat") return { runId };
    const [chat] = await context.db
      .select({ sessionId: stepRuns.sessionId })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, trigger.id)));
    return { runId, ...(chat?.sessionId ? { chatSessionId: chat.sessionId } : {}) };
  });

/** A Job's definition, as it was created: what its run page and its conversation name the steps from. */
const runNotFound = () => new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
const def = signedInProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) =>
  inPlacedScope(context, await placeOfRun(context.db, input.runId), runNotFound, async () => {
    const [run] = await context.db
      .select({ def: runs.def })
      .from(runs)
      .where(and(eq(runs.id, input.runId), readableRun(context)));
    if (!run?.def) throw runNotFound();
    return run.def;
  }),
);

/** The consults of a Job, for its page: those it asked, and the one it answers (`consults.ts`). */
const consults = memberProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) => {
  const [run] = await context.db
    .select({ id: runs.id, workspaceId: runs.workspaceId, cause: runs.cause })
    .from(runs)
    .where(and(eq(runs.id, input.runId), jobsOf(context)));
  if (!run) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
  return consultsOfJob(context.db, run);
});

/**
 * A Job as `jobs.list` and `jobs.get` show it: what made it, how it went, never its token or
 * snapshot. A poll item's id is what the tool read (it may be a subject line), so it stays out,
 * as in a trigger's polls for a Job. `agentId` is null once its agent was deleted, and
 * `agentName` then says so (`agent-name.ts`). `startedBy` names its person, when not the reader.
 */
function jobView({ run: r, agentName, startedBy }: { run: typeof runs.$inferSelect; agentName: string | null; startedBy: string | null }) {
  const { id, agentId, triggerId, status, error, createdAt, finishedAt } = r;
  const cause = r.cause?.kind === "poll" ? { kind: r.cause.kind, triggerId: r.cause.triggerId, depth: r.cause.depth } : r.cause;
  return { id, agentId, agentName, startedBy, triggerId, status, cause, error, createdAt, finishedAt };
}

/** Jobs with their agent's name and, when not `readerId`, their person's, as `jobView` takes them. */
const selectJobs = (db: Db, readerId: string) =>
  db
    .select({ run: runs, agentName: jobAgentNameSql, startedBy: user.name })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(user, otherStarter(readerId));

/** How many Jobs `jobs.list` gives, newest first. */
export const JOBS_PAGE = 50;

/**
 * The workspace's latest Jobs, of one agent or one trigger, or with one status: who ran, why, how it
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
  .handler(async ({ input, context }) => {
    const rows = await selectJobs(context.db, context.actorId)
      .where(
        and(
          jobsOf(context),
          input.agentId ? eq(runs.agentId, input.agentId) : undefined,
          input.triggerId ? eq(runs.triggerId, input.triggerId) : undefined,
          input.status ? eq(runs.status, input.status) : undefined,
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(JOBS_PAGE);
    const ids = rows.map((r) => r.run.id);
    const open = ids.length
      ? await context.db
          .select({ id: questions.id, runId: questions.runId })
          .from(questions)
          .where(and(inArray(questions.runId, ids), eq(questions.status, "pending")))
          .orderBy(asc(questions.createdAt))
      : [];
    return rows.map((r) => ({ ...jobView(r), openQuestionIds: open.filter((q) => q.runId === r.run.id).map((q) => q.id) }));
  });

/** How many messages of a transcript `jobs.get` gives at most at once. */
export const MAX_MESSAGES = 200;

const jobNotFound = () => new ORPCError("NOT_FOUND", message("jobs.notFound"));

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
  .handler(async ({ input, context }) =>
    inPlacedScope(context, await placeOfRun(context.db, input.id), jobNotFound, async () => {
      const [job] = await selectJobs(context.db, context.ownerId).where(and(eq(runs.id, input.id), readableRun(context), eq(runs.source, "agent")));
      if (!job) throw jobNotFound();
      const { run } = job;
      const [transcript, [total], asked, steps] = await Promise.all([
        context.db.select(messageRow).from(messages).where(eq(messages.runId, run.id)).orderBy(asc(messages.position)).offset(input.offset).limit(input.limit),
        context.db.select({ n: count() }).from(messages).where(eq(messages.runId, run.id)),
        context.db.select().from(questions).where(eq(questions.runId, run.id)).orderBy(asc(questions.createdAt)),
        context.db.select().from(stepRuns).where(eq(stepRuns.runId, run.id)),
      ]);
      return {
        ...jobView(job),
        messages: transcript.map(messageView),
        totalMessages: total?.n ?? 0,
        // Each with its step, as `runs.get` reads it: an answer's consent says whether its Job ended.
        questions: await Promise.all(
          asked.filter(isRunBound).map((q) =>
            runQuestion(
              context.db,
              context.job ?? context.ownerId,
              questionView(
                q,
                steps.find((s) => s.id === q.stepRunId),
              ),
            ),
          ),
        ),
      };
    }),
  );

export const jobs = { start, def, consults, list, get };
