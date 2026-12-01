import { and, eq, gte, inArray, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, spendingLimits, stepRuns } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { byOf, heldByMark } from "./audit.ts";
import { agentLimitsOf, type Budget, limitsOf, type WorkspaceLimits } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { type Applying, periodState, stepOf, type Subject } from "./scopes.ts";
import { waitingCounts } from "./waits.ts";

// The limits as Settings › Spending, an agent's page and a budget's item list them, read at use like
// the gate: each budget's period, what it may spend, and whether it holds work now. A person's Stem
// is named to that person only; to anyone else it is "another limit", or a count that names no one.

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** Spend in millionths of a dollar, by kind: on keys and endpoints (estimated), and through a runner's plan login (subscription use). */
export type Spend = { estimatedMicros: number; subscriptionMicros: number };
export const spendColumns = {
  estimated: sql<string>`coalesce(sum(${spendingCalls.costMicros}) filter (where not ${spendingCalls.planLogin}), 0)`,
  subscription: sql<string>`coalesce(sum(${spendingCalls.costMicros}) filter (where ${spendingCalls.planLogin}), 0)`,
};
export const spendOf = (r: { estimated: string | number; subscription: string | number }): Spend => ({
  estimatedMicros: Number(r.estimated),
  subscriptionMicros: Number(r.subscription),
});
export const NONE: Spend = { estimatedMicros: 0, subscriptionMicros: 0 };
export const total = (s: Spend) => s.estimatedMicros + s.subscriptionMicros;

/**
 * Budget `b` in its current period: its spend by kind (its settled spend, of which plan logins'
 * subscription use, as the workspace's month splits it), what it may spend (a top-up added), whether
 * it is reached now (spent, or no room left for the smallest call it holds, as the gate tells it),
 * when it was first told reached this period, and when the period ends.
 */
export async function budgetRow(db: Db | Tx, workspaceId: string, b: Applying, zone: string, now: Date) {
  const state = await periodState(db, workspaceId, b, { zone, now });
  const p = await periodOf(db, b.budget.period, zone, now);
  const [plan] = await db
    .select({ micros: sql<string | null>`sum(${spendingCalls.costMicros})` })
    .from(spendingCalls)
    .where(
      and(
        eq(spendingCalls.workspaceId, workspaceId),
        eq(spendingCalls.personal, false),
        eq(spendingCalls.planLogin, true),
        gte(spendingCalls.at, p.start),
        lt(spendingCalls.at, p.end),
        b.scope === "agent"
          ? and(eq(spendingCalls.agentId, b.agentId), eq(spendingCalls.stem, false))
          : b.scope === "stem"
            ? and(eq(spendingCalls.personId, b.personId), eq(spendingCalls.stem, true))
            : undefined,
      ),
    );
  const subscriptionMicros = Math.min(Number(plan?.micros ?? 0), state.settledMicros);
  const [held] = await db
    .select({ need: sql<string | null>`min((${stepRuns.pendingAction}->>'need')::bigint)` })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(and(eq(runs.workspaceId, workspaceId), activeRun, heldByMark(byOf(b))));
  const need = held?.need == null ? null : Number(held.need);
  const [row] = state.id ? await db.select({ reachedAt: spending.reachedAt }).from(spending).where(eq(spending.id, state.id)) : [];
  return {
    spend: { estimatedMicros: state.settledMicros - subscriptionMicros, subscriptionMicros } satisfies Spend,
    limitMicros: state.limitMicros,
    leftMicros: Math.max(0, state.limitMicros - state.settledMicros),
    reached: state.settledMicros >= state.limitMicros || (need !== null && state.settledMicros + need > state.limitMicros),
    reachedAt: row?.reachedAt ?? null,
    resetsAt: state.end,
  };
}

/** Its agents' own budgets, by name: never a Stem's agent, which only Stem's budget for each person holds. */
async function agentBudgets(db: Db | Tx, workspaceId: string) {
  const set = await db
    .select({ agentId: agents.id, name: agents.name, period: spendingLimits.period, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .innerJoin(agents, eq(agents.id, spendingLimits.agentId))
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.kind, "budget"),
        eq(spendingLimits.scope, "agent"),
        isNull(agents.builtIn),
        isNotNull(spendingLimits.amountCents),
        isNotNull(spendingLimits.period),
      ),
    )
    .orderBy(agents.name);
  return set.map((a) => ({ agentId: a.agentId, name: a.name, budget: { cents: a.cents!, period: a.period! } satisfies Budget }));
}

/** The Budgets table's agent rows, each in its own period. */
export async function agentBudgetRows(db: Db | Tx, workspaceId: string, zone: string, now: Date) {
  return Promise.all(
    (await agentBudgets(db, workspaceId)).map(async ({ agentId, name, budget }) => ({
      scope: "agent" as const,
      agentId,
      name,
      period: budget.period,
      ...(await budgetRow(db, workspaceId, { scope: "agent", agentId, budget }, zone, now)),
    })),
  );
}

/**
 * Stem's row: its budget for each person, and how many people's Stems it holds now (their period
 * spent, or work held at it), as a count that names no one.
 */
export async function stemRow(db: Db | Tx, workspaceId: string, limits: WorkspaceLimits, now: Date) {
  const { start } = await periodOf(db, limits.stem.period, limits.timeZone, now);
  const spent = await db
    .select({ personId: spending.personId })
    .from(spending)
    .where(
      and(
        eq(spending.workspaceId, workspaceId),
        eq(spending.scope, "stem"),
        eq(spending.period, limits.stem.period),
        eq(spending.periodStart, start),
        isNotNull(spending.personId),
        sql`${spending.settledMicros} >= (${limits.stem.cents} + ${spending.topUpCents}) * ${MICROS_PER_CENT}`,
      ),
    );
  const held = await db
    .selectDistinct({ personId: sql<string>`${stepRuns.pendingAction}->'by'->>'id'` })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        activeRun,
        sql`${stepRuns.pendingAction}->>'paused' = 'budget' and ${stepRuns.pendingAction}->'by'->>'scope' = 'stem'`,
      ),
    );
  const people = new Set([...spent.map((r) => r.personId), ...held.map((r) => r.personId)]);
  // At $0, a Stem is held before its first call too: every Stem whose period has no room left (none topped up).
  if (limits.stem.cents === 0) {
    const roomy = await db
      .select({ personId: spending.personId })
      .from(spending)
      .where(
        and(
          eq(spending.workspaceId, workspaceId),
          eq(spending.scope, "stem"),
          eq(spending.period, limits.stem.period),
          eq(spending.periodStart, start),
          sql`${spending.settledMicros} < ${spending.topUpCents} * ${MICROS_PER_CENT}`,
        ),
      );
    const stems = await db
      .select({ ownerId: agents.ownerId })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.builtIn, "assistant")));
    for (const { ownerId } of stems) if (!roomy.some((r) => r.personId === ownerId)) people.add(ownerId);
  }
  return { scope: "stem" as const, period: limits.stem.period, limitCents: limits.stem.cents, heldPeople: people.size };
}

/**
 * The Limits per Job table: the workspace's, and each agent's own (never a Stem's), each with the
 * Jobs paused at it now among the runs the reader may read (`readable`): a paused step of an active
 * run goes to the limit that holds it, its agent's own, else the workspace's. A workflow run's agent
 * step counts on its own, as its limit does.
 */
export async function jobLimitRows(db: Db | Tx, workspaceId: string, limits: WorkspaceLimits, readable: SQL | undefined) {
  const own = await db
    .select({ agentId: agents.id, name: agents.name, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .innerJoin(agents, eq(agents.id, spendingLimits.agentId))
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.kind, "jobLimit"),
        eq(spendingLimits.scope, "agent"),
        isNull(agents.builtIn),
        isNotNull(spendingLimits.amountCents),
      ),
    )
    .orderBy(agents.name);
  const paused = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(eq(runs.workspaceId, workspaceId), activeRun, readable, inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`),
    );
  const owned = new Set(own.map((o) => o.agentId));
  const at = new Map<string | null, number>();
  for (const { id } of paused) {
    const agentId = (await stepOf(db, id))?.agentId ?? null;
    const key = agentId && owned.has(agentId) ? agentId : null;
    at.set(key, (at.get(key) ?? 0) + 1);
  }
  return [
    { scope: "workspace" as const, cents: limits.jobLimitCents, paused: at.get(null) ?? 0 },
    ...own.map((o) => ({ scope: "agent" as const, agentId: o.agentId, name: o.name, cents: o.cents!, paused: at.get(o.agentId) ?? 0 })),
  ];
}

/** A limit among the others on the same work: named, with this period's state, or another person's Stem's, told only as "another limit". */
export type OtherLimit =
  | (({ scope: "workspace" } | { scope: "agent"; agentId: string; name: string } | { scope: "stem" }) &
      Pick<Awaited<ReturnType<typeof budgetRow>>, "limitMicros" | "leftMicros" | "reached" | "resetsAt"> & { period: Budget["period"] })
  | { scope: "another" };

/**
 * The other budgets on the work `subject`'s budget holds, for `readerId`: an agent's or a person's
 * Stem's work is held by the workspace's budget too; the workspace's work by each agent's budget and
 * each person's Stem's: the reader's own named, any other person's once, as "another limit".
 */
export async function otherLimits(db: Db | Tx, workspaceId: string, readerId: string, now: Date, subject: Subject): Promise<OtherLimit[]> {
  const limits = await limitsOf(db, workspaceId);
  const state = async (b: Applying) => {
    const { limitMicros, leftMicros, reached, resetsAt } = await budgetRow(db, workspaceId, b, limits.timeZone, now);
    return { period: b.budget.period, limitMicros, leftMicros, reached, resetsAt };
  };
  if (subject.scope !== "workspace") return limits.budget ? [{ scope: "workspace", ...(await state({ scope: "workspace", budget: limits.budget })) }] : [];
  const stems = await db
    .select({ ownerId: agents.ownerId })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.builtIn, "assistant")));
  const others: OtherLimit[] = await Promise.all(
    (await agentBudgets(db, workspaceId)).map(async ({ agentId, name, budget }) => ({
      scope: "agent" as const,
      agentId,
      name,
      ...(await state({ scope: "agent", agentId, budget })),
    })),
  );
  if (stems.some((s) => s.ownerId === readerId)) others.push({ scope: "stem", ...(await state({ scope: "stem", personId: readerId, budget: limits.stem })) });
  if (stems.some((s) => s.ownerId !== readerId)) others.push({ scope: "another" });
  return others;
}

/** Who reads: the person, and the runs they may read (`readableRun`). */
export type Reader = { id: string; readable: SQL | undefined };

/**
 * One agent's limits, for its page, as `reader` may see it (another person's Stem isn't found): its
 * budget in this period, with what it holds once reached (among the runs the reader may read); its
 * limit per Job, its own or the workspace's; and the other limits on its work. The reader's own Stem
 * has Stem's budget for each person, and no limit per Job.
 */
export async function agentSpending(db: Db | Tx, workspaceId: string, reader: Reader, agentId: string, now: Date) {
  const [agent] = await db
    .select({ id: agents.id, builtIn: agents.builtIn })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), or(isNull(agents.builtIn), eq(agents.ownerId, reader.id))));
  if (!agent) return null;
  const limits = await limitsOf(db, workspaceId);
  const subject: Subject = agent.builtIn ? { scope: "stem", personId: reader.id } : { scope: "agent", agentId: agent.id };
  const own = agent.builtIn ? null : await agentLimitsOf(db, workspaceId, agent.id);
  const budget = agent.builtIn ? limits.stem : own!.budget;
  const applying = budget ? ({ ...subject, budget } as Applying) : null;
  const row = applying ? await budgetRow(db, workspaceId, applying, limits.timeZone, now) : null;
  const waiting = applying && row?.reached ? await waitingCounts(db, workspaceId, byOf(applying), reader.readable) : null;
  return {
    budget: applying && row ? { ...applying.budget, ...row, waiting } : null,
    jobLimit: own ? { cents: own.jobLimitCents, workspaceCents: limits.jobLimitCents } : null,
    others: await otherLimits(db, workspaceId, reader.id, now, subject),
  };
}
