import { and, count, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runs, spending, spendingCalls, stepRuns, triggers } from "../db/schema.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { workspaceSpending } from "./settings.ts";

// What the workspace spent this month, read from the ledger as it kept each call, under the
// visibility rule: a person's Stem is named to that person only, and the Stems' sum shows only
// once it covers at least three people besides the reader, so no one's can be told apart.

/** Spend in millionths of a dollar, by kind: on keys and endpoints (estimated), and through a runner's plan login (subscription use). */
export type Spend = { estimatedMicros: number; subscriptionMicros: number };

/** Below this many other people, the Stems' sum would tell one apart. */
const STEM_FOLD = 3;

const spendColumns = {
  estimated: sql<string>`coalesce(sum(${spendingCalls.costMicros}) filter (where not ${spendingCalls.planLogin}), 0)`,
  subscription: sql<string>`coalesce(sum(${spendingCalls.costMicros}) filter (where ${spendingCalls.planLogin}), 0)`,
};
const spendOf = (r: { estimated: string | number; subscription: string | number }): Spend => ({
  estimatedMicros: Number(r.estimated),
  subscriptionMicros: Number(r.subscription),
});
const add = (a: Spend, b: Spend): Spend => ({
  estimatedMicros: a.estimatedMicros + b.estimatedMicros,
  subscriptionMicros: a.subscriptionMicros + b.subscriptionMicros,
});
const NONE: Spend = { estimatedMicros: 0, subscriptionMicros: 0 };

/**
 * This month of the workspace, for `readerId`: spend by agent (each with its triggers, and the rest
 * of its work), its Stems as one row, by harness and model, and the workspace's budget and limit per
 * Job rows. A person's own subscription costs nothing and isn't here.
 */
export async function monthReads(db: Db | Tx, workspaceId: string, readerId: string, now: Date) {
  const limits = await limitsOf(db, workspaceId);
  const period = await periodOf(db, "month", limits.timeZone, now);
  const inMonth = and(
    eq(spendingCalls.workspaceId, workspaceId),
    gte(spendingCalls.at, period.start),
    lt(spendingCalls.at, period.end),
    eq(spendingCalls.personal, false),
  );

  // Agents and their triggers: every call but a person's Stem's.
  const agentRows = await db
    .select({
      agentId: spendingCalls.agentId,
      agentName: spendingCalls.agentName,
      triggerId: spendingCalls.triggerId,
      triggerName: spendingCalls.triggerName,
      ...spendColumns,
    })
    .from(spendingCalls)
    .where(and(inMonth, isNull(spendingCalls.personId)))
    .groupBy(spendingCalls.agentId, spendingCalls.agentName, spendingCalls.triggerId, spendingCalls.triggerName);
  const agentIds = [...new Set(agentRows.map((r) => r.agentId).filter((id): id is string => !!id))];
  const triggerIds = [...new Set(agentRows.map((r) => r.triggerId).filter((id): id is string => !!id))];
  const liveAgents = new Map(
    agentIds.length ? (await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds))).map((a) => [a.id, a.name]) : [],
  );
  const liveTriggers = new Map(
    triggerIds.length
      ? (await db.select({ id: triggers.id, name: triggers.name }).from(triggers).where(inArray(triggers.id, triggerIds))).map((t) => [t.id, t.name])
      : [],
  );
  type Agent = {
    agentId: string | null;
    name: string;
    deleted: boolean;
    spend: Spend;
    triggers: { triggerId: string; name: string; deleted: boolean; spend: Spend }[];
    other: Spend;
  };
  const byAgent = new Map<string, Agent>();
  for (const r of agentRows) {
    const key = r.agentId ?? `name:${r.agentName ?? ""}`;
    const agent =
      byAgent.get(key) ??
      byAgent
        .set(key, {
          agentId: r.agentId,
          name: (r.agentId && liveAgents.get(r.agentId)) ?? r.agentName ?? "",
          deleted: !r.agentId || !liveAgents.has(r.agentId),
          spend: NONE,
          triggers: [],
          other: NONE,
        })
        .get(key)!;
    const spend = spendOf(r);
    agent.spend = add(agent.spend, spend);
    if (!r.triggerId) agent.other = add(agent.other, spend);
    else {
      const trigger = agent.triggers.find((t) => t.triggerId === r.triggerId);
      if (trigger) trigger.spend = add(trigger.spend, spend);
      else
        agent.triggers.push({
          triggerId: r.triggerId,
          name: liveTriggers.get(r.triggerId) ?? r.triggerName ?? "",
          deleted: !liveTriggers.has(r.triggerId),
          spend,
        });
    }
  }

  // Each person's Stem: the reader's own, and the others' only folded, once there are enough of them.
  const stemRows = await db
    .select({ personId: spendingCalls.personId, ...spendColumns })
    .from(spendingCalls)
    .where(and(inMonth, isNotNull(spendingCalls.personId)))
    .groupBy(spendingCalls.personId);
  const others = stemRows.filter((r) => r.personId !== readerId);
  const own = stemRows.find((r) => r.personId === readerId);
  const foldsOthers = others.length >= STEM_FOLD;

  // Harnesses and models, named for the work the reader may see: no other person's Stem's model.
  const modelRows = await db
    .select({
      harnessId: spendingCalls.harnessId,
      harnessName: harnesses.name,
      model: spendingCalls.model,
      planLogin: spendingCalls.planLogin,
      notSet: sql<boolean>`bool_or(${spendingCalls.priceNotSet})`,
      sizeEstimated: sql<boolean>`bool_or(${spendingCalls.estimated})`,
      inputTokens: sql<string>`sum(${spendingCalls.inputTokens} + ${spendingCalls.cacheReadTokens} + ${spendingCalls.cacheWriteTokens})`,
      cachedTokens: sql<string>`sum(${spendingCalls.cacheReadTokens})`,
      outputTokens: sql<string>`sum(${spendingCalls.outputTokens})`,
      ...spendColumns,
    })
    .from(spendingCalls)
    .leftJoin(harnesses, eq(harnesses.id, spendingCalls.harnessId))
    .where(and(inMonth, or(isNull(spendingCalls.personId), eq(spendingCalls.personId, readerId))))
    .groupBy(spendingCalls.harnessId, harnesses.name, spendingCalls.model, spendingCalls.planLogin);
  const byModel = modelRows
    .map((r) => ({
      harnessId: r.harnessId,
      harnessName: r.harnessName,
      model: r.model,
      planLogin: r.planLogin,
      notSet: r.notSet,
      sizeEstimated: r.sizeEstimated,
      inputTokens: Number(r.inputTokens),
      cachedTokens: Number(r.cachedTokens),
      outputTokens: Number(r.outputTokens),
      spend: spendOf(r),
    }))
    .sort((a, b) => Number(b.notSet) - Number(a.notSet) || total(b.spend) - total(a.spend));

  // The workspace's budget, and its limit per Job with the Jobs paused at it.
  const { month } = await workspaceSpending(db, workspaceId, now);
  const [row] = await db
    .select({ reachedAt: spending.reachedAt })
    .from(spending)
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, "workspace"),
        isNull(spending.agentId),
        lte(spending.periodStart, now),
        gt(spending.periodEnd, now),
      ),
    );
  const [paused] = await db
    .select({ n: count() })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`));

  return {
    byAgent: [...byAgent.values()].sort((a, b) => total(b.spend) - total(a.spend)),
    stem: {
      people: stemRows.length,
      total: foldsOthers ? stemRows.map(spendOf).reduce(add, NONE) : null,
      own: own ? spendOf(own) : null,
    },
    byModel,
    budgets: [
      {
        scope: "workspace" as const,
        period: "month" as const,
        spend: { estimatedMicros: month.estimatedMicros, subscriptionMicros: month.subscriptionMicros },
        limitMicros: month.limitMicros,
        reachedAt: row?.reachedAt ?? null,
      },
    ],
    jobLimits: [{ scope: "workspace" as const, cents: limits.jobLimitCents, paused: paused?.n ?? 0 }],
  };
}

const total = (s: Spend) => s.estimatedMicros + s.subscriptionMicros;

/**
 * What one Job spent, by kind, and the limit per Job it runs under: the workspace's, or none for a
 * person's Stem's Jobs. Only for a reader who may open the run (`readable`), so another person's
 * Stem's Job is never told.
 */
export async function jobCost(db: Db | Tx, workspaceId: string, runId: string, readable: ReturnType<typeof and>) {
  const [run] = await db
    .select({ builtIn: agents.builtIn })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), readable));
  if (!run) return null;
  const [spent] = await db
    .select(spendColumns)
    .from(spendingCalls)
    .where(and(eq(spendingCalls.workspaceId, workspaceId), eq(spendingCalls.runId, runId), eq(spendingCalls.personal, false)));
  return {
    spend: spent ? spendOf(spent) : NONE,
    limitCents: run.builtIn === "assistant" ? null : (await limitsOf(db, workspaceId)).jobLimitCents,
  };
}
