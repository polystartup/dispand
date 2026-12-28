import { ORPCError } from "@orpc/server";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { AuditDetails } from "../audit/model.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  agents,
  harnesses,
  modelPrices,
  questions,
  runners,
  spending,
  spendingCalls,
  spendingLimits,
  spendingReservations,
  subscriptionPlanCaps,
  triggers,
  workspaceSettings,
  type BudgetPeriod,
} from "../db/schema.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { knownTimezone } from "../workflows/schedule.ts";
import { workspaceMonth } from "./holds.ts";
import { agentLimitsOf, type Budget, limitsOf, triggerLimitsOf } from "./limits.ts";
import { lockedZone, periodOf } from "./periods.ts";
import { liveEnrollment } from "./plan-holds.ts";
import { listPrice, type Rates } from "./prices.ts";
import { recordedAgentNameSql, recordedNameSql } from "../triggers/access.ts";

// What a workspace may spend, as people read and change it on Settings › Spending: its limits, its
// month, and its models' prices. Only a person who manages the workspace writes them
// (`spending/procedures.ts`); each write returns what it changed.

/** A workspace's limits and its month: spend by kind and what is left, in millionths of a dollar. */
export async function workspaceSpending(db: Db | Tx, workspaceId: string, now: Date) {
  const limits = await limitsOf(db, workspaceId);
  const [zone] = await db.select({ set: workspaceSettings.budgetTimeZone }).from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId));
  const period = await periodOf(db, "month", limits.timeZone, now);
  const { limitMicros, settledMicros, reached } = await workspaceMonth(db, workspaceId, now);
  // Subscription use: calls through a runner's plan login, which no bill charges.
  const [plan] = await db
    .select({ micros: sql<string | null>`sum(${spendingCalls.costMicros})` })
    .from(spendingCalls)
    .where(
      and(
        eq(spendingCalls.workspaceId, workspaceId),
        gte(spendingCalls.at, period.start),
        lt(spendingCalls.at, period.end),
        eq(spendingCalls.planLogin, true),
        eq(spendingCalls.personal, false),
      ),
    );
  const subscriptionMicros = Math.min(Number(plan?.micros ?? 0), settledMicros);
  // Its first month says since when it counts: an upgraded workspace's start, else its first call.
  const [first] = limits.since
    ? [{ at: limits.since }]
    : await db.select({ at: spendingCalls.at }).from(spendingCalls).where(eq(spendingCalls.workspaceId, workspaceId)).orderBy(asc(spendingCalls.at)).limit(1);
  return {
    timeZone: limits.timeZone,
    timeZoneSet: !!zone?.set,
    budget: limits.budget,
    budgetSet: limits.budgetSet,
    jobLimitCents: limits.jobLimitCents,
    month: {
      start: period.start,
      end: period.end,
      since: first && first.at >= period.start ? first.at : null,
      spentMicros: settledMicros,
      estimatedMicros: settledMicros - subscriptionMicros,
      subscriptionMicros,
      limitMicros,
      leftMicros: limitMicros === null ? null : Math.max(0, limitMicros - settledMicros),
      reached,
    },
  };
}

/** Who writes, where: the person, or who approved the proposal an agent applies. */
export type Setter = { workspaceId: string; by: string };

/** One setting a person changed, with its value before and after (amounts in cents, rates in millionths of a dollar). */
export type Change =
  | { setting: "budget"; before: Budget | null; after: Budget | null }
  | { setting: "jobLimit"; before: number; after: number }
  /** An agent's budget (null: none, its default) and its own limit per Job (null: the workspace's), by its name then. */
  | { setting: "agentBudget"; agentId: string; agentName: string; before: Budget | null; after: Budget | null }
  | { setting: "agentJobLimit"; agentId: string; agentName: string; before: number | null; after: number | null }
  /** A trigger's budget and its own limit per Job (null: its agent's, else the workspace's), filed under its agent, by its name then. */
  | { setting: "triggerBudget"; agentId: string; triggerId: string; triggerName: string; before: Budget | null; after: Budget | null }
  | { setting: "triggerJobLimit"; agentId: string; triggerId: string; triggerName: string; before: number | null; after: number | null }
  | { setting: "timeZone"; before: string; after: string }
  /** The share of a window (`windowKey`) of a runner's own login for a CLI at which work nobody waits for stops (null: none), by the runner's name then. */
  | {
      setting: "runnerPlanLimit";
      runnerId: string;
      runnerName: string;
      harness: "claude-code" | "codex";
      window: string;
      before: number | null;
      after: number | null;
    }
  | { setting: "price"; harnessId: string; model: string; before: ModelPrice; after: ModelPrice };

/** A model's price as a manager set it: its rates, `free`, or null for the list price. */
export type ModelPrice = Rates | { free: true } | null;

/** A price's four rates as `budget.set` keeps them, `suffix` naming the before's: none for the list price. */
const rateDetails = (price: ModelPrice, suffix: "" | "Before") => {
  if (!price) return {};
  const r = "free" in price ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : price;
  return {
    [`inputPrice${suffix}`]: r.input,
    [`outputPrice${suffix}`]: r.output,
    [`cacheReadPrice${suffix}`]: r.cacheRead,
    [`cacheWritePrice${suffix}`]: r.cacheWrite,
  };
};

/** What `budget.set` records of a change: its values before and after, none left out for "none". */
function detailsOf(change: Change): AuditDetails {
  switch (change.setting) {
    case "budget":
      return { setting: "budget", scope: "workspace", period: "month", before: change.before?.cents, after: change.after?.cents };
    case "jobLimit":
      return { setting: "job-limit", scope: "workspace", before: change.before, after: change.after };
    case "agentBudget": {
      // The period it counts in now, else the one it counted in.
      const period = (change.after ?? change.before)?.period;
      return { setting: "budget", scope: "agent", agentName: change.agentName, period, before: change.before?.cents, after: change.after?.cents };
    }
    case "agentJobLimit":
      return { setting: "job-limit", scope: "agent", agentName: change.agentName, before: change.before ?? undefined, after: change.after ?? undefined };
    case "triggerBudget": {
      const period = (change.after ?? change.before)?.period;
      const { triggerId, triggerName } = change;
      return { setting: "budget", scope: "trigger", triggerId, triggerName, period, before: change.before?.cents, after: change.after?.cents };
    }
    case "triggerJobLimit": {
      const { triggerId, triggerName } = change;
      return { setting: "job-limit", scope: "trigger", triggerId, triggerName, before: change.before ?? undefined, after: change.after ?? undefined };
    }
    case "timeZone":
      return { setting: "time-zone", timeZone: change.after, timeZoneBefore: change.before };
    case "runnerPlanLimit": {
      const { runnerId, harness, window, after } = change;
      return { setting: "plan-limit", scope: "runner", runnerId, harnessKind: harness, window, percent: after ?? undefined };
    }
    case "price":
      return { setting: "price", harnessId: change.harnessId, model: change.model, ...rateDetails(change.after, ""), ...rateDetails(change.before, "Before") };
  }
}

/** Records a change in its transaction: `budget.set` by the person who made it (an agent's, filed under it). Its count and log come once it commits (`spending/procedures.ts`). */
async function changed(tx: Tx, at: Setter, change: Change): Promise<Change> {
  await recordAudit(tx, {
    workspaceId: at.workspaceId,
    ownerId: at.by,
    actor: { type: "user", userId: at.by },
    ...("agentId" in change && { agentId: change.agentId }),
    action: "budget.set",
    resource: { type: "budget" },
    details: detailsOf(change),
  });
  return change;
}

/** A limit of the workspace, or of one of its agents (`agentId`) or triggers (`triggerId`): `cents` null is none. */
type Limit = {
  kind: "budget" | "jobLimit";
  scope: "workspace" | "agent" | "trigger";
  agentId?: string;
  triggerId?: string;
  period: BudgetPeriod | null;
  cents: number | null;
};

/** Writes `limit` as `at.by` set it. */
async function putLimit(tx: Tx, at: Setter, { kind, scope, agentId, triggerId, period, cents }: Limit) {
  await tx
    .insert(spendingLimits)
    .values({
      id: newId("limit"),
      workspaceId: at.workspaceId,
      kind,
      scope,
      agentId: agentId ?? null,
      triggerId: triggerId ?? null,
      period,
      amountCents: cents,
      setBy: at.by,
    })
    .onConflictDoUpdate({
      target: [spendingLimits.workspaceId, spendingLimits.kind, spendingLimits.scope, spendingLimits.agentId, spendingLimits.triggerId],
      set: { period, amountCents: cents, setBy: at.by },
    });
}

/** The workspace's monthly budget (`cents` null: none, kept as a person's removal). */
export async function setWorkspaceBudget(tx: Tx, at: Setter, cents: number | null): Promise<Change> {
  // The budget time zone's lock, exclusive, before anything is read or written: no top-up, answer or call reads the limits while this changes them.
  await lockedZone(tx, at.workspaceId, true);
  const before = (await limitsOf(tx, at.workspaceId)).budget;
  await putLimit(tx, at, { kind: "budget", scope: "workspace", period: "month", cents });
  return changed(tx, at, { setting: "budget", before, after: cents === null ? null : { cents, period: "month" } });
}

/** The limit per Job of the workspace's Jobs whose agent and trigger set none. */
export async function setJobLimit(tx: Tx, at: Setter, cents: number): Promise<Change> {
  // The budget time zone's lock, exclusive, before anything is read or written: no top-up, answer or call reads the limits while this changes them.
  await lockedZone(tx, at.workspaceId, true);
  const before = (await limitsOf(tx, at.workspaceId)).jobLimitCents;
  await putLimit(tx, at, { kind: "jobLimit", scope: "workspace", period: null, cents });
  return changed(tx, at, { setting: "jobLimit", before, after: cents });
}

/** The workspace's agent `agentId`, whose limits `at.by` sets. */
async function limitedAgent(tx: Tx, at: Setter, agentId: string) {
  const [agent] = await tx
    .select({ id: agents.id, name: recordedAgentNameSql })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, at.workspaceId)))
    // Shared-locked until the write commits, as a trigger is: a deletion of the agent waits for it, or this waits for the deletion.
    .for("share");
  if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  // Then the budget time zone's lock, exclusive, before anything is read or written: its entity's row first, then the zone, then spending
  // rows, the order every spending path takes them (`reservations.ts`). No top-up, answer or call reads the limits while this changes them.
  await lockedZone(tx, at.workspaceId, true);
  return agent;
}

/**
 * Takes an agent's or a trigger's own `kind` limit back: no budget, or the limit per Job it inherits.
 * A deleted trigger's kept budget (`ends_at`) is never a live trigger's, so it is left to its reset.
 */
async function dropOwnLimit(tx: Tx, at: Setter, kind: "budget" | "jobLimit", own: { agentId: string } | { triggerId: string }) {
  await tx
    .delete(spendingLimits)
    .where(
      and(
        eq(spendingLimits.workspaceId, at.workspaceId),
        eq(spendingLimits.kind, kind),
        "agentId" in own
          ? and(eq(spendingLimits.scope, "agent"), eq(spendingLimits.agentId, own.agentId))
          : and(eq(spendingLimits.scope, "trigger"), eq(spendingLimits.triggerId, own.triggerId), isNull(spendingLimits.endsAt)),
      ),
    );
}

/** An agent's budget, per day or per month; `budget` null: none, an agent's default. */
export async function setAgentBudget(tx: Tx, at: Setter, agentId: string, budget: Budget | null): Promise<Change> {
  const agent = await limitedAgent(tx, at, agentId);
  const before = (await agentLimitsOf(tx, at.workspaceId, agent.id)).budget;
  if (budget) await putLimit(tx, at, { kind: "budget", scope: "agent", agentId: agent.id, period: budget.period, cents: budget.cents });
  else await dropOwnLimit(tx, at, "budget", { agentId: agent.id });
  return changed(tx, at, { setting: "agentBudget", agentId: agent.id, agentName: agent.name, before, after: budget });
}

/** An agent's own limit per Job, for its Jobs and the workflow steps naming it; `cents` null: the workspace's. */
export async function setAgentJobLimit(tx: Tx, at: Setter, agentId: string, cents: number | null): Promise<Change> {
  const agent = await limitedAgent(tx, at, agentId);
  const before = (await agentLimitsOf(tx, at.workspaceId, agent.id)).jobLimitCents;
  if (cents !== null) await putLimit(tx, at, { kind: "jobLimit", scope: "agent", agentId: agent.id, period: null, cents });
  else await dropOwnLimit(tx, at, "jobLimit", { agentId: agent.id });
  return changed(tx, at, { setting: "agentJobLimit", agentId: agent.id, agentName: agent.name, before, after: cents });
}

/**
 * The workspace's trigger `triggerId` whose limit `at.by` sets, shared-locked until the write commits
 * so a deletion that would keep its limits waits for it. A new limit per Job on a Chat trigger is refused (`chatRefused`: a chat has none). One set while it
 * was a button can always be taken back.
 */
async function limitedTrigger(tx: Tx, at: Setter, triggerId: string, chatRefused: boolean) {
  const [trigger] = await tx
    .select({ id: triggers.id, name: recordedNameSql, config: triggers.config, agentId: agents.id })
    .from(triggers)
    .innerJoin(agents, eq(agents.id, triggers.agentId))
    .where(and(eq(triggers.id, triggerId), eq(agents.workspaceId, at.workspaceId)))
    .for("share", { of: triggers });
  if (!trigger) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  if (chatRefused && trigger.config.kind === "manual" && trigger.config.placement === "chat")
    throw new ORPCError("BAD_REQUEST", message("spending.chatTrigger"));
  // Then the budget time zone's lock, exclusive, before anything is read or written: its entity's row first, then the zone, then spending
  // rows, the order every spending path takes them (`reservations.ts`). No top-up, answer or call reads the limits while this changes them.
  await lockedZone(tx, at.workspaceId, true);
  return trigger;
}

/** A trigger's budget, per day or per month, holding its Jobs only; `budget` null: none, a trigger's default. */
export async function setTriggerBudget(tx: Tx, at: Setter, triggerId: string, budget: Budget | null): Promise<Change> {
  const trigger = await limitedTrigger(tx, at, triggerId, false);
  const before = (await triggerLimitsOf(tx, at.workspaceId, trigger.id, new Date())).budget;
  if (budget) await putLimit(tx, at, { kind: "budget", scope: "trigger", triggerId: trigger.id, period: budget.period, cents: budget.cents });
  else await dropOwnLimit(tx, at, "budget", { triggerId: trigger.id });
  return changed(tx, at, { setting: "triggerBudget", agentId: trigger.agentId, triggerId: trigger.id, triggerName: trigger.name, before, after: budget });
}

/** A trigger's own limit per Job, for its Jobs; `cents` null: its agent's, else the workspace's. */
export async function setTriggerJobLimit(tx: Tx, at: Setter, triggerId: string, cents: number | null): Promise<Change> {
  const trigger = await limitedTrigger(tx, at, triggerId, cents !== null);
  const before = (await triggerLimitsOf(tx, at.workspaceId, trigger.id, new Date())).jobLimitCents;
  if (cents !== null) await putLimit(tx, at, { kind: "jobLimit", scope: "trigger", triggerId: trigger.id, period: null, cents });
  else await dropOwnLimit(tx, at, "jobLimit", { triggerId: trigger.id });
  return changed(tx, at, { setting: "triggerJobLimit", agentId: trigger.agentId, triggerId: trigger.id, triggerName: trigger.name, before, after: cents });
}

/** `zone` as the browser names it: a place's zone ("Europe/Paris") or UTC, as the Audit keeps it. Null for an offset, an abbreviation ("CET") or one it doesn't know. */
export function namedZone(zone: string): string | null {
  if (!knownTimezone(zone)) return null;
  const named = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  return named === "UTC" || /^[A-Za-z][^/]*\//.test(named) ? named : null;
}

/**
 * `zone` as the database and the browser both name it, or null for one either doesn't know or an
 * offset ("+01:00"), which isn't a place's time.
 */
export async function budgetZone(db: Db, zone: string, now: Date): Promise<string | null> {
  const named = namedZone(zone);
  if (named === null) return null;
  // Every period is cut in the database, which must know it too.
  return periodOf(db, "month", named, now).then(
    () => named,
    () => null,
  );
}

/**
 * Joins to `ended`, a period's row, its subject's row among `current`: its spend, its top-up, the calls under way that
 * reserve on it and its Inbox items. `current`'s reach is the one kept, so the joined period is told reached if it is;
 * `ended`'s own item closes at its reset, so one top-up answers the joined period.
 */
async function joinCurrent(tx: Tx, ended: typeof spending.$inferSelect, current: SQL | undefined) {
  const [row] = await tx
    .select()
    .from(spending)
    .where(
      and(
        current,
        eq(spending.scope, ended.scope),
        ended.agentId ? eq(spending.agentId, ended.agentId) : isNull(spending.agentId),
        ended.triggerId ? eq(spending.triggerId, ended.triggerId) : isNull(spending.triggerId),
      ),
    )
    .for("update");
  if (!row) return;
  // Imported at use: `items.ts` reads this module.
  const { closeEnded } = await import("./items.ts");
  await closeEnded(tx, ended.workspaceId, ended.id, ended.periodEnd!);
  await tx.update(spendingReservations).set({ spendingId: ended.id }).where(eq(spendingReservations.spendingId, row.id));
  await tx.update(questions).set({ spendingId: ended.id }).where(eq(questions.spendingId, row.id));
  await tx.delete(spending).where(eq(spending.id, row.id));
  await tx
    .update(spending)
    .set({
      settledMicros: ended.settledMicros + row.settledMicros,
      topUpCents: ended.topUpCents + row.topUpCents,
      toppedUpBy: row.toppedUpBy ?? ended.toppedUpBy,
      reachedAt: row.reachedAt,
    })
    .where(eq(spending.id, ended.id));
}

/**
 * The budget time zone, a zone `budgetZone` gave. The month going now keeps its spend and ends at
 * the new zone's next reset: its row moves to the new zone's month, so the ledger's next call counts
 * in that same row, which a call recorded meanwhile waits for (`lockedZone`): the workspace's month,
 * and each agent's and trigger's day and month.
 */
export async function setTimeZone(tx: Tx, at: Setter, zone: string, now: Date): Promise<Change> {
  const before = await lockedZone(tx, at.workspaceId, true);
  await tx
    .insert(workspaceSettings)
    .values({ workspaceId: at.workspaceId, budgetTimeZone: zone })
    .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: { budgetTimeZone: zone } });
  // The current month's rows (the workspace's, and each agent's and trigger's), then their current days.
  for (const period of ["month", "day"] as const) {
    const p = await periodOf(tx, period, zone, now);
    const kind = and(
      eq(spending.workspaceId, at.workspaceId),
      period === "month" ? or(and(eq(spending.scope, "workspace"), isNull(spending.period)), eq(spending.period, "month")) : eq(spending.period, "day"),
    );
    const current = and(kind, lte(spending.periodStart, now), gt(spending.periodEnd, now));
    // In the hour after a period a clock change cut short, the new zone's may start when that one did: it goes on in that one's row.
    const ended = await tx
      .select()
      .from(spending)
      .where(and(kind, eq(spending.periodStart, p.start), lte(spending.periodEnd, now)))
      .for("update");
    for (const row of ended) await joinCurrent(tx, row, current);
    await tx
      .update(spending)
      .set({ periodStart: p.start, periodEnd: p.end })
      .where(
        or(
          current,
          inArray(
            spending.id,
            ended.map((row) => row.id),
          ),
        ),
      );
    // A deleted trigger's budget ends with its period, moved the same way.
    await tx
      .update(spendingLimits)
      .set({ endsAt: p.end })
      .where(and(eq(spendingLimits.workspaceId, at.workspaceId), eq(spendingLimits.period, period), gt(spendingLimits.endsAt, now)));
  }
  return changed(tx, at, { setting: "timeZone", before, after: zone });
}

/** A cloud harness of the workspace, or none. */
export async function cloudHarness(db: Db | Tx, workspaceId: string, id: string) {
  const [row] = await db
    .select({ id: harnesses.id, kind: harnesses.kind })
    .from(harnesses)
    .where(and(eq(harnesses.id, id), eq(harnesses.workspaceId, workspaceId), eq(harnesses.type, "cloud")));
  return row ? { id: row.id, kind: row.kind as CloudKind } : null;
}

/** The price `model` has on `harnessId` as a manager set it, or null for the list price. */
async function setPriceOf(tx: Db | Tx, harnessId: string, model: string): Promise<ModelPrice> {
  const [row] = await tx
    .select()
    .from(modelPrices)
    .where(and(eq(modelPrices.harnessId, harnessId), eq(modelPrices.model, model)));
  if (!row) return null;
  if (row.free) return { free: true };
  return { input: row.inputMicros!, output: row.outputMicros!, cacheRead: row.cacheReadMicros!, cacheWrite: row.cacheWriteMicros! };
}

/**
 * A model's price on a cloud harness, for the calls recorded from now: its four rates, `free` (an
 * endpoint that doesn't charge, only an OpenAI-compatible one, which the caller checks), or null to
 * take the list price back. Recorded calls keep the price they had. It holds while the harness
 * keeps its provider and address (`harnesses.update` drops it otherwise).
 */
export async function setPrice(tx: Tx, at: Setter, harnessId: string, model: string, price: ModelPrice): Promise<Change> {
  const before = await setPriceOf(tx, harnessId, model);
  if (price === null) await tx.delete(modelPrices).where(and(eq(modelPrices.harnessId, harnessId), eq(modelPrices.model, model)));
  else {
    const rates =
      "free" in price
        ? { free: true, inputMicros: null, outputMicros: null, cacheReadMicros: null, cacheWriteMicros: null }
        : { free: false, inputMicros: price.input, outputMicros: price.output, cacheReadMicros: price.cacheRead, cacheWriteMicros: price.cacheWrite };
    await tx
      .insert(modelPrices)
      .values({ harnessId, model, ...rates, setBy: at.by })
      .onConflictDoUpdate({ target: [modelPrices.harnessId, modelPrices.model], set: { ...rates, setBy: at.by } });
  }
  return changed(tx, at, { setting: "price", harnessId, model, before, after: price });
}

/** Writes a manager's limit on a window of a live runner's own login for a CLI: a share, or null to remove it. */
export async function setRunnerPlanLimit(
  tx: Tx,
  at: Setter,
  { runnerId, harness, window, percent }: { runnerId: string; harness: "claude-code" | "codex"; window: string; percent: number | null },
): Promise<Change> {
  const [runner] = await tx
    .select({ name: runners.name, caps: runners.planCaps })
    .from(runners)
    .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, at.workspaceId), isNull(runners.revokedAt)))
    .for("no key update");
  if (!runner) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  const { [window]: before = null, ...others } = runner.caps[harness] ?? {};
  const caps = percent === null ? others : { ...others, [window]: percent };
  await tx
    .update(runners)
    .set({ planCaps: { ...runner.caps, [harness]: caps } })
    .where(eq(runners.id, runnerId));
  return changed(tx, at, { setting: "runnerPlanLimit", runnerId, runnerName: runner.name, harness, window, before, after: percent });
}

/** A person's limit on one window (`windowKey`) of their own subscriptions of one CLI, named by an enrollment of theirs: a share, 1 to 99, or null to remove it. */
export type PlanLimit = { enrollmentId: string; window: string; percent: number | null };

/**
 * Writes `limit` for `at.by` on the CLI of their own live enrollment; false, and nothing written, for any other enrollment.
 * Unlike the settings above, it is its person's and not the workspace's, and so is its Audit row (`audit/list.ts` `ownRows`).
 */
export async function setPlanLimit(tx: Tx, at: Setter, { enrollmentId, window, percent }: PlanLimit): Promise<boolean> {
  const e = await liveEnrollment(tx, enrollmentId);
  if (!e || e.workspaceId !== at.workspaceId || e.userId !== at.by) return false;
  const caps = percent === null ? {} : { [window]: percent };
  await tx
    .insert(subscriptionPlanCaps)
    .values({ workspaceId: e.workspaceId, userId: e.userId, harness: e.harness, caps })
    .onConflictDoUpdate({
      target: [subscriptionPlanCaps.workspaceId, subscriptionPlanCaps.userId, subscriptionPlanCaps.harness],
      // In one statement, on the stored windows: another window set meanwhile stays.
      set: { caps: sql`(${subscriptionPlanCaps.caps} - ${window}::text) || excluded.caps`, updatedAt: new Date() },
    });
  await recordAudit(tx, {
    workspaceId: at.workspaceId,
    ownerId: at.by,
    actor: { type: "user", userId: at.by },
    action: "budget.set",
    resource: { type: "budget" },
    details: { setting: "plan-limit", harnessKind: e.harness, window, percent: percent ?? undefined },
  });
  return true;
}

/**
 * Each cloud harness of the workspace with its models' prices: the harness's model, those its
 * agents pick, and those priced. Of the agents that aren't `open` to who reads, only the models with no list price, for who `prices` them. A model nobody priced counts at the dearest rates (`notSet`), and comes first.
 */
export async function harnessPrices(db: Db | Tx, workspaceId: string, open: SQL, prices: boolean) {
  const cloud = await db
    .select({ id: harnesses.id, name: harnesses.name, kind: harnesses.kind, model: harnesses.model })
    .from(harnesses)
    .where(and(eq(harnesses.workspaceId, workspaceId), eq(harnesses.type, "cloud")))
    .orderBy(asc(harnesses.createdAt), asc(harnesses.id));
  const ids = cloud.map((h) => h.id);
  const picked = ids.length
    ? await db
        .select({ harnessId: agents.harnessId, model: agents.model, open: sql<boolean>`(${open}) is true` })
        .from(agents)
        .where(and(inArray(agents.harnessId, ids), isNotNull(agents.model)))
    : [];
  const set = ids.length ? await db.select().from(modelPrices).where(inArray(modelPrices.harnessId, ids)) : [];
  return cloud.map((h) => {
    const kind = h.kind as CloudKind;
    const models = new Set([
      h.model,
      ...picked.filter((p) => p.harnessId === h.id && (p.open || (prices && listPrice(kind, p.model!).notSet))).map((p) => p.model),
      ...set.filter((s) => s.harnessId === h.id).map((s) => s.model),
    ]);
    return {
      id: h.id,
      name: h.name,
      kind,
      models: [...models]
        .filter((m): m is string => !!m)
        .map((model) => {
          const row = set.find((s) => s.harnessId === h.id && s.model === model);
          if (row?.free) return { model, rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, set: true, free: true, notSet: false };
          if (row)
            return {
              model,
              rates: { input: row.inputMicros!, output: row.outputMicros!, cacheRead: row.cacheReadMicros!, cacheWrite: row.cacheWriteMicros! },
              set: true,
              free: false,
              notSet: false,
            };
          const list = listPrice(kind, model);
          return { model, rates: list.rates, set: false, free: false, notSet: !!list.notSet };
        })
        .sort((a, b) => Number(b.notSet) - Number(a.notSet) || a.model.localeCompare(b.model)),
    };
  });
}
