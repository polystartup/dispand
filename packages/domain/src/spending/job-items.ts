import { and, eq, exists, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { type AnsweredBy, questions, runs, spending, spendingCalls, stepRuns } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { pausedFor } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { untraced } from "../telemetry/index.ts";
import { notHeld } from "../workspace/gate.ts";
import { lastPaused } from "./audit.ts";
import { heldBy } from "./holds.ts";
import { filedUnder, type JobLimitPayload, type NoticeAnswer, openNotice } from "./items.ts";
import { jobSpent } from "./reservations.ts";
import { personPresent } from "./waits.ts";
import { hasJobLimit, limitsFor, payingJob, stepsWhere } from "./scopes.ts";

// The limit-per-Job Approval: one Inbox item per source of Jobs held at their limit per Job (the
// trigger the Jobs keep; for a workflow's agent step, its workflow run; else the Job), on that
// source's spending row. Who is on it is never stored: it is read at use, as the gate reads each
// step, and every path that could change it (a hold, a limit's change, an answer, the scheduler's
// tick, an Inbox read) reconciles the items with it, so a race heals at the next of them.

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** What a source's Jobs share: the trigger they keep (deleted, maybe), else their run (a workflow run's, or the Job's own). */
type Source = JobLimitPayload["source"];

/** A step held at its limit per Job, or running past it: its Job, the limit that holds it and what it spent. */
export type Member = {
  stepId: string;
  runId: string;
  personId: string | null;
  /** The conversation the Job is in: a Job it consulted, or a workflow opened by its chat. */
  conversationId: string | null;
  agentName: string | null;
  source: Source;
  limitCents: number;
  spentMicros: number;
  /** Whether it waits now: one running past a lowered limit goes on until its next model call. */
  paused: boolean;
};

const keyOf = (s: Source) => (s.kind === "trigger" ? `trigger:${s.triggerId}` : `run:${s.runId}`);

/**
 * The steps a limit per Job holds now, read at use as the gate reads them (`limitsFor`, `jobSpent`):
 * those held at it, and the open steps of active runs that already spent it (a lowered limit holds
 * them at their next call). One whose limit was raised is off it at once, before its hold is let go. A chat and a step on a
 * person's own subscription have no limit per Job. Of `source` only, when given.
 */
export async function members(db: Db | Tx, workspaceId: string, now = new Date(), source?: Source): Promise<Member[]> {
  // The candidates with their subjects in one statement, as `stepOf` reads each.
  const candidates = await stepsWhere(
    db,
    and(
      eq(runs.workspaceId, workspaceId),
      source &&
        (source.kind === "trigger"
          ? // Its Jobs, and the decision Jobs they pay for (`payingJob`).
            or(
              eq(runs.jobTriggerId, source.triggerId),
              sql`${runs.id} in (select q.consult_run_id from ${questions} q join ${runs} p on p.id = q.run_id where q.decides is not null and p.job_trigger_id = ${source.triggerId})`,
            )
          : and(eq(runs.id, source.runId), isNull(runs.jobTriggerId))),
      activeRun,
      inArray(stepRuns.status, OPEN_STEP),
      isNotNull(stepRuns.harnessId),
      or(
        sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`,
        exists(db.select({ id: spendingCalls.id }).from(spendingCalls).where(eq(spendingCalls.runId, runs.id))),
      ),
    ),
  );
  const found: Member[] = [];
  for (const s of candidates) {
    if (!hasJobLimit(s)) continue;
    const limitCents = (await limitsFor(db, s, now)).jobLimitCents;
    if (limitCents === null) continue;
    const spentMicros = await jobSpent(db, s, s.stepId);
    const holds = async () => s.pendingAction?.paused === "jobLimit" && (await heldBy(db, s.stepId, now))?.hold === "jobLimit";
    if (spentMicros < limitCents * MICROS_PER_CENT && !(await holds())) continue;
    // Listed, and raised (`letGoOn`), as the Job that pays for it; paused as its own step is.
    const of = payingJob(s);
    const its: Source = of.trigger
      ? { kind: "trigger", triggerId: of.trigger.id, ...(of.trigger.name ? { name: of.trigger.name } : {}) }
      : { kind: of.source === "workflow" ? "workflowRun" : "job", runId: of.runId };
    const { runId, personId, conversationId, agentName } = of;
    found.push({ stepId: s.stepId, runId, personId, conversationId, agentName, source: its, limitCents, spentMicros, paused: pausedFor(s) !== undefined });
  }
  return found;
}

/** The pending limit-per-Job items of a workspace. */
const pendingItems = (db: Db | Tx, workspaceId: string) =>
  db
    .select()
    .from(questions)
    .where(
      and(
        eq(questions.kind, "notice"),
        eq(questions.status, "pending"),
        sql`${questions.payload}->>'notice' = 'jobLimit'`,
        sql`${questions.spendingId} in (select ${spending.id} from ${spending} where ${spending.workspaceId} = ${workspaceId})`,
      ),
    );

/** A source's spending row: made when missing, then locked until the transaction ends. */
async function sourceRow(tx: Tx, workspaceId: string, source: Source): Promise<string> {
  const key = {
    workspaceId,
    scope: "jobLimit" as const,
    triggerId: source.kind === "trigger" ? source.triggerId : null,
    runId: source.kind === "trigger" ? null : source.runId,
  };
  await tx
    .insert(spending)
    .values({ id: newId("spend"), ...key })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ id: spending.id })
    .from(spending)
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, "jobLimit"),
        key.triggerId ? eq(spending.triggerId, key.triggerId) : isNull(spending.triggerId),
        key.runId ? eq(spending.runId, key.runId) : isNull(spending.runId),
        isNull(spending.period),
        isNull(spending.periodStart),
      ),
    )
    .for("update");
  return row!.id;
}

/** `question.asked` or `question.answered` of a limit-per-Job item, with no content: kept off any Job's trace. */
const itemRow = (workspaceId: string, id: string, action: "question.asked" | "question.answered", details: AuditEntry["details"]): AuditEntry => ({
  workspaceId,
  ownerId: null,
  actor: { type: "scheduler" },
  action,
  resource: { type: "question", id },
  details: { questionKind: "notice", ...details },
});

type Item = { id: string; spendingId: string | null; payload: unknown };

/**
 * Closes an item, if it still waits and no Job is on it any more, with its Audit row. Its source's row is locked before its Jobs
 * are read, as whoever opens one does: of two answers, each for some of its Jobs, the second sees the first's.
 */
async function close(tx: Tx, workspaceId: string, item: Item, answer: NoticeAnswer, by: AnsweredBy): Promise<boolean> {
  await tx.select({ id: spending.id }).from(spending).where(eq(spending.id, item.spendingId!)).for("update");
  if ((await members(tx, workspaceId, new Date(), (item.payload as JobLimitPayload).source)).length > 0) return false;
  const [done] = await tx
    .update(questions)
    .set({ status: "answered", answer, answeredAt: new Date(), answeredBy: by })
    .where(and(eq(questions.id, item.id), eq(questions.status, "pending")))
    .returning({ id: questions.id });
  if (!done) return false;
  const filed = await filedUnder(tx, item.spendingId);
  await untraced(() =>
    recordAudit(tx, {
      ...itemRow(workspaceId, item.id, "question.answered", { decision: answer.action, answeredBy: by.type === "user" ? "person" : "nobody" }),
      ...filed,
    }),
  );
  return true;
}

/** Closes the item `userId` just answered, in the transaction of that answer (`close`): no one else closes it in between. */
export async function closeAnswered(tx: Tx, workspaceId: string, questionId: string, answer: NoticeAnswer, userId: string): Promise<void> {
  const item = (await pendingItems(tx, workspaceId)).find((q) => q.id === questionId);
  if (item) await close(tx, workspaceId, item, answer, { type: "user", userId });
}

/**
 * Brings a workspace's limit-per-Job items in line with who is on them now (`members`): a source with
 * Jobs and no open item opens one, pushed once (`push/sender.ts`); an open item with none left closes
 * as released. Each source in a transaction of its own, which locks its one row. How many items opened or closed.
 */
export async function reconcileJobLimits(db: Db, workspaceId: string, now = new Date()): Promise<number> {
  const all = await members(db, workspaceId, now);
  const bySource = new Map<string, Member[]>();
  for (const m of all) bySource.set(keyOf(m.source), [...(bySource.get(keyOf(m.source)) ?? []), m]);
  let changed = 0;
  for (const group of bySource.values()) {
    const first = group[0]!;
    const opened = await db.transaction(async (tx) => {
      const spendingId = await sourceRow(tx, workspaceId, first.source);
      const [open] = await tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.spendingId, spendingId), eq(questions.status, "pending"), sql`${questions.payload}->>'notice' = 'jobLimit'`));
      // Read again under its lock: an answer committed meanwhile may have left no Job on it.
      if (open || (await members(tx, workspaceId, now, first.source)).length === 0) return false;
      const payload: JobLimitPayload = {
        kind: "notice",
        notice: "jobLimit",
        source: first.source,
        ...(first.agentName ? { agentName: first.agentName } : {}),
        openedAt: now.toISOString(),
      };
      // A workflow run's is its starter's too: theirs alone to stop while they may open the workspace.
      const id = await openNotice(tx, spendingId, payload, first.source.kind === "workflowRun" ? first.personId : null);
      const filed = await filedUnder(tx, spendingId);
      await untraced(() => recordAudit(tx, { ...itemRow(workspaceId, id, "question.asked", { scope: "job" }), ...filed }));
      return true;
    });
    if (opened) changed++;
  }
  for (const q of await pendingItems(db, workspaceId)) {
    const p = q.payload as JobLimitPayload;
    if (bySource.has(keyOf(p.source))) continue;
    const closed = await db.transaction((tx) => close(tx, workspaceId, q, { kind: "notice", action: "released" }, { type: "nobody" }));
    if (closed) changed++;
  }
  return changed;
}

/**
 * The Jobs on a source's item that its limit still holds, one each, with its limit, its spend, when it started and its
 * agent: what `readerId` decides on by id, whether or not they may read the Job (a run a private conversation consulted is
 * its person's). Nobody but its starter stops a workflow run while they may open the workspace, nor but a conversation's person
 * what it consulted, shared or not (`mayStop`).
 * `paused`: whether each of its steps on it waits, and not one that still runs past the limit; `pausedAt`: since when, if known.
 */
export async function itemJobs(db: Db | Tx, workspaceId: string, p: JobLimitPayload, readerId: string, now = new Date()) {
  const ofSource = await members(db, workspaceId, now, p.source);
  const ids = ofSource.map((m) => m.runId);
  const started = new Map(
    ids.length
      ? (
          await db
            .select({ id: runs.id, createdAt: runs.createdAt, agentId: runs.agentId, present: personPresent(db) })
            .from(runs)
            .where(inArray(runs.id, ids))
        ).map((r) => [r.id, r] as const)
      : [],
  );
  // One per Job: a workflow run's agent steps held at once are one Job, shown by the step that spent most (its limit is each step's).
  const byRun = new Map<string, Member>();
  for (const m of ofSource) if ((byRun.get(m.runId)?.spentMicros ?? -1) < m.spentMicros) byRun.set(m.runId, m);
  const running = new Set(ofSource.filter((m) => !m.paused).map((m) => m.runId));
  const held = ids.filter((id) => !running.has(id));
  const since = held.length ? await lastPaused(db, workspaceId, held) : null;
  return [...byRun.values()].flatMap(({ runId, personId, conversationId, limitCents, spentMicros }) => {
    const run = started.get(runId);
    const mayStop = personId === readerId || ((p.source.kind !== "workflowRun" || !run?.present) && conversationId === null);
    const pause = { paused: !running.has(runId), pausedAt: since?.get(runId) ?? null };
    return run ? [{ runId, limitCents, spentMicros, startedAt: run.createdAt, agentId: run.agentId, mayStop, ...pause }] : [];
  });
}

/**
 * The Jobs of an item's source among `runIds` that a limit per Job still holds, and, to `stop` them, that `readerId` may
 * (`itemJobs`): no other run, whatever the caller names.
 */
export async function answerable(
  db: Db | Tx,
  workspaceId: string,
  p: JobLimitPayload,
  readerId: string,
  { runIds, stop = false }: { runIds: string[]; stop?: boolean },
) {
  const asked = new Set(runIds);
  return (await itemJobs(db, workspaceId, p, readerId)).filter((j) => asked.has(j.runId) && (j.mayStop || !stop)).map((j) => j.runId);
}

/**
 * The scheduler's tick: every workspace (of the scope it runs in) with a step held at its limit per
 * Job gets its items reconciled, so a Job held before any item could open (or while one couldn't)
 * gets its Approval with no settings write.
 */
export async function reconcileHeldJobLimits(db: Db, now = new Date()): Promise<string[]> {
  const held = await db
    .selectDistinct({ workspaceId: runs.workspaceId })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(notHeld(runs.workspaceId), activeRun, sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`));
  const changed: string[] = [];
  for (const { workspaceId } of held) if (await reconcileJobLimits(db, workspaceId, now)) changed.push(workspaceId);
  return changed;
}
