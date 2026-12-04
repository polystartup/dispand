import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses, runs, spending, spendingCalls, stepRuns, triggers } from "../db/schema.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { jobLimitOf } from "./reservations.ts";
import { agentBudgetRows, jobLimitRows, NONE, type Reader, type Spend, spendColumns, spendOf, stemRow, total, triggerBudgetRows } from "./rows.ts";
import { workspaceSpending } from "./settings.ts";

// What the workspace spent this month, read from the ledger as it kept each call, under the
// visibility rule: a person's Stem is named to that person only, and the Stems' sum shows only
// once it covers at least three people besides the reader, so no one's can be told apart.

export type { Spend };

// Most spent first, then by name and id: equal spend never comes out in the database's order.
type Ordered = { spend: Spend; name: string };
const triggerOrder = (a: Ordered & { triggerId: string }, b: Ordered & { triggerId: string }) =>
  total(b.spend) - total(a.spend) || a.name.localeCompare(b.name) || a.triggerId.localeCompare(b.triggerId);
const agentOrder = (a: Ordered & { agentId: string | null }, b: Ordered & { agentId: string | null }) =>
  total(b.spend) - total(a.spend) || a.name.localeCompare(b.name) || (a.agentId ?? "").localeCompare(b.agentId ?? "");
/** Unpriced models first, then most spent, then by harness name, model, harness id and kind of login: the row's whole key. */
type ModelRow = { notSet: boolean; spend: Spend; harnessId: string | null; harnessName: string | null; model: string; planLogin: boolean };
const modelOrder = (a: ModelRow, b: ModelRow) =>
  Number(b.notSet) - Number(a.notSet) ||
  total(b.spend) - total(a.spend) ||
  (a.harnessName ?? "").localeCompare(b.harnessName ?? "") ||
  a.model.localeCompare(b.model) ||
  (a.harnessId ?? "").localeCompare(b.harnessId ?? "") ||
  Number(a.planLogin) - Number(b.planLogin);

/** Below this many other people, the Stems' sum would tell one apart. */
const STEM_FOLD = 3;

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

const add = (a: Spend, b: Spend): Spend => ({
  estimatedMicros: a.estimatedMicros + b.estimatedMicros,
  subscriptionMicros: a.subscriptionMicros + b.subscriptionMicros,
});

/**
 * This month of the workspace, for `reader`: spend by agent (each with its triggers, and the rest
 * of its work), its Stems as one row, by harness and model, and every budget (the workspace's, each
 * agent's, each trigger's, a deleted one's until its reset, Stem's for each person) and limit per Job. A person's own subscription costs nothing and isn't here.
 */
export async function monthReads(db: Db | Tx, workspaceId: string, reader: Reader, now: Date) {
  const readerId = reader.id;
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
    .where(and(inMonth, eq(spendingCalls.stem, false)))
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

  // Each person's Stem (a deleted person's too): the reader's own, and the others' only folded, once there are enough of them.
  const stemRows = await db
    .select({ personId: spendingCalls.personId, ...spendColumns })
    .from(spendingCalls)
    .where(and(inMonth, eq(spendingCalls.stem, true)))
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
    .where(and(inMonth, or(eq(spendingCalls.stem, false), eq(spendingCalls.personId, readerId))))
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
    .sort(modelOrder);

  // The budgets, and the limits per Job with the Jobs paused at each.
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

  return {
    // Most spent first, then by name: equal spend never comes out in the database's order.
    byAgent: [...byAgent.values()].sort(agentOrder).map((a) => ({ ...a, triggers: a.triggers.sort(triggerOrder) })),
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
        reached: month.reached,
        reachedAt: row?.reachedAt ?? null,
        resetsAt: month.end,
      },
      ...(await agentBudgetRows(db, workspaceId, limits.timeZone, now)),
      ...(await triggerBudgetRows(db, workspaceId, limits.timeZone, now)),
      await stemRow(db, workspaceId, limits, now),
    ],
    jobLimits: await jobLimitRows(db, workspaceId, limits, reader.readable),
  };
}

/**
 * What one Job spent, by kind, and the limit per Job it runs under, as the gate reads it
 * (`jobLimitOf`): its agent's own, else the workspace's; none for a chat, a person's Stem's work, a
 * step on a person's own subscription or a workflow run, whose agent steps each have their own. Only
 * for a reader who may open the run (`readable`), so another person's Stem's Job is never told.
 */
export async function jobCost(db: Db | Tx, workspaceId: string, runId: string, readable: ReturnType<typeof and>) {
  const [run] = await db
    .select({ source: runs.source })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), readable));
  if (!run) return null;
  const [step] =
    run.source === "agent"
      ? await db
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)))
          .limit(1)
      : [];
  const limit = step ? await jobLimitOf(db, step.id) : null;
  const [spent] = await db
    .select(spendColumns)
    .from(spendingCalls)
    .where(and(eq(spendingCalls.workspaceId, workspaceId), eq(spendingCalls.runId, runId), eq(spendingCalls.personal, false)));
  return { spend: spent ? spendOf(spent) : NONE, limitCents: limit ? limit.limitMicros / MICROS_PER_CENT : null };
}
