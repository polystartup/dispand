import { restrictedAt } from "../access/kinds.ts";
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, spendingLimits, stepRuns, triggers, user } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { OPEN_STEP } from "../engine/step-lifecycle.ts";
import { byOf, heldByMark } from "./audit.ts";
import { agentLimitsOf, appliedLimits, type Budget, limitsOf, type WorkspaceLimits } from "./limits.ts";
import { limitOwner } from "./past.ts";
import { periodOf } from "./periods.ts";
import { type Applying, periodState, stepOf, type Subject } from "./scopes.ts";
import { waitingCounts, type WaitsReader } from "./waits.ts";
import { openAgent, recordedAgentNameSql, recordedNameSql, type TriggerReader } from "../triggers/access.ts";
import { hasRole } from "../workspace/authorize.ts";

// The limits as Settings › Spending, an agent's page and a budget's item list them, read at use like
// the gate: each budget's period, what it may spend, and whether it holds work now.

/**
 * Whether a call is of a private agent `reader` may not open, one deleted while private included but for whose Job it was: its model says what
 * that agent runs on.
 */
export const ofHiddenAgent = (
  reader: TriggerReader,
) => sql<boolean>`((exists (select 1 from ${agents} where ${agents.id} = ${spendingCalls.agentId} and (${openAgent(reader)}) is not true)
  or (${spendingCalls.agentName} in ('Private agent', 'A restricted agent') and not exists (select 1 from ${agents} where ${agents.id} = ${spendingCalls.agentId})
    and not exists (select 1 from ${runs} where ${runs.id} = ${spendingCalls.runId} and ${runs.ownerId} = ${reader.ownerId}))) is true)`;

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

/** Its agents' own budgets, by name. */
async function agentBudgets(db: Db | Tx, workspaceId: string) {
  const set = await db
    .select({
      agentId: agents.id,
      name: recordedAgentNameSql,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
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
 * Its triggers' own budgets, by agent and name. A deleted trigger's stays while it holds its Jobs, until the end of the period it was deleted in
 * (`ends_at`), under the name its row kept and with no agent: whose it was, its Jobs say.
 */
async function triggerBudgets(db: Db | Tx, workspaceId: string, now: Date) {
  const set = await db
    .select({
      triggerId: spendingLimits.triggerId,
      live: sql<string | null>`case when ${triggers.id} is not null then ${recordedNameSql} end`,
      kept: spendingLimits.name,
      endsAt: spendingLimits.endsAt,
      agentId: agents.id,
      agentName: sql<string | null>`${recordedAgentNameSql}`,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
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
            budget: { cents: t.cents, period: t.period } satisfies Budget,
            endsAt: t.endsAt,
          },
        ]
      : [],
  );
}

/** The Budgets table's trigger rows, each in its own period, a deleted trigger's until its reset. */
export async function triggerBudgetRows(db: Db | Tx, workspaceId: string, zone: string, now: Date) {
  return Promise.all(
    (await triggerBudgets(db, workspaceId, now)).map(async ({ budget, endsAt, ...t }) => ({
      scope: "trigger" as const,
      ...t,
      period: budget.period,
      ...(await budgetRow(db, workspaceId, { scope: "trigger", triggerId: t.triggerId, name: t.name, budget, endsAt }, zone, now)),
    })),
  );
}

/**
 * The Limits per Job table: the workspace's, each agent's own and each trigger's own, each with
 * the Jobs paused at it now among the runs the reader may read (`readable`). A
 * paused step goes to the limit that holds it, as the gate reads it (`limitOwner`): its trigger's
 * own, else its agent's, else the workspace's. A workflow run's agent step counts on its own, as its
 * limit does. A deleted trigger's limit, which its Jobs kept, is listed while Jobs are paused at it,
 * under the name they kept.
 */
export async function jobLimitRows(db: Db | Tx, workspaceId: string, limits: WorkspaceLimits, readable: Reader["readable"]) {
  const own = and(eq(spendingLimits.workspaceId, workspaceId), eq(spendingLimits.kind, "jobLimit"), isNotNull(spendingLimits.amountCents));
  const ofAgents = await db
    .select({ agentId: agents.id, name: recordedAgentNameSql, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .innerJoin(agents, eq(agents.id, spendingLimits.agentId))
    .where(and(own, eq(spendingLimits.scope, "agent")))
    .orderBy(agents.name, agents.id);
  const ofTriggers = await db
    .select({ triggerId: triggers.id, name: recordedNameSql, agentId: agents.id, agentName: recordedAgentNameSql, cents: spendingLimits.amountCents })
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

/** A limit among the others on the same work: named, with this period's state. */
export type OtherLimit = (
  { scope: "workspace" } | { scope: "agent"; agentId: string; name: string } | { scope: "trigger"; triggerId: string; name: string; deleted: boolean }
) &
  Pick<Awaited<ReturnType<typeof budgetRow>>, "limitMicros" | "leftMicros" | "reached" | "resetsAt"> & { period: Budget["period"] };

/**
 * The other budgets on the work `subject`'s budget holds: the workspace's holds all of it; an
 * agent's work is held by its triggers' budgets too, a trigger's by its agent's; the workspace's by
 * each agent's and each trigger's budget.
 */
export async function otherLimits(db: Db | Tx, workspaceId: string, now: Date, subject: Subject): Promise<OtherLimit[]> {
  const limits = await limitsOf(db, workspaceId);
  const state = async (b: Applying) => {
    const { limitMicros, leftMicros, reached, resetsAt } = await budgetRow(db, workspaceId, b, limits.timeZone, now);
    return { period: b.budget.period, limitMicros, leftMicros, reached, resetsAt };
  };
  const told = <T extends { agentId: string | null }>(set: T[], only?: string) => set.filter((b) => !only || b.agentId === only);
  const ofAgents = async (only?: string) =>
    Promise.all(
      told(await agentBudgets(db, workspaceId), only).map(async ({ agentId, name, budget }) => ({
        scope: "agent" as const,
        agentId,
        name,
        ...(await state({ scope: "agent", agentId, budget })),
      })),
    );
  const ofTriggers = async (only?: string) =>
    Promise.all(
      told(await triggerBudgets(db, workspaceId, now), only).map(async ({ triggerId, name, deleted, budget, endsAt }) => ({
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
  return others;
}

/** Who reads: the person, and what of waiting work they are told (`WaitsReader`). */
/** `asJob`: a Job reads as its person, but never their own money (`jobSpending`). */
export type Reader = WaitsReader & { id: string; asJob?: boolean };

/**
 * Who set each limit of a restricted agent, or of its trigger's, by name while they may still open the workspace: told to `ownerId`, the agent's
 * owner, who alone reads it (`budget.set`'s Audit rows are the setter's). Null for anyone else and any other agent.
 */
export async function settersOf(db: Db | Tx, workspaceId: string, ownerId: string, of: { agentId: string } | { triggerId: string }) {
  const agentId = "agentId" in of ? of.agentId : db.select({ id: triggers.agentId }).from(triggers).where(eq(triggers.id, of.triggerId));
  const [mine] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(inArray(agents.id, typeof agentId === "string" ? [agentId] : agentId), restrictedAt(agents.access), eq(agents.ownerId, ownerId)));
  if (!mine) return null;
  const rows = await db
    .select({ kind: spendingLimits.kind, name: user.name })
    .from(spendingLimits)
    .innerJoin(user, and(eq(user.id, spendingLimits.setBy), hasRole(db, user.id, workspaceId)))
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        isNotNull(spendingLimits.amountCents),
        "agentId" in of ? eq(spendingLimits.agentId, of.agentId) : eq(spendingLimits.triggerId, of.triggerId),
      ),
    );
  const by = (kind: string) => rows.find((r) => r.kind === kind)?.name ?? null;
  return { budget: by("budget"), jobLimit: by("jobLimit") };
}

/**
 * One agent's limits, for its page: its budget in this period, with what it holds once reached
 * (among what `reader` may read); its limit per Job, its own or the workspace's;
 * and the other limits on its work.
 */
export async function agentSpending(db: Db | Tx, workspaceId: string, reader: WaitsReader, agentId: string, now: Date) {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)));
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
    others: await otherLimits(db, workspaceId, now, subject),
  };
}

/**
 * One trigger's limits, for its sheet: its budget in this period, with what it holds once reached
 * (among what `reader` may read); its limit per Job, its own or what it inherits (its agent's, else the workspace's), none on
 * a Chat trigger but one set while it was a button, which still holds the Jobs it made then and can be
 * taken back; and the other limits on its work.
 */
export async function triggerSpending(db: Db | Tx, workspaceId: string, reader: WaitsReader, triggerId: string, now: Date) {
  const [trigger] = await db
    .select({ id: triggers.id, name: recordedNameSql, config: triggers.config, agentId: agents.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.id, triggerId), eq(agents.workspaceId, workspaceId)));
  if (!trigger) return null;
  // The workspace's, its agent's and its own, in one statement.
  const applied = await appliedLimits(db, { workspaceId, agentId: trigger.agentId, triggerId: trigger.id }, now);
  const [limits, agent, own] = [applied.workspace, applied.agent!, applied.trigger!];
  const subject: Subject = { scope: "trigger", triggerId: trigger.id, name: trigger.name };
  const applying: Applying | null = own.budget ? { ...subject, budget: own.budget } : null;
  const row = applying ? await budgetRow(db, workspaceId, applying, limits.timeZone, now) : null;
  const waiting = applying && row?.reached ? await waitingCounts(db, workspaceId, byOf(applying), reader) : null;
  const chat = trigger.config.kind === "manual" && trigger.config.placement === "chat";
  return {
    agentId: trigger.agentId,
    budget: applying && row ? { ...applying.budget, ...row, waiting } : null,
    jobLimit: !chat || own.jobLimitCents !== null ? { cents: own.jobLimitCents, agentCents: agent.jobLimitCents, workspaceCents: limits.jobLimitCents } : null,
    others: await otherLimits(db, workspaceId, now, subject),
  };
}
