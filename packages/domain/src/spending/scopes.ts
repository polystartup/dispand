import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, questions, runs, spending, stepRuns } from "../db/schema.ts";
import { recordedAgentNameSql } from "../triggers/access.ts";
import { stepAgentId } from "../engine/tooling.ts";
import { newId } from "../ids.ts";
import { type Applied, appliedLimits, type Budget } from "./limits.ts";
import { periodOf } from "./periods.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ownerPays } from "./own-key.ts";

// Which budgets hold a step's calls, and their rows in the current period, read at use: the one
// reading the gate (`reservations.ts`), the holds (`holds.ts`) and the counts share, so they never
// disagree. In lock order: the workspace's row, then its agent's, its trigger's.

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** Whose budget: the workspace's, an agent's, or a trigger's (as its Jobs keep it: its name then). */
export type Subject =
  { scope: "workspace" } | { scope: "agent"; agentId: string } | { scope: "trigger"; triggerId: string; name: string | null; endsAt?: Date | null };
/** A budget in force on a subject. */
export type Applying = Subject & { budget: Budget };

/**
 * A step as its limits see it: its run, its harness, and its agent (the Job's, or the one its
 * workflow node names).
 */
export async function stepOf(db: Db | Tx, stepId: string) {
  return (await stepsWhere(db, eq(stepRuns.id, stepId)))[0];
}

/**
 * The steps `where` selects, as `stepOf` gives each, with the Job that pays and holds for each (`payingJob`): a decision Job
 * (`engine/check-decider.ts`) spends the limit per Job of the Job whose check it decides, so that Job's agent step is its `payer`,
 * read here once for every limit, spend, hold, release and Inbox item that reads a step (`limitsFor`, `jobSpent`).
 */
export async function stepsWhere(db: Db | Tx, where: SQL | undefined) {
  const found = await subjectsWhere(db, where);
  const deciding = [...new Set(found.filter((s) => s.decides).map((s) => s.runId))];
  // No statement more for a read without a decision Job.
  if (!deciding.length) return found.map((s) => ({ ...s, payer: undefined as Payer | undefined }));
  const paid = await db
    .select({ runId: questions.consultRunId, stepId: stepRuns.id })
    .from(questions)
    // Its agent's step, whose harness its limit holds: never its trigger's step, which has none.
    .innerJoin(stepRuns, and(eq(stepRuns.runId, questions.runId), isNotNull(stepRuns.harnessId)))
    .where(and(inArray(questions.consultRunId, deciding), isNotNull(questions.decides)));
  const payers = new Map<string, Payer>();
  for (const { runId, stepId } of paid) {
    const [payer] = runId && !payers.has(runId) ? await subjectsWhere(db, eq(stepRuns.id, stepId)) : [];
    // Only a Job with a limit per Job pays and holds for it: one with none (its person's own subscription) leaves a
    // decision Job on the workspace's account under its own, as any Job.
    if (payer && (await limitsFor(db, payer)).jobLimitCents !== null) payers.set(runId!, payer);
  }
  return found.map((s) => ({ ...s, payer: payers.get(s.runId) }));
}

/** The Job that pays and holds for a step: its own, or, for a decision Job, the Job whose check it decides (`stepsWhere`). */
export function payingJob<T extends { payer?: Payer }>(s: T): T | Payer {
  return s.payer ?? s;
}

type Payer = Awaited<ReturnType<typeof subjectsWhere>>[number];

/**
 * The steps `where` selects, in one statement with their Job's agent: only a
 * workflow run's step, whose agent its node names, reads it after (and its version's definition first).
 */
async function subjectsWhere(db: Db | Tx, where: SQL | undefined) {
  const rows = await db
    .select({
      workspaceId: runs.workspaceId,
      runId: runs.id,
      stepId: stepRuns.id,
      // The run's person: who started it.
      personId: runs.ownerId,
      conversationId: runs.conversationId,
      nodeId: stepRuns.nodeId,
      // Its definition only where its node names its agent (`stepAgentId`): a Job's can hold long prompts.
      run: {
        source: runs.source,
        agentId: runs.agentId,
        def: sql<WorkflowDef | null>`case when ${runs.agentId} is null and ${runs.source} <> 'agent' then ${runs.def} end`,
        workflowId: runs.workflowId,
        version: runs.version,
      },
      // A chat before its start (queued, or held at it) too: the node its Job's chat trigger names.
      chat: sql<boolean>`coalesce((${stepRuns.start}->>'interactive')::boolean, false) or (${runs.def}->'trigger'->'field'->>'type' = 'chat' and ${runs.def}->'trigger'->'field'->>'id' = ${stepRuns.nodeId})`,
      // A decision Job (`engine/check-decider.ts`), whose payer `stepsWhere` looks up.
      decides: sql<boolean>`coalesce((${runs.trigger}->>'decides')::boolean, false)`,
      jobTriggerId: runs.jobTriggerId,
      jobTriggerName: runs.jobTriggerName,
      jobLimitCents: runs.jobLimitCents,
      harnessId: stepRuns.harnessId,
      kind: harnesses.kind,
      // On its owner's Private model key: their money, as their subscription is. A rule step's is who it chose to pay
      // (`matched.billing`, held to at each call, `decide`); a Fixed one's, or a chat's someone chose a harness for (its pin
      // then unused, `sessionHarness`), its harness's now (`payerOf`).
      ownKey: sql<boolean>`case when ${stepRuns.matched} is not null and ${stepRuns.chatSelection} is null and ${harnesses.type} = 'cloud' then ${stepRuns.matched}->>'billing' = 'user' else ${ownerPays} end`,
      matchedBilling: sql<"user" | "workspace" | null>`case when ${stepRuns.chatSelection} is null then ${stepRuns.matched}->>'billing' end`,
      harnessOwnerId: harnesses.ownerId,
      placement: stepRuns.placement,
      pendingAction: stepRuns.pendingAction,
      status: stepRuns.status,
      working: stepRuns.working,
      queuedAt: stepRuns.queuedAt,
      jobAgent: { id: agents.id, name: recordedAgentNameSql },
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(harnesses, eq(harnesses.id, stepRuns.harnessId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(where);
  const found = [];
  for (const { jobAgent, ...row } of rows) {
    const id = await stepAgentId(db, row.run, row.nodeId);
    const [agent] =
      id === (row.run.agentId ?? undefined)
        ? [jobAgent?.id ? jobAgent : undefined]
        : id
          ? await db.select({ name: recordedAgentNameSql }).from(agents).where(eq(agents.id, id))
          : [];
    found.push({
      ...row,
      source: row.run.source,
      agentId: agent ? id! : null,
      agentName: agent?.name ?? null,
      chat: !!row.chat,
      ownKey: !!row.ownKey,
      // The trigger its Job was made from, kept once the trigger is deleted.
      trigger: row.jobTriggerId ? { id: row.jobTriggerId, name: row.jobTriggerName } : null,
    });
  }
  return found;
}
export type StepSubject = NonNullable<Awaited<ReturnType<typeof stepOf>>>;

/** Whether a limit per Job may hold the step: never a chat's or a step on a person's own subscription. */
export const hasJobLimit = (s: Pick<StepSubject, "chat" | "placement">) => !s.chat && s.placement?.kind !== "personal";

/**
 * The limits on a step's work: the budgets in force on it, in lock order (the workspace's, its
 * agent's, its trigger's), and its limit per Job (its Job's own, kept from a deleted trigger; else
 * the trigger's, the agent's, the workspace's; null for a chat and a step on a person's own
 * subscription). All read in one statement (`appliedLimits`): what its Job kept and what it would
 * inherit, at the same moment.
 */
export async function limitsFor(
  db: Db | Tx,
  s: Pick<StepSubject, "workspaceId" | "agentId" | "chat" | "placement" | "trigger"> & { runId?: string; ownKey?: boolean; payer?: Payer },
  now = new Date(),
): Promise<ReturnType<typeof limitsFrom>> {
  const own = limitsFrom(await appliedLimits(db, { workspaceId: s.workspaceId, agentId: s.agentId, triggerId: s.trigger?.id, runId: s.runId }, now), s);
  // Its budgets are its own; its limit per Job is the paying Job's (`payingJob`), but on its owner's own key, whose hard stop it keeps.
  if (!s.payer || own.ownKeyCapCents !== undefined) return own;
  return { ...own, jobLimitCents: (await limitsFor(db, s.payer, now)).jobLimitCents };
}

/** `limitsFor`, of the limits read for the subject (`appliedLimits`). */
export function limitsFrom(
  { workspace: limits, agent: own, trigger: trig, kept }: Applied,
  s: Pick<StepSubject, "agentId" | "chat" | "placement" | "trigger"> & { ownKey?: boolean },
) {
  const budgets: Applying[] = [];
  const jobLimitCents = !hasJobLimit(s) ? null : (kept ?? trig?.jobLimitCents ?? own?.jobLimitCents ?? limits.jobLimitCents);
  // Work on its person's own Private model key costs the workspace nothing: no budget or limit per Job of the workspace's
  // holds it. Its limit per Job is a hard stop on what the key spent, at the gate alone (`decide`, `ownKeyCapCents`).
  if (s.ownKey) return { timeZone: limits.timeZone, budgets, jobLimitCents: null, ownKeyCapCents: jobLimitCents };
  if (limits.budget) budgets.push({ scope: "workspace", budget: limits.budget });
  if (own?.budget) budgets.push({ scope: "agent", agentId: s.agentId!, budget: own.budget });
  if (trig?.budget) budgets.push({ scope: "trigger", triggerId: s.trigger!.id, name: s.trigger!.name, budget: trig.budget, endsAt: trig.endsAt });
  return { timeZone: limits.timeZone, budgets, jobLimitCents };
}

/** A budget's row in its current period: what it may spend (a top-up of the period added), what it settled, when the period ends. */
export type PeriodState = { id: string | null; limitMicros: number; settledMicros: number; end: Date; reachedAt: Date | null };

/** The row's key columns for a subject: the workspace's month has no period kind, an agent's and a trigger's rows have theirs. */
export function rowOf(b: Applying) {
  return {
    scope: b.scope,
    agentId: b.scope === "agent" ? b.agentId : null,
    triggerId: b.scope === "trigger" ? b.triggerId : null,
    period: b.scope === "workspace" ? null : b.budget.period,
  };
}

/**
 * `b`'s row in the period containing `now`, in the budget time zone `zone`. With `lock` (the gate,
 * after `lockedZone`), made first when missing, then locked until the transaction ends.
 */
export async function periodState(
  db: Db | Tx,
  workspaceId: string,
  b: Applying,
  { zone, now, lock = false }: { zone: string; now: Date; lock?: boolean },
): Promise<PeriodState> {
  const p = await periodOf(db, b.budget.period, zone, now);
  const key = rowOf(b);
  if (lock)
    await db
      .insert(spending)
      .values({ id: newId("spend"), workspaceId, ...key, periodStart: p.start, periodEnd: p.end })
      .onConflictDoNothing();
  const query = db
    .select({ id: spending.id, settled: spending.settledMicros, topUpCents: spending.topUpCents, reachedAt: spending.reachedAt })
    .from(spending)
    .where(and(eq(spending.workspaceId, workspaceId), rowWhere(key, p.start)));
  const [row] = lock ? await query.for("update") : await query;
  return stateOf(b, row, p.end);
}

/** The row of `key` in the period starting `start`. */
const rowWhere = (key: ReturnType<typeof rowOf>, start: Date) =>
  and(
    eq(spending.scope, key.scope),
    key.agentId ? eq(spending.agentId, key.agentId) : isNull(spending.agentId),
    key.triggerId ? eq(spending.triggerId, key.triggerId) : isNull(spending.triggerId),
    key.period ? eq(spending.period, key.period) : isNull(spending.period),
    eq(spending.periodStart, start),
  );

/** A budget's state from its row in the period ending `end` (none: nothing spent in it yet). */
function stateOf(b: Applying, row: { id: string; settled: number; topUpCents: number; reachedAt: Date | null } | undefined, end: Date): PeriodState {
  return {
    id: row?.id ?? null,
    limitMicros: (b.budget.cents + (row?.topUpCents ?? 0)) * MICROS_PER_CENT,
    settledMicros: row?.settled ?? 0,
    // When this period was told reached (`recordReached`): a period it still holds after its reset is told again.
    reachedAt: row?.reachedAt ?? null,
    end,
  };
}

/**
 * `periodState` of several budgets at once, never locked: their periods' bounds (one statement a kind of period), then
 * their rows (one statement). In `budgets`' order.
 */
export async function periodStates(db: Db | Tx, workspaceId: string, budgets: Applying[], { zone, now }: { zone: string; now: Date }): Promise<PeriodState[]> {
  if (!budgets.length) return [];
  const bounds = new Map<string, { start: Date; end: Date }>();
  for (const period of new Set(budgets.map((b) => b.budget.period))) bounds.set(period, await periodOf(db, period, zone, now));
  const keyOf = (k: { scope: string; agentId: string | null; triggerId: string | null; period: string | null }, start: Date | null) =>
    JSON.stringify([k.scope, k.agentId, k.triggerId, k.period, start?.getTime()]);
  const rows = await db
    .select({
      id: spending.id,
      settled: spending.settledMicros,
      topUpCents: spending.topUpCents,
      reachedAt: spending.reachedAt,
      scope: spending.scope,
      agentId: spending.agentId,
      triggerId: spending.triggerId,
      period: spending.period,
      periodStart: spending.periodStart,
    })
    .from(spending)
    .where(and(eq(spending.workspaceId, workspaceId), or(...budgets.map((b) => rowWhere(rowOf(b), bounds.get(b.budget.period)!.start)))));
  const found = new Map(rows.map((r) => [keyOf(r, r.periodStart), r]));
  return budgets.map((b) => {
    const p = bounds.get(b.budget.period)!;
    return stateOf(b, found.get(keyOf(rowOf(b), p.start)), p.end);
  });
}

/** Whether a period has no room for a call of `need`: spent, or that call could pass it. */
export const noRoom = (st: PeriodState, need: number) => st.settledMicros >= st.limitMicros || st.settledMicros + need > st.limitMicros;

/**
 * Whether a call of `need` can never fit budget `b`, even right after its reset (a top-up lasts its
 * period): only a raise lets it go. A $0 budget holds any work, even one held at its start with no
 * call priced yet. Never a deleted trigger's, which stops holding when its period ends.
 */
export const exceeds = (b: Applying, need: number) => !(b.scope === "trigger" && b.endsAt) && (b.budget.cents === 0 || need > b.budget.cents * MICROS_PER_CENT);

/** An agent's or a trigger's budget's, by its name then, for the words that tell its hold; nothing for another subject. */
export async function agentNameOf(db: Db | Tx, b: Applying): Promise<{ name?: string }> {
  if (b.scope === "trigger") return b.name ? { name: b.name } : {};
  if (b.scope !== "agent") return {};
  const [agent] = await db.select({ name: recordedAgentNameSql }).from(agents).where(eq(agents.id, b.agentId));
  return agent ? { name: agent.name } : {};
}
