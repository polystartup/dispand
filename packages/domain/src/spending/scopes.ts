import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runs, spending, stepRuns } from "../db/schema.ts";
import { stepAgentId } from "../engine/tooling.ts";
import { newId } from "../ids.ts";
import { appliedLimits, type Budget } from "./limits.ts";
import { periodOf } from "./periods.ts";
import type { WorkflowDef } from "../workflows/model.ts";

// Which budgets hold a step's calls, and their rows in the current period, read at use: the one
// reading the gate (`reservations.ts`), the holds (`holds.ts`) and the counts share, so they never
// disagree. In lock order: the workspace's row, then its agent's, its trigger's, its person's Stem's.

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** Whose budget: the workspace's, an agent's, a trigger's (as its Jobs keep it: its name then), or a person's Stem's. */
export type Subject =
  | { scope: "workspace" }
  | { scope: "agent"; agentId: string }
  | { scope: "trigger"; triggerId: string; name: string | null; endsAt?: Date | null }
  | { scope: "stem"; personId: string };
/** A budget in force on a subject. */
export type Applying = Subject & { budget: Budget };

/**
 * A step as its limits see it: its run, its harness, and its agent (the Job's, or the one its
 * workflow node names), with whether that agent is a person's Stem.
 */
export async function stepOf(db: Db | Tx, stepId: string) {
  return (await stepsWhere(db, eq(stepRuns.id, stepId)))[0];
}

/**
 * The steps `where` selects, as `stepOf` gives each, in one statement with their Job's agent: only a
 * workflow run's step, whose agent its node names, reads it after (and its version's definition first).
 */
export async function stepsWhere(db: Db | Tx, where: SQL | undefined) {
  const rows = await db
    .select({
      workspaceId: runs.workspaceId,
      runId: runs.id,
      stepId: stepRuns.id,
      // The run's person: who started it.
      personId: runs.ownerId,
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
      jobTriggerId: runs.jobTriggerId,
      jobTriggerName: runs.jobTriggerName,
      jobLimitCents: runs.jobLimitCents,
      harnessId: stepRuns.harnessId,
      kind: harnesses.kind,
      placement: stepRuns.placement,
      pendingAction: stepRuns.pendingAction,
      jobAgent: { name: agents.name, builtIn: agents.builtIn, ownerId: agents.ownerId },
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
        ? [jobAgent ?? undefined]
        : id
          ? await db.select({ name: agents.name, builtIn: agents.builtIn, ownerId: agents.ownerId }).from(agents).where(eq(agents.id, id))
          : [];
    found.push({
      ...row,
      source: row.run.source,
      agentId: agent ? id! : null,
      agentName: agent?.name ?? null,
      stem: agent?.builtIn === "assistant",
      ownerId: agent?.ownerId ?? null,
      chat: !!row.chat,
      // The trigger its Job was made from, kept once the trigger is deleted.
      trigger: row.jobTriggerId ? { id: row.jobTriggerId, name: row.jobTriggerName } : null,
    });
  }
  return found;
}
export type StepSubject = NonNullable<Awaited<ReturnType<typeof stepOf>>>;

/** Whether a limit per Job may hold the step: never a chat's, a person's Stem's work or a step on a person's own subscription. */
export const hasJobLimit = (s: Pick<StepSubject, "chat" | "stem" | "placement">) => !s.chat && !s.stem && s.placement?.kind !== "personal";

/**
 * The limits on a step's work: the budgets in force on it, in lock order (the workspace's, its
 * agent's, its trigger's, its person's Stem's), and its limit per Job (its Job's own, kept from a
 * deleted trigger; else the trigger's, the agent's, the workspace's; null for a chat, a person's
 * Stem's work and a step on a person's own subscription). A Stem's agent and triggers take no budget
 * or limit per Job of their own: only Stem's budget for each person holds its work. All read in one
 * statement (`appliedLimits`): what its Job kept and what it would inherit, at the same moment.
 */
export async function limitsFor(
  db: Db | Tx,
  s: Pick<StepSubject, "workspaceId" | "agentId" | "stem" | "ownerId" | "chat" | "placement" | "trigger"> & { runId?: string },
  now = new Date(),
) {
  const {
    workspace: limits,
    agent: own,
    trigger: trig,
    kept,
  } = await appliedLimits(
    db,
    { workspaceId: s.workspaceId, agentId: s.stem ? null : s.agentId, triggerId: s.stem ? null : s.trigger?.id, runId: s.runId },
    now,
  );
  const budgets: Applying[] = [];
  if (limits.budget) budgets.push({ scope: "workspace", budget: limits.budget });
  if (own?.budget) budgets.push({ scope: "agent", agentId: s.agentId!, budget: own.budget });
  if (trig?.budget) budgets.push({ scope: "trigger", triggerId: s.trigger!.id, name: s.trigger!.name, budget: trig.budget, endsAt: trig.endsAt });
  if (s.stem && s.ownerId) budgets.push({ scope: "stem", personId: s.ownerId, budget: limits.stem });
  const jobLimitCents = !hasJobLimit(s) ? null : (kept ?? trig?.jobLimitCents ?? own?.jobLimitCents ?? limits.jobLimitCents);
  return { timeZone: limits.timeZone, budgets, jobLimitCents };
}

/** A budget's row in its current period: what it may spend (a top-up of the period added), what it settled, when the period ends. */
export type PeriodState = { id: string | null; limitMicros: number; settledMicros: number; end: Date; reachedAt: Date | null };

/** The row's key columns for a subject: the workspace's month has no period kind, an agent's and a Stem's rows have theirs. */
export function rowOf(b: Applying) {
  return {
    scope: b.scope,
    agentId: b.scope === "agent" ? b.agentId : null,
    triggerId: b.scope === "trigger" ? b.triggerId : null,
    personId: b.scope === "stem" ? b.personId : null,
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
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, key.scope),
        key.agentId ? eq(spending.agentId, key.agentId) : isNull(spending.agentId),
        key.triggerId ? eq(spending.triggerId, key.triggerId) : isNull(spending.triggerId),
        key.personId ? eq(spending.personId, key.personId) : isNull(spending.personId),
        key.period ? eq(spending.period, key.period) : isNull(spending.period),
        eq(spending.periodStart, p.start),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  return {
    id: row?.id ?? null,
    limitMicros: (b.budget.cents + (row?.topUpCents ?? 0)) * MICROS_PER_CENT,
    settledMicros: row?.settled ?? 0,
    // When this period was told reached (`recordReached`): a period it still holds after its reset is told again.
    reachedAt: row?.reachedAt ?? null,
    end: p.end,
  };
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
  const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, b.agentId));
  return agent ? { name: agent.name } : {};
}
