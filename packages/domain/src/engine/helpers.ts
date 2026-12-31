import { HELPER_STOP_PROTOCOL, type HarnessEvent } from "@dispand/runner-protocol";
import { and, count, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { type AuditEntry, recordAudit, recordAuditAfter } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { audit, jobHelpers, runners, runs, stepRuns, triggers, workspaces } from "../db/schema.ts";
import { recordedPrivate } from "../triggers/access.ts";
import { refuseHeld } from "../workspace/gate.ts";
import { shareHolds } from "../workspace/hold.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { emitLog, inSpan, meter, tracer } from "../telemetry/index.ts";
import { EngineError } from "./errors.ts";
import type { HarnessAdapter } from "./harness.ts";
import { ACTIVE_STEP } from "./step-status.ts";

// A Job's helpers (protocol 69): what Claude Code's `Agent` starts inside a session is part of its Job, with the Job's tools,
// approvals and budget. Its runner reports each one as it goes; this keeps them for the Job's page (`jobs.helpers`), and the
// Audit has its start and its end, never what it was asked or wrote.

const counts = meter("engine");
const traces = tracer("engine");
const errorKind = (err: unknown) => (err instanceof EngineError ? err.code : "internal");

/** How many helpers a Job keeps: later ones are neither kept nor audited. */
export const MAX_HELPERS = 100;
/** How much of what a helper wrote its page keeps: the end. */
export const MAX_HELPER_TEXT = 20_000;
/** How much of what a helper was asked its page keeps: the start. */
export const MAX_HELPER_PROMPT = 8_000;
export const MAX_HELPER_DESCRIPTION = 1_000;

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
  // What it was asked, when its first report didn't say (Codex may tell a helper's start before its prompt): kept once.
  if (event.prompt)
    await tx
      .update(jobHelpers)
      .set({ prompt: event.prompt.slice(0, MAX_HELPER_PROMPT).toWellFormed() })
      .where(and(where, eq(jobHelpers.prompt, "")));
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

/**
 * Someone who may stop the Job stops one of its helpers (`runs.stopHelper`): its runner is told, and the session and its turn go
 * on. `requested` once told; its end comes from its session, as its helper's report. `stale`: it had ended, or its session.
 */
export async function stopHelper(
  db: Db,
  adapter: HarnessAdapter,
  input: { runId: string; helperId: string; userId: string },
  refused: (tx: Tx, runId: string) => Promise<boolean>,
): Promise<{ outcome: "requested" | "stale" | "failed" }> {
  const { runId, helperId } = input;
  return inSpan(traces, "engine.helper.stop", { "dispand.run.id": runId }, errorKind, async (span) => {
    const asked = await db.transaction((tx) => askStop(tx, input, refused));
    // Its id is told once it names a helper of this Job: never what a caller made up.
    if (asked.kind !== "stale") span.setAttribute("dispand.helper.id", helperId);
    // Sent once the request is recorded, no connection held meanwhile: a runner slow to read keeps no one else waiting.
    const outcome = asked.kind === "send" ? await send(db, adapter, asked) : asked.kind;
    span.setAttribute("dispand.result", outcome);
    const seen = outcome === "stale" ? {} : { "dispand.helper.id": helperId };
    emitLog("engine", outcome === "failed" ? "warn" : "info", "helper stop", { "dispand.run.id": runId, ...seen, "dispand.result": outcome });
    return { outcome };
  });
}

/** How long after one stop of a helper another is only the same: nothing more sent or audited. */
const STOP_AGAIN_MS = 15_000;

type Asked = { kind: "stale" | "requested" | "failed" } | { kind: "send"; sessionId: string; runnerId: string; key: string; entry: AuditEntry };

/**
 * The stop recorded, under its workspace's hold and its helper's row lock: two at once are one, the second finding the first's
 * row. The row keeps what hides the Job's from those who may not see it: its agent and its trigger, private or not.
 */
async function askStop(
  tx: Tx,
  { runId, helperId, userId }: { runId: string; helperId: string; userId: string },
  refused: (tx: Tx, runId: string) => Promise<boolean>,
): Promise<Asked> {
  const [run] = await tx.select({ workspaceId: runs.workspaceId, agentId: runs.agentId }).from(runs).where(eq(runs.id, runId));
  if (!run) return { kind: "stale" };
  // Its workspace's hold read before anything goes to its runner, and kept so until the Audit row is in (`workspace/hold.ts`).
  await shareHolds(tx, [run.workspaceId]);
  await refuseHeld(tx, eq(workspaces.id, run.workspaceId));
  const [row] = await tx
    .select({ key: jobHelpers.key, status: jobHelpers.status, sessionId: stepRuns.sessionId, runnerId: stepRuns.runnerId, protocol: runners.protocolVersion })
    .from(jobHelpers)
    .innerJoin(stepRuns, and(eq(stepRuns.id, jobHelpers.stepRunId), inArray(stepRuns.status, ACTIVE_STEP)))
    .leftJoin(runners, eq(runners.id, stepRuns.runnerId))
    .where(and(eq(jobHelpers.id, helperId), eq(jobHelpers.runId, runId)))
    .for("update", { of: jobHelpers });
  if (!row || row.status !== "running" || !row.sessionId || !row.runnerId) return { kind: "stale" };
  // The install refuses the Job's organization: nothing goes to its runner, whichever workspace asks.
  if (await refused(tx, runId)) throw new EngineError("FORBIDDEN", message("organization.refused"));
  if ((row.protocol ?? 0) < HELPER_STOP_PROTOCOL) throw new EngineError("CLOSED", message("engine.helperStopTooOld"));
  // Asked a moment ago: that one stands, told or failed, so asking again writes and sends nothing.
  const [last] = await tx
    .select({ status: sql<string>`${audit.details}->>'status'` })
    .from(audit)
    .where(
      and(
        eq(audit.jobId, runId),
        eq(audit.action, "helper.stop"),
        sql`${audit.details}->>'helperId' = ${helperId}`,
        gt(audit.at, new Date(Date.now() - STOP_AGAIN_MS)),
      ),
    )
    .orderBy(desc(audit.at), desc(audit.id))
    .limit(1);
  if (last) return { kind: last.status === "failed" ? "failed" : "requested" };
  const { ownerId, trigger } = await whose(tx, runId);
  const entry: AuditEntry = {
    ownerId,
    actor: { type: "user", userId },
    agentId: run.agentId,
    jobId: runId,
    action: "helper.stop",
    resource: { type: "job", id: runId },
    details: { helperId, status: "requested", ...trigger },
  };
  await recordAudit(tx, entry);
  return { kind: "send", sessionId: row.sessionId, runnerId: row.runnerId, key: row.key, entry };
}

/** The recorded stop sent to its runner; one that couldn't reach it is recorded failed too, and can be asked again past `STOP_AGAIN_MS`. */
async function send(db: Db, adapter: HarnessAdapter, asked: Extract<Asked, { kind: "send" }>): Promise<"requested" | "failed"> {
  const told = await (adapter.stopHelper?.(asked.sessionId, asked.runnerId, asked.key) ?? false);
  if (!told) await recordAuditAfter(db, { ...asked.entry, result: "failed", details: { ...asked.entry.details, status: "failed" } });
  const outcome = told ? "requested" : "failed";
  counts.counter("dispand.helpers.stops").add(1, { "dispand.result": outcome });
  return outcome;
}
