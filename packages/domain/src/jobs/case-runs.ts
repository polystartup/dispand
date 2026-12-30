import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { calledBy, recordAudit } from "../audit/record.ts";
import type { Db } from "../db/client.ts";
import { agents, cases, harnesses, messages, runs, stepRuns, triggers } from "../db/schema.ts";
import { startOf } from "../engine/kept-input.ts";
import { lockTriggers } from "../engine/step-rows.ts";
import { pausedFor } from "../engine/views.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, memberProcedure, notJob } from "../rpc/context.ts";
import { runMarks } from "../spending/job.ts";
import { engineError } from "../workflows/procedures.ts";
import { openAgent, openTrigger, triggerReader } from "../triggers/access.ts";
import { readableIds } from "../workspace/access.ts";
import { inputRefused } from "./rerun.ts";

// An agent's saved cases run again on the agent as it is now, to read beside what it did then. Each is a trial
// (`Engine.startCases`): steered, over at its first proposed change or question, with nobody asked. Only a session on a model's
// API runs one, the only kind that stops there before it acts (`cases.runner`), so on the workspace's model key.

/** The agent, of the person's workspace and open to them: whoever is a member there may edit it (`agents.update`), and so runs its cases. */
async function agentOf(context: Pick<InitialContext, "db" | "job"> & Admitted, agentId: string) {
  const [agent] = await context.db
    .select({ id: agents.id, modelRule: agents.modelRule, harness: harnesses.type })
    .from(agents)
    .innerJoin(harnesses, eq(harnesses.id, agents.harnessId))
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, context.access.workspaceId), openAgent(triggerReader(context))));
  if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  return agent;
}

/**
 * Runs every case of the agent, oldest first, one at a time. One whose trigger is gone or someone else's private one, takes another input now, or reads
 * what the agent no longer may isn't run: `skipped` names it.
 */
const run = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const agent = await agentOf(context, input.agentId);
    // Where its rule places an agent on "Match tags" is known at its start, which then refuses a runner (`sessionHarness`).
    if (!agent.modelRule && agent.harness !== "cloud") throw new ORPCError("BAD_REQUEST", message("cases.runner"));
    const skipped: string[] = [];
    const started = await context.engine
      .startCases(agent.id, context.actorId, async (tx) => {
        const kept = await tx
          .select({
            id: cases.id,
            input: cases.input,
            firing: runs.trigger,
            triggerId: runs.triggerId,
            marked: runs.managersOnly,
            sourceRunId: runs.id,
          })
          .from(cases)
          .innerJoin(runs, eq(runs.id, cases.sourceRunId))
          .where(eq(cases.agentId, agent.id))
          .orderBy(asc(cases.createdAt), asc(cases.id));
        const ids = kept.flatMap((c) => c.triggerId ?? []);
        // Held while each is checked and its Job made.
        if (ids.length) await lockTriggers(tx, and(inArray(triggers.id, ids), eq(triggers.agentId, agent.id)), "no key update");
        const of = ids.length
          ? await tx
              .select()
              .from(triggers)
              .where(and(inArray(triggers.id, ids), eq(triggers.agentId, agent.id), openTrigger({ ...triggerReader(context), db: tx })))
          : [];
        const chosen = [];
        for (const c of kept) {
          const trigger = of.find((t) => t.id === c.triggerId);
          // Its Job's firing, with the change as the case holds it: retention may have emptied the Job's.
          const firing = c.input.kind === "event" && c.firing.type === "event" ? { ...c.firing, outputs: c.input.outputs } : c.firing;
          if (!trigger || !startOf(trigger, c.input, true, false, c.id) || (await inputRefused(tx, trigger, agent.id, firing))) skipped.push(c.id);
          else chosen.push({ caseId: c.id, triggerId: trigger.id, input: c.input, marked: c.marked, sourceRunId: c.sourceRunId });
        }
        if (!chosen.length) throw new ORPCError("BAD_REQUEST", message("cases.none"));
        await recordAudit(tx, {
          ...calledBy(context),
          action: "cases.ran",
          resource: { type: "agent", id: agent.id },
          details: { agentId: agent.id, cases: chosen.length },
        });
        return chosen;
      })
      .catch(engineError);
    return { started: started.length, skipped };
  });

/** What each run gave, as its page shows it: its last message, what it cost, and how long it worked. */
async function outcomes(db: Db, runIds: string[]) {
  if (!runIds.length) return new Map<string, never>();
  const rows = await db.select().from(runs).where(inArray(runs.id, runIds));
  const replies = await db
    .selectDistinctOn([messages.runId], { runId: messages.runId, text: messages.text })
    .from(messages)
    .where(and(inArray(messages.runId, runIds), eq(messages.role, "assistant"), ne(messages.text, "")))
    .orderBy(messages.runId, desc(messages.position));
  const steps = await db
    .select({
      runId: stepRuns.runId,
      status: stepRuns.status,
      startedAt: stepRuns.startedAt,
      pendingAction: stepRuns.pendingAction,
      working: stepRuns.working,
      queuedAt: stepRuns.queuedAt,
    })
    .from(stepRuns)
    .where(inArray(stepRuns.runId, runIds))
    .orderBy(asc(stepRuns.startedAt));
  const marks = await runMarks(db, runIds);
  return new Map(
    rows.map((r) => {
      const own = steps.filter((s) => s.runId === r.id);
      const at = own[0]?.startedAt ?? null;
      return [
        r.id,
        {
          run: r,
          startedAt: at,
          held: own.some((s) => ["budget", "jobLimit"].includes(pausedFor(s) ?? "")),
          shown: {
            id: r.id,
            createdAt: r.createdAt,
            error: r.error,
            reply: replies.find((m) => m.runId === r.id)?.text ?? null,
            spend: marks.get(r.id)!.spend,
            durationMs: at && r.finishedAt ? r.finishedAt.getTime() - at.getTime() : null,
          },
        },
      ] as const;
    }),
  );
}
type Outcome = Awaited<ReturnType<typeof outcomes>> extends Map<string, infer O> ? O : never;

/** `stopped`: at its first change or question (`wouldHave`); `queued`: behind another case, or for a place on its harness; `budget`: held by a limit. */
function statusOf({ run: r, startedAt, held }: Outcome) {
  if (r.status === "succeeded") return "finished" as const;
  if (r.status === "failed") return r.wouldHave ? ("stopped" as const) : ("failed" as const);
  if (held) return "budget" as const;
  return startedAt ? ("running" as const) : ("queued" as const);
}

/** Each case of the agent, newest first, with its latest run and the Job it was kept from, when the reader may open them. */
const results = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const { db } = context;
    const agent = await agentOf(context, input.agentId);
    const kept = await db
      .select({ id: cases.id, title: cases.title, note: cases.note, jobId: cases.sourceRunId })
      .from(cases)
      .where(eq(cases.agentId, agent.id))
      .orderBy(desc(cases.createdAt), desc(cases.id));
    if (!kept.length) return [];
    const caseId = sql<string>`${runs.trigger}->>'case'`;
    const latest = await db
      .selectDistinctOn([caseId], { caseId, id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.agentId, agent.id),
          inArray(
            caseId,
            kept.map((c) => c.id),
          ),
        ),
      )
      .orderBy(caseId, desc(runs.createdAt), desc(runs.id));
    const readable = await readableIds({ db, job: context.job, ownerId: context.actorId }, [...latest.map((r) => r.id), ...kept.map((c) => c.jobId)]);
    const of = await outcomes(db, [...readable]);
    return kept.map(({ jobId, ...c }) => {
      const ran = of.get(latest.find((r) => r.caseId === c.id)?.id ?? "");
      const job = of.get(jobId ?? "");
      return {
        ...c,
        run: ran ? { ...ran.shown, status: statusOf(ran), wouldHave: ran.run.wouldHave } : null,
        job: job ? { ...job.shown, status: job.run.status } : null,
      };
    });
  });

export const caseRuns = { run, results };
