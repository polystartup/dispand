import { and, eq, exists, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { type AnsweredBy, questions, runs, spending, spendingCalls, spendingLimits, stepRuns, workspaces } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { orgOwner } from "../engine/routing.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { pausedFor } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { emitLog, meter, untraced } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { manages } from "../workspace/authorize.ts";
import { lastPaused } from "./audit.ts";
import type { HiddenSource, JobLimitPayload, NoticeAnswer } from "./items.ts";
import { limitOwner } from "./past.ts";
import { jobSpent } from "./reservations.ts";
import { hasJobLimit, limitsFor, stepOf, stepsWhere } from "./scopes.ts";

// The limit-per-Job Approval: one Inbox item per source of Jobs held at their limit per Job (the
// trigger the Jobs keep; for a workflow's agent step, its workflow run; else the Job), on that
// source's spending row. Who is on it is never stored: it is read at use, as the gate reads each
// step, and every path that could change it (a hold, a limit's change, an answer, the scheduler's
// tick, an Inbox read) reconciles the items with it, so a race heals at the next of them.

const counts = meter("engine");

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
 * them at their next call). A chat and a step on a person's own subscription have no limit per Job.
 */
export async function members(db: Db | Tx, workspaceId: string, now = new Date()): Promise<Member[]> {
  // The candidates with their subjects in one statement, as `stepOf` reads each.
  const candidates = await stepsWhere(
    db,
    and(
      eq(runs.workspaceId, workspaceId),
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
    if (s.pendingAction?.paused !== "jobLimit" && spentMicros < limitCents * MICROS_PER_CENT) continue;
    const source: Source = s.trigger
      ? { kind: "trigger", triggerId: s.trigger.id, ...(s.trigger.name ? { name: s.trigger.name } : {}) }
      : { kind: s.source === "workflow" ? "workflowRun" : "job", runId: s.runId };
    const { stepId, runId, personId, conversationId, agentName } = s;
    found.push({ stepId, runId, personId, conversationId, agentName, source, limitCents, spentMicros, paused: pausedFor(s) !== undefined });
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

/**
 * Whom a source's item goes to: its Job's person when they manage the workspace, else whoever last
 * set the limit that holds it while they manage, else the organization's owner. A workflow run's
 * item goes to its starter alone, the one person who may stop it.
 */
async function recipient(db: Db | Tx, workspaceId: string, m: Member): Promise<string | null> {
  // A workflow run is its starter's alone to stop, whoever reads it: its item is theirs, whatever their role.
  if (m.source.kind === "workflowRun") return m.personId;
  if (await manages(db, workspaceId, m.personId)) return m.personId;
  const s = await stepOf(db, m.stepId);
  const owner = s ? await limitOwner(db, workspaceId, s) : null;
  if (owner) {
    const [set] = await db
      .select({ by: spendingLimits.setBy })
      .from(spendingLimits)
      .where(
        and(
          eq(spendingLimits.workspaceId, workspaceId),
          eq(spendingLimits.kind, "jobLimit"),
          eq(spendingLimits.scope, owner.scope),
          owner.scope === "agent" ? eq(spendingLimits.agentId, owner.id) : isNull(spendingLimits.agentId),
          owner.scope === "trigger" ? eq(spendingLimits.triggerId, owner.id) : isNull(spendingLimits.triggerId),
        ),
      );
    if (set?.by && (await manages(db, workspaceId, set.by))) return set.by;
  }
  const [ws] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return ws ? orgOwner(db, ws.organizationId) : null;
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

/**
 * Brings a workspace's limit-per-Job items in line with who is on them now (`members`): a source with
 * Jobs and no open item opens one, pushed once (`push/sender.ts`); an open item with none left closes,
 * as `answer` by `by` when it is the one just answered (`answered`), else as released. Each source in a
 * transaction of its own, which locks its one row. How many items opened or closed.
 */
export async function reconcileJobLimits(
  db: Db,
  workspaceId: string,
  { now = new Date(), answer, by, answered }: { now?: Date; answer?: NoticeAnswer; by?: AnsweredBy; answered?: string } = {},
): Promise<number> {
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
      if (open) return false;
      const to = await recipient(tx, workspaceId, first);
      if (!to) return false;
      const id = newId("q");
      const payload: JobLimitPayload = {
        kind: "notice",
        notice: "jobLimit",
        source: first.source,
        ...(first.agentName ? { agentName: first.agentName } : {}),
        openedAt: now.toISOString(),
      };
      await tx
        .insert(questions)
        .values({ id, ownerId: to, addresseeId: to, spendingId, placement: "notifications", kind: "notice", payload, status: "pending" });
      await untraced(() => recordAudit(tx, itemRow(workspaceId, id, "question.asked", { scope: "job" })));
      counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": "notice" });
      emitLog("spending", "info", "job limit item opened", { "dispand.question.id": id });
      return true;
    });
    if (opened) changed++;
  }
  for (const q of await pendingItems(db, workspaceId)) {
    const p = q.payload as JobLimitPayload;
    if (bySource.has(keyOf(p.source))) continue;
    // The item just answered closes as that answer, by its answerer; any other as released, by nobody.
    const mine = q.id === answered && answer && by;
    const closing: NoticeAnswer = mine ? answer : { kind: "notice", action: "released" };
    const who: AnsweredBy = mine ? by : { type: "nobody" };
    const closed = await db.transaction(async (tx) => {
      await tx.select({ id: spending.id }).from(spending).where(eq(spending.id, q.spendingId!)).for("update");
      const [done] = await tx
        .update(questions)
        .set({ status: "answered", answer: closing, answeredAt: now, answeredBy: who })
        .where(and(eq(questions.id, q.id), eq(questions.status, "pending")))
        .returning({ id: questions.id });
      if (!done) return false;
      await untraced(() =>
        recordAudit(tx, itemRow(workspaceId, q.id, "question.answered", { decision: closing.action, answeredBy: who.type === "user" ? "person" : "nobody" })),
      );
      return true;
    });
    if (closed) changed++;
  }
  return changed;
}

/**
 * The Jobs on a source's item, one each, with its limit, its spend, when it started and its agent: what its addressee
 * decides on by id, whether or not they may read the Job (a run a private conversation consulted is its person's). A
 * workflow run is on it only while its addressee is its starter: no one else stops it, though they read it. Nor does
 * anyone but a conversation's person stop what it consulted, shared or not, or a Job of another person's Stem (`mayStop`):
 * a manager only lets it spend more.
 * `paused`: whether each of its steps on it waits, and not one that still runs past the limit; `pausedAt`: since when, if known.
 */
export async function itemJobs(db: Db | Tx, workspaceId: string, q: { payload: unknown; addresseeId: string | null }, now = new Date()) {
  const p = q.payload as JobLimitPayload;
  const ofSource = (await members(db, workspaceId, now)).filter(
    (m) => keyOf(m.source) === keyOf(p.source) && (m.source.kind !== "workflowRun" || m.personId === q.addresseeId),
  );
  const ids = ofSource.map((m) => m.runId);
  const started = new Map(
    ids.length
      ? (
          await db
            .select({
              ...{ id: runs.id, createdAt: runs.createdAt, agentId: runs.agentId },
              readable: sql<boolean>`(${readableRun({ db: db as Db, ownerId: q.addresseeId ?? "" })}) is true`,
            })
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
    const mayStop = personId === q.addresseeId || (conversationId === null && !!run?.readable);
    const pause = { paused: !running.has(runId), pausedAt: since?.get(runId) ?? null };
    return run ? [{ runId, limitCents, spentMicros, startedAt: run.createdAt, agentId: run.agentId, mayStop, ...pause }] : [];
  });
}

/**
 * The Jobs of item `q`'s source among `runIds` that a limit per Job still holds, and, to `stop` them, that its addressee
 * may (`itemJobs`): no other run, whatever the caller names.
 */
export async function answerable(db: Db | Tx, workspaceId: string, q: Parameters<typeof itemJobs>[2], runIds: string[], { stop = false } = {}) {
  const asked = new Set(runIds);
  return (await itemJobs(db, workspaceId, q)).filter((j) => asked.has(j.runId) && (j.mayStop || !stop)).map((j) => j.runId);
}

/**
 * What the item's addressee is told instead of its Job. `conversation`: it is in a conversation they can't read, so only
 * that a private one is concerned. `gone`: the Job was deleted since (its record's time over, or with its person), and whether
 * its conversation was private with it, so neither that nor its agent is said. Null: the Job itself. Read at use: sharing the
 * conversation opens it.
 */
export async function hiddenSource(db: Db | Tx, q: { payload: unknown; addresseeId: string | null }): Promise<HiddenSource | null> {
  const { source } = q.payload as JobLimitPayload;
  if (source.kind === "trigger" || !q.addresseeId) return null;
  const [run] = await db
    .select({ open: sql<boolean>`(${or(isNull(runs.conversationId), readableRun({ db, ownerId: q.addresseeId }))}) is true` })
    .from(runs)
    .where(eq(runs.id, source.runId));
  if (!run) return "gone";
  return run.open ? null : "conversation";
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
    .where(and(activeRun, sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`));
  const changed: string[] = [];
  for (const { workspaceId } of held) if (await reconcileJobLimits(db, workspaceId, { now })) changed.push(workspaceId);
  return changed;
}
