import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, isNotNull, not, notExists, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import { rowLabels } from "../data/rows.ts";
import type { Tx } from "../db/client.ts";
import { agents, type CaseInput, cases as casesTable, runLimits, runs, stepRuns, user } from "../db/schema.ts";
import { ACTIVE_RUN } from "../engine/discovery.ts";
import { lockAgents, lockRuns } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { lockContentPeriod } from "../retention/cases.ts";
import { runContentUntil, runOver } from "../retention/period.ts";
import { runContentDue } from "../retention/runs.ts";
import { type Admitted, type InitialContext, memberProcedure, notJob } from "../rpc/context.ts";
import { oneLine, storableText, StorableText } from "../text.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { JOB } from "../triggers/model.ts";
import { readableIds, readableRun, runNotFound } from "../workspace/access.ts";
import { keptOf } from "../engine/kept-input.ts";

// The inputs of an agent's Jobs its people keep, to check a change of the agent against. Whoever may edit the agent
// (`agents.update`: every member of its workspace, never a Job here) keeps, lists and deletes them.

export const MAX_CASES = 20;
export const MAX_TITLE = 200;
export const MAX_NOTE = 1000;

const asReader = (c: Pick<InitialContext, "db" | "job"> & Pick<Admitted, "actorId">) => ({ db: c.db, job: c.job, ownerId: c.actorId });
const agentNotFound = () => new ORPCError("NOT_FOUND", message("agent.notFound"));
const notFound = () => new ORPCError("NOT_FOUND", message("cases.notFound"));

/** The input a case may copy from the Job; null for any other. A Job's event is no table change, and a private trigger's Job is its owner's alone, as a case never is. */
function caseInput(run: typeof runs.$inferSelect): CaseInput | null {
  if (run.conversationId !== null) return null;
  const kept = keptOf(run);
  if (kept?.kind === "poll" || kept?.kind === "webhook") return kept;
  return kept?.kind === "event" && kept.outputs.table_id !== JOB ? kept : null;
}

/** The first line of an item or a delivery, or the changed row's title as it is now; the item's, the delivery's or the row's id without one. */
async function titleOf(tx: Tx, workspaceId: string, keeperId: string, input: CaseInput): Promise<string> {
  const firstLine = (text: string) =>
    text
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .find(Boolean);
  let title: string | undefined;
  if (input.kind === "event") {
    const rowId = input.outputs.row_id ?? "";
    const row = (await rowLabels(tx, { type: "user", userId: keeperId, workspaceId }, [rowId], MAX_TITLE))[rowId];
    // An agent's cases are listed to every member: a row of a table only managers open gives the title nothing.
    const shown = row && !row.managersOnly ? row.label : "";
    title = firstLine(shown) ?? rowId;
  } else title = firstLine(input.kind === "poll" ? input.content : (input.outputs.body ?? "")) ?? input.itemId;
  return storableText(oneLine(title).slice(0, MAX_TITLE));
}

/** Keeps an ended Job's input as a case of its agent, until the Job's content would go; the case it has already, when it has one. */
const keep = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(64), note: StorableText(MAX_NOTE).trim().optional() }))
  .handler(({ input, context }) => {
    const { workspaceId, organizationId } = context.access;
    const now = (context.now ?? (() => new Date()))();
    return context.db.transaction(async (tx) => {
      const readable = and(eq(runs.id, input.runId), eq(runs.workspaceId, workspaceId), eq(runs.source, "agent"), readableRun(asReader(context)));
      const [found] = await tx.select({ agentId: runs.agentId }).from(runs).where(readable);
      if (!found) throw runNotFound();
      const { agentId } = found;
      if (!agentId) throw agentNotFound();
      await lockContentPeriod(tx, organizationId, "keep");
      // The agent, so two people keeping at once are counted one after the other; then the Job, so no sweep empties it meanwhile.
      const [agent] = await lockAgents(
        tx,
        and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), openAgent(triggerReader(context))),
        "no key update",
      );
      if (!agent) throw agentNotFound();
      const [existing] = await tx
        .select({ id: casesTable.id })
        .from(casesTable)
        .where(and(eq(casesTable.sourceRunId, input.runId), eq(casesTable.agentId, agentId)));
      if (existing) return existing;
      await lockRuns(tx, [input.runId]);
      const [job] = await tx
        .select({ run: runs, over: sql<boolean>`${runOver}`, due: sql<boolean>`${runContentDue(now)}`, contentUntil: runContentUntil })
        .from(runs)
        .where(readable);
      if (!job) throw runNotFound();
      const kept = caseInput(job.run);
      if (!kept) throw new ORPCError("BAD_REQUEST", message("cases.kinds"));
      // Its cases are read by whoever opens the agent: a Job held to anything else not open to all (`limits.ts`), a Custom trigger's
      // say, would give them what its trigger's readers alone may see.
      const [limited] = await tx
        .select({ itemId: runLimits.itemId })
        .from(runLimits)
        .where(and(eq(runLimits.runId, input.runId), not(and(eq(runLimits.itemType, "agent"), eq(runLimits.itemId, agentId))!)))
        .limit(1);
      if (limited) throw new ORPCError("BAD_REQUEST", message("cases.restricted"));
      if (job.run.contentRemovedAt || job.due) throw new ORPCError("BAD_REQUEST", message("cases.removed"));
      if (!job.over) throw new ORPCError("BAD_REQUEST", message("cases.running"));
      const [held] = await tx.select({ n: count() }).from(casesTable).where(eq(casesTable.agentId, agentId));
      if (held!.n >= MAX_CASES) throw new ORPCError("BAD_REQUEST", message("cases.full", { max: MAX_CASES }));
      const id = newId("case");
      await tx.insert(casesTable).values({
        id,
        workspaceId,
        agentId,
        input: kept,
        title: await titleOf(tx, workspaceId, context.actorId, kept),
        note: input.note || null,
        sourceRunId: input.runId,
        createdBy: context.actorId,
        contentUntil: job.contentUntil,
      });
      await recordAudit(tx, { ...calledBy(context), jobId: input.runId, action: "case.kept", resource: { type: "case", id }, details: { agentId } });
      return { id };
    });
  });

/** An agent's cases, newest first, without their inputs; each names its Job only to a reader who may open it. */
const list = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const [agent] = await context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, context.access.workspaceId), openAgent(triggerReader(context))));
    if (!agent) throw agentNotFound();
    const rows = await context.db
      .select({
        id: casesTable.id,
        title: casesTable.title,
        note: casesTable.note,
        job: { id: runs.id, createdAt: runs.createdAt },
        keptBy: user.name,
        createdAt: casesTable.createdAt,
        contentUntil: casesTable.contentUntil,
      })
      .from(casesTable)
      .leftJoin(runs, eq(runs.id, casesTable.sourceRunId))
      .leftJoin(user, eq(user.id, casesTable.createdBy))
      .where(eq(casesTable.agentId, agent.id))
      .orderBy(desc(casesTable.createdAt), desc(casesTable.id));
    const readable = await readableIds(
      asReader(context),
      rows.map((r) => r.job?.id),
    );
    return rows.map((r) => ({ ...r, job: r.job && readable.has(r.job.id) ? r.job : null }));
  });

/** What the Job's page needs to offer keeping it: its case if it has one, whether its input may be kept, until when, and whether its agent holds the most. */
const forJob = memberProcedure
  .use(notJob)
  .input(z.object({ runId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    const now = (context.now ?? (() => new Date()))();
    const [job] = await context.db
      .select({ run: runs, over: sql<boolean>`${runOver}`, due: sql<boolean>`${runContentDue(now)}`, contentUntil: runContentUntil })
      .from(runs)
      .where(and(eq(runs.id, input.runId), eq(runs.workspaceId, workspaceId), eq(runs.source, "agent"), readableRun(asReader(context))));
    if (!job) throw runNotFound();
    const { agentId } = job.run;
    const [existing] = await context.db.select({ id: casesTable.id }).from(casesTable).where(eq(casesTable.sourceRunId, input.runId));
    const [held] = agentId ? await context.db.select({ n: count() }).from(casesTable).where(eq(casesTable.agentId, agentId)) : [];
    const removed = !!job.run.contentRemovedAt || job.due;
    return {
      caseId: existing?.id ?? null,
      keepable: !!agentId && !!caseInput(job.run) && job.over,
      removed,
      contentUntil: removed ? null : job.contentUntil,
      full: (held?.n ?? 0) >= MAX_CASES,
    };
  });

/** Deletes a case, for good. Its runs not started yet stop with it, as a person's stop does: the next case starts in their place. */
const remove = memberProcedure
  .use(notJob)
  .input(z.object({ id: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const out = await context.db.transaction(async (tx) => {
      const own = and(eq(casesTable.id, input.id), eq(casesTable.workspaceId, context.access.workspaceId));
      const [found] = await tx.select({ agentId: casesTable.agentId }).from(casesTable).where(own);
      if (!found) throw notFound();
      // The agent first, as a run of its cases takes it (`Engine.startCases`): one being made is seen here, or no longer finds the case.
      const { workspaceId } = context.access;
      const its = and(eq(agents.id, found.agentId), eq(agents.workspaceId, workspaceId), openAgent(triggerReader(context)));
      if (!(await lockAgents(tx, its, "no key update")).length) throw notFound();
      const waiting = (ids?: string[]) =>
        tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.agentId, found.agentId),
              inArray(runs.status, ACTIVE_RUN),
              eq(sql`${runs.trigger}->>'case'`, input.id),
              notExists(
                tx
                  .select({ id: stepRuns.id })
                  .from(stepRuns)
                  .where(and(eq(stepRuns.runId, runs.id), isNotNull(stepRuns.startedAt))),
              ),
              ids && inArray(runs.id, ids),
            ),
          )
          .then((rows) => rows.map((r) => r.id));
      const stopped = await context.engine.stopRuns(tx, await waiting(), waiting);
      const [gone] = await tx.delete(casesTable).where(own).returning({ agentId: casesTable.agentId, runId: casesTable.sourceRunId });
      if (!gone) throw notFound();
      await recordAudit(tx, {
        ...calledBy(context),
        jobId: gone.runId,
        action: "case.deleted",
        resource: { type: "case", id: input.id },
        details: { agentId: gone.agentId },
      });
      return stopped.out;
    });
    context.engine.settled(out);
    return { deleted: true as const };
  });

export const cases = { keep, list, forJob, delete: remove };
