import type { HarnessEvent } from "@dispand/runner-protocol";
import { and, count, eq, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { jobHelpers, runs, triggers } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { meter } from "../telemetry/index.ts";
import { recordedPrivate } from "../triggers/access.ts";

// A Job's helpers (protocol 69): what Claude Code's `Agent` starts inside a session is part of its Job, with the Job's tools,
// approvals and budget. Its runner reports each one as it goes; this keeps them for the Job's page (`jobs.helpers`), and the
// Audit has its start and its end, never what it was asked or wrote.

const counts = meter("engine");

/** How many helpers a Job keeps: later ones are neither kept nor audited. */
export const MAX_HELPERS = 100;
/** How much of what a helper wrote its page keeps: the end. */
export const MAX_HELPER_TEXT = 20_000;
/** How much of what a helper was asked its page keeps: the start. */
export const MAX_HELPER_PROMPT = 8_000;
const MAX_HELPER_DESCRIPTION = 1_000;

type Helper = Extract<HarnessEvent, { type: "helper" }>;
type Ended = Exclude<Helper["status"], "running">;
type Step = { id: string; runId: string };

/**
 * Whom the Job's rows are of: its person, and its trigger, private as it is (`openTriggers`). A trigger deleted since leaves its id on
 * the Job, and whether it was private can't be read: its rows are kept as a private one's, its owner's alone.
 */
async function whose(tx: Tx, runId: string) {
  const [run] = await tx
    .select({ ownerId: runs.ownerId, triggerId: runs.jobTriggerId, access: triggers.access })
    .from(runs)
    .leftJoin(triggers, eq(triggers.id, runs.jobTriggerId))
    .where(eq(runs.id, runId));
  const trigger = run?.triggerId ? { triggerId: run.triggerId, ...recordedPrivate({ access: run.access ?? "private" }) } : {};
  return { ownerId: run?.ownerId ?? null, trigger };
}
type Whose = Awaited<ReturnType<typeof whose>>;

async function ended(tx: Tx, step: Step, { ownerId, trigger }: Whose, id: string, status: Ended) {
  await recordAudit(tx, {
    ownerId,
    actor: { type: "job", runId: step.runId },
    jobId: step.runId,
    action: "helper.ended",
    resource: { type: "job", id: step.runId },
    result: status === "failed" ? "failed" : "ok",
    details: { helperId: id, status, ...trigger },
  });
  counts.counter("dispand.helpers.ended").add(1, { "dispand.helper.status": status });
}

/** A helper's report: its row made at its first, its counts kept whenever they come, and its end taken once, from running only. */
async function reported(tx: Tx, step: Step, event: Helper): Promise<void> {
  const end = event.status === "running" ? undefined : event.status;
  const now = {
    ...(event.toolCalls === undefined ? {} : { toolCalls: event.toolCalls }),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    ...(event.usage === undefined ? {} : { usage: event.usage }),
  };
  const where = and(eq(jobHelpers.stepRunId, step.id), eq(jobHelpers.key, event.helperId));
  const [known] = await tx.select({ id: jobHelpers.id }).from(jobHelpers).where(where);
  if (!known) {
    const [{ kept } = { kept: 0 }] = await tx.select({ kept: count() }).from(jobHelpers).where(eq(jobHelpers.runId, step.runId));
    if (kept >= MAX_HELPERS) return;
    const id = newId("hlp");
    await tx.insert(jobHelpers).values({
      id,
      runId: step.runId,
      stepRunId: step.id,
      key: event.helperId,
      parentKey: event.parentId ?? null,
      status: end ?? "running",
      description: (event.description ?? "").slice(0, MAX_HELPER_DESCRIPTION).toWellFormed(),
      prompt: (event.prompt ?? "").slice(0, MAX_HELPER_PROMPT).toWellFormed(),
      ...now,
      ...(end ? { endedAt: new Date() } : {}),
    });
    const who = await whose(tx, step.runId);
    await recordAudit(tx, {
      ownerId: who.ownerId,
      actor: { type: "job", runId: step.runId },
      jobId: step.runId,
      action: "helper.started",
      resource: { type: "job", id: step.runId },
      details: { helperId: id, ...who.trigger },
    });
    counts.counter("dispand.helpers.started").add(1);
    if (end) await ended(tx, step, who, id, end);
    return;
  }
  if (Object.keys(now).length) await tx.update(jobHelpers).set(now).where(where);
  if (!end) return;
  const [closed] = await tx
    .update(jobHelpers)
    .set({ status: end, endedAt: new Date() })
    .where(and(where, eq(jobHelpers.status, "running")))
    .returning({ id: jobHelpers.id });
  if (closed) await ended(tx, step, await whose(tx, step.runId), closed.id, end);
}

/** Its session ended: a helper of it still running was stopped with it. */
export async function helpersStopped(tx: Tx, step: Step): Promise<void> {
  const stopped = await tx
    .update(jobHelpers)
    .set({ status: "stopped", endedAt: new Date() })
    .where(and(eq(jobHelpers.stepRunId, step.id), eq(jobHelpers.status, "running")))
    .returning({ id: jobHelpers.id });
  if (!stopped.length) return;
  const who = await whose(tx, step.runId);
  for (const { id } of stopped) await ended(tx, step, who, id, "stopped");
}

/** A helper's report or a piece of what it wrote, whatever became of its step (its end may come after it): nothing more to do. */
export async function helperEvent(tx: Tx, step: Step, event: Extract<HarnessEvent, { type: "helper" | "helper-text" }>): Promise<null> {
  // Its run's content erased (`retention/runs.ts`): a late report brings none of it back.
  const [run] = await tx.select({ removed: runs.contentRemovedAt }).from(runs).where(eq(runs.id, step.runId));
  if (!run || run.removed) return null;
  if (event.type === "helper") await reported(tx, step, event);
  else
    await tx
      .update(jobHelpers)
      // Each piece a whole block, a blank line between them; the end kept.
      .set({ text: sql`right(${jobHelpers.text} || case when ${jobHelpers.text} = '' then '' else E'\n\n' end || ${event.text}, ${MAX_HELPER_TEXT})` })
      .where(and(eq(jobHelpers.stepRunId, step.id), eq(jobHelpers.key, event.helperId)));
  return null;
}
