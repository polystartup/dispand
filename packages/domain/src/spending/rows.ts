import { and, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, ne, not, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { STEM_NAME } from "../assistant/skill.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, spendingLimits, stepRuns, triggers } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { byOf, heldByMark } from "./audit.ts";
import { agentLimitsOf, type Budget, limitsOf, triggerLimitsOf, type WorkspaceLimits } from "./limits.ts";
import { limitOwner } from "./past.ts";
import { periodOf } from "./periods.ts";
import { type Applying, periodState, seenBy, stepOf, type Subject } from "./scopes.ts";
import { waitingCounts } from "./waits.ts";

// The limits as Settings › Spending, an agent's page and a budget's item list them, read at use like
// the gate: each budget's period, what it may spend, and whether it holds work now. A person's Stem
// is named to that person only (`seenBy`); to anyone else it is "another limit", or a count that names no one.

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
export const add = (a: Spend, b: Spend): Spend => ({
  estimatedMicros: a.estimatedMicros + b.estimatedMicros,
  subscriptionMicros: a.subscriptionMicros + b.subscriptionMicros,
});

/** A person's Stem's calls, by the ledger alone: its agent, or the name it kept of one gone with its person. */
export const stemCall = sql`coalesce((select ${agents.builtIn} is not null from ${agents} where ${agents.id} = ${spendingCalls.agentId}), ${spendingCalls.agentName} = ${STEM_NAME}, false)`;
/** The calls `readerId` may read the agent, trigger and model of: every one but another person's Stem's. */
export const seenCalls = (db: Db | Tx, readerId: string) =>
  or(
    not(stemCall),
    inArray(
      spendingCalls.agentId,
      db
        .select({ id: agents.id })
        .from(agents)
        .where(and(isNotNull(agents.builtIn), eq(agents.ownerId, readerId))),
    ),
  );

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
        b.scope === "agent" ? eq(spendingCalls.agentId, b.agentId) : b.scope === "trigger" ? eq(spendingCalls.triggerId, b.triggerId) : undefined,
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

/** Its agents' own budgets, by name, with whether `readerId` sees each's agent (`seenBy`). */
async function agentBudgets(db: Db | Tx, workspaceId: string, readerId: string) {
  const set = await db
    .select({
      agentId: agents.id,
      name: agents.name,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
      seen: sql<boolean>`(${seenBy(readerId)}) is true`,
    })
    .from(spendingLimits)
    .innerJoin(agents, eq(agents.id, spendingLimits.agentId))
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.kind, "budget"),
        eq(spendingLimits.scope, "agent"),
        isNotNull(spendingLimits.amountCents),
        isNotNull(spendingLimits.period),
      ),
    )
    .orderBy(agents.name, agents.id);
  return set.map((a) => ({ agentId: a.agentId, name: a.name, seen: a.seen, budget: { cents: a.cents!, period: a.period! } satisfies Budget }));
}

/** The Budgets table's agent rows, each in its own period: those `readerId` sees. */
export async function agentBudgetRows(db: Db | Tx, workspaceId: string, readerId: string, zone: string, now: Date) {
  return Promise.all(
    (await agentBudgets(db, workspaceId, readerId))
      .filter((a) => a.seen)
      .map(async ({ agentId, name, budget }) => ({
        scope: "agent" as const,
        agentId,
        name,
        period: budget.period,
        ...(await budgetRow(db, workspaceId, { scope: "agent", agentId, budget }, zone, now)),
      })),
  );
}

/**
 * Its triggers' own budgets, by agent and name, with whether `readerId` sees each's agent (`seenBy`).
 * A deleted trigger's stays while it holds its Jobs, until the end of the period it was deleted in
 * (`ends_at`), under the name its row kept and with no agent: whose it was, its Jobs say.
 */
async function triggerBudgets(db: Db | Tx, workspaceId: string, readerId: string, now: Date) {
  const keeper = alias(agents, "kept_of");
  const anothers = exists(
    db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(keeper, eq(keeper.id, runs.agentId))
      .where(and(eq(runs.jobTriggerId, spendingLimits.triggerId), isNotNull(keeper.builtIn), ne(keeper.ownerId, readerId))),
  );
  const set = await db
    .select({
      triggerId: spendingLimits.triggerId,
      live: triggers.name,
      kept: spendingLimits.name,
      endsAt: spendingLimits.endsAt,
      agentId: agents.id,
      agentName: agents.name,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
      seen: sql<boolean>`case when ${triggers.id} is null then not ${anothers} else (${seenBy(readerId)}) is true end`,
    })
    .from(spendingLimits)
    .leftJoin(triggers, and(eq(triggers.id, spendingLimits.triggerId), isNull(spendingLimits.endsAt)))
    .leftJoin(agents, eq(agents.id, triggers.agentId))
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.kind, "budget"),
        eq(spendingLimits.scope, "trigger"),
        isNotNull(spendingLimits.amountCents),
        isNotNull(spendingLimits.period),
        or(isNotNull(triggers.id), gt(spendingLimits.endsAt, now)),
      ),
    )
    .orderBy(agents.name, triggers.name, spendingLimits.name, spendingLimits.id);
  return set.flatMap((t) =>
    t.triggerId && t.cents !== null && t.period
      ? [
          {
            triggerId: t.triggerId,
            name: t.live ?? t.kept ?? "",
            deleted: t.endsAt !== null,
            agentId: t.agentId,
            agentName: t.agentName,
            seen: t.seen,
            budget: { cents: t.cents, period: t.period } satisfies Budget,
            endsAt: t.endsAt,
          },
        ]
      : [],
  );
}

/** The Budgets table's trigger rows, each in its own period, a deleted trigger's until its reset: those `readerId` sees. */
export async function triggerBudgetRows(db: Db | Tx, workspaceId: string, readerId: string, zone: string, now: Date) {
  return Promise.all(
    (await triggerBudgets(db, workspaceId, readerId, now))
      .filter((t) => t.seen)
      .map(async ({ budget, endsAt, seen: _seen, ...t }) => ({
        scope: "trigger" as const,
        ...t,
        period: budget.period,
        ...(await budgetRow(db, workspaceId, { scope: "trigger", triggerId: t.triggerId, name: t.name, budget, endsAt }, zone, now)),
      })),
  );
}

/**
 * The Limits per Job table: the workspace's, each agent's own and each trigger's own (those the
 * reader sees), each with the Jobs paused at it now among the runs they may read (`readable`). A
 * paused step goes to the limit that holds it, as the gate reads it (`limitOwner`): its trigger's
 * own, else its agent's, else the workspace's. A workflow run's agent step counts on its own, as its
 * limit does. A deleted trigger's limit, which its Jobs kept, is listed while Jobs are paused at it,
 * under the name they kept.
 */
export async function jobLimitRows(db: Db | Tx, workspaceId: string, limits: WorkspaceLimits, { id: readerId, readable }: Reader) {
  const own = and(eq(spendingLimits.workspaceId, workspaceId), eq(spendingLimits.kind, "jobLimit"), seenBy(readerId), isNotNull(spendingLimits.amountCents));
  const ofAgents = await db
    .select({ agentId: agents.id, name: agents.name, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .innerJoin(agents, eq(agents.id, spendingLimits.agentId))
    .where(and(own, eq(spendingLimits.scope, "agent")))
    .orderBy(agents.name, agents.id);
  const ofTriggers = await db
    .select({ triggerId: triggers.id, name: triggers.name, agentId: agents.id, agentName: agents.name, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .innerJoin(triggers, eq(triggers.id, spendingLimits.triggerId))
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(own, eq(spendingLimits.scope, "trigger")))
    .orderBy(agents.name, triggers.name, triggers.id);
  const paused = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(
      and(eq(runs.workspaceId, workspaceId), activeRun, readable, inArray(stepRuns.status, OPEN_STEP), sql`${stepRuns.pendingAction}->>'paused' = 'jobLimit'`),
    );
  const at = new Map<string, number>();
  const kept = new Map<
    string,
    { scope: "trigger"; triggerId: string; name: string; deleted: true; agentId: string | null; agentName: string | null; cents: number; paused: number }
  >();
  for (const { id } of paused) {
    const s = await stepOf(db, id);
    const owner = s?.agentId ? await limitOwner(db, workspaceId, s) : { scope: "workspace" as const };
    if (owner) {
      const key = owner.scope === "workspace" ? "workspace" : `${owner.scope}:${owner.id}`;
      at.set(key, (at.get(key) ?? 0) + 1);
    } else if (s?.trigger && s.jobLimitCents !== null) {
      const row = kept.get(s.trigger.id);
      if (row) row.paused++;
      else
        kept.set(s.trigger.id, {
          scope: "trigger",
          triggerId: s.trigger.id,
          name: s.trigger.name ?? "",
          deleted: true,
          agentId: s.agentId,
          agentName: s.agentName,
          cents: s.jobLimitCents,
          paused: 1,
        });
    }
  }
  return [
    { scope: "workspace" as const, cents: limits.jobLimitCents, paused: at.get("workspace") ?? 0 },
    ...ofAgents.flatMap((o) =>
      o.cents === null ? [] : [{ scope: "agent" as const, agentId: o.agentId, name: o.name, cents: o.cents, paused: at.get(`agent:${o.agentId}`) ?? 0 }],
    ),
    ...ofTriggers.flatMap((t) =>
      t.cents === null
        ? []
        : [
            {
              scope: "trigger" as const,
              triggerId: t.triggerId,
              name: t.name,
              deleted: false as const,
              agentId: t.agentId,
              agentName: t.agentName,
              cents: t.cents,
              paused: at.get(`trigger:${t.triggerId}`) ?? 0,
            },
          ],
    ),
    ...[...kept.values()].sort((a, b) => a.name.localeCompare(b.name) || a.triggerId.localeCompare(b.triggerId)),
  ];
}

/** A limit among the others on the same work: named, with this period's state, or another person's Stem's, told only as "another limit". */
export type OtherLimit =
  | (({ scope: "workspace" } | { scope: "agent"; agentId: string; name: string } | { scope: "trigger"; triggerId: string; name: string; deleted: boolean }) &
      Pick<Awaited<ReturnType<typeof budgetRow>>, "limitMicros" | "leftMicros" | "reached" | "resetsAt"> & { period: Budget["period"] })
  | { scope: "another" };

/**
 * The other budgets on the work `subject`'s budget holds, for `readerId`: the workspace's holds all
 * of it; an agent's work is held by its triggers' budgets too, a trigger's by its agent's; the
 * workspace's by each agent's and each trigger's budget. Those of other people's Stems are told
 * once, as "another limit".
 */
export async function otherLimits(db: Db | Tx, workspaceId: string, readerId: string, now: Date, subject: Subject): Promise<OtherLimit[]> {
  const limits = await limitsOf(db, workspaceId);
  const state = async (b: Applying) => {
    const { limitMicros, leftMicros, reached, resetsAt } = await budgetRow(db, workspaceId, b, limits.timeZone, now);
    return { period: b.budget.period, limitMicros, leftMicros, reached, resetsAt };
  };
  let hidden = false;
  const told = <T extends { agentId: string | null; seen: boolean }>(set: T[], only?: string) => {
    const of = set.filter((b) => !only || b.agentId === only);
    if (of.some((b) => !b.seen)) hidden = true;
    return of.filter((b) => b.seen);
  };
  const ofAgents = async (only?: string) =>
    Promise.all(
      told(await agentBudgets(db, workspaceId, readerId), only).map(async ({ agentId, name, budget }) => ({
        scope: "agent" as const,
        agentId,
        name,
        ...(await state({ scope: "agent", agentId, budget })),
      })),
    );
  const ofTriggers = async (only?: string) =>
    Promise.all(
      told(await triggerBudgets(db, workspaceId, readerId, now), only).map(async ({ triggerId, name, deleted, budget, endsAt }) => ({
        scope: "trigger" as const,
        triggerId,
        name,
        deleted,
        ...(await state({ scope: "trigger", triggerId, name, budget, endsAt })),
      })),
    );
  const others: OtherLimit[] =
    subject.scope !== "workspace" && limits.budget ? [{ scope: "workspace", ...(await state({ scope: "workspace", budget: limits.budget })) }] : [];
  if (subject.scope === "agent") others.push(...(await ofTriggers(subject.agentId)));
  else if (subject.scope === "trigger") {
    const [trigger] = await db.select({ agentId: triggers.agentId }).from(triggers).where(eq(triggers.id, subject.triggerId));
    if (trigger) others.push(...(await ofAgents(trigger.agentId)));
  } else others.push(...(await ofAgents()), ...(await ofTriggers()));
  if (hidden) others.push({ scope: "another" });
  return others;
}

/** Who reads: the person, and the runs they may read (`readableRun`). */
export type Reader = { id: string; readable: SQL | undefined };

/**
 * One agent's limits, for its page, as `reader` may see it (another person's Stem isn't found): its
 * budget in this period, with what it holds once reached (among the runs the reader may read); its
 * limit per Job, its own or the workspace's; and the other limits on its work.
 */
export async function agentSpending(db: Db | Tx, workspaceId: string, reader: Reader, agentId: string, now: Date) {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), seenBy(reader.id)));
  if (!agent) return null;
  const limits = await limitsOf(db, workspaceId);
  const subject: Subject = { scope: "agent", agentId: agent.id };
  const own = await agentLimitsOf(db, workspaceId, agent.id);
  const applying: Applying | null = own.budget ? { ...subject, budget: own.budget } : null;
  const row = applying ? await budgetRow(db, workspaceId, applying, limits.timeZone, now) : null;
  const waiting = applying && row?.reached ? await waitingCounts(db, workspaceId, byOf(applying), reader) : null;
  return {
    budget: applying && row ? { ...applying.budget, ...row, waiting } : null,
    jobLimit: { cents: own.jobLimitCents, workspaceCents: limits.jobLimitCents },
    others: await otherLimits(db, workspaceId, reader.id, now, subject),
  };
}

/**
 * One trigger's limits, for its sheet, as `reader` may see it (another person's Stem's trigger isn't
 * found): its budget in this period, with what it holds once reached (among the runs the reader may
 * read); its limit per Job, its own or what it inherits (its agent's, else the workspace's), none on
 * a Chat trigger but one set while it was a button, which still holds the Jobs it made then and can be
 * taken back; and the other limits on its work.
 */
export async function triggerSpending(db: Db | Tx, workspaceId: string, reader: Reader, triggerId: string, now: Date) {
  const [trigger] = await db
    .select({ id: triggers.id, name: triggers.name, config: triggers.config, agentId: agents.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.id, triggerId), eq(agents.workspaceId, workspaceId), seenBy(reader.id)));
  if (!trigger) return null;
  const limits = await limitsOf(db, workspaceId);
  const subject: Subject = { scope: "trigger", triggerId: trigger.id, name: trigger.name };
  const own = await triggerLimitsOf(db, workspaceId, trigger.id, now);
  const applying: Applying | null = own.budget ? { ...subject, budget: own.budget } : null;
  const row = applying ? await budgetRow(db, workspaceId, applying, limits.timeZone, now) : null;
  const waiting = applying && row?.reached ? await waitingCounts(db, workspaceId, byOf(applying), reader) : null;
  const chat = trigger.config.kind === "manual" && trigger.config.placement === "chat";
  return {
    budget: applying && row ? { ...applying.budget, ...row, waiting } : null,
    jobLimit:
      !chat || own.jobLimitCents !== null
        ? { cents: own.jobLimitCents, agentCents: (await agentLimitsOf(db, workspaceId, trigger.agentId)).jobLimitCents, workspaceCents: limits.jobLimitCents }
        : null,
    others: await otherLimits(db, workspaceId, reader.id, now, subject),
  };
}
