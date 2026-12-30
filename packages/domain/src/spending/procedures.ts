import { restricted } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import { z } from "zod";
import { agents, BUDGET_PERIODS, runs, spendingCalls, spendingLimits, stepRuns, triggers } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { CloudFields } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import { type Admitted, allowed, type InitialContext, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import type { Db, Tx } from "../db/client.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { readableRun, stillReadable } from "../workspace/access.ts";
import { automationsWait } from "../workspace/automations.ts";
import { type HeldBy, heldByMark } from "./audit.ts";
import { jobsPast } from "./past.ts";
import { alreadyAnswered, claimDecided, topUp as topUpBudget } from "./items.ts";
import { reconcileJobLimits } from "./job-items.ts";
import { jobSpending } from "./job.ts";
import { monthReads } from "./reads.ts";
import { dropWaiting, MAX_IDS, stillHeld, stoppable, type WhatWaits, whatWaits } from "./waits.ts";
import { add, agentSpending, ofHiddenAgent, settersOf, triggerSpending } from "./rows.ts";
import { myUsage, PeriodSubject, periodTotals, subscriptionShares, UsageRange, workspaceUsage } from "./usage.ts";
import {
  budgetZone,
  type Change,
  cloudHarness,
  harnessPrices,
  setAgentBudget,
  setAgentJobLimit,
  setJobLimit as putJobLimit,
  setPlanLimit as putPlanLimit,
  setPrice as putPrice,
  setRunnerPlanLimit,
  setTimeZone as putTimeZone,
  setTriggerBudget,
  setTriggerJobLimit,
  setWorkspaceBudget,
  type Setter,
  workspaceSpending,
} from "./settings.ts";
import { CLOSED_NAMES, closedAgentName, closedName, closedTriggers, openAgent, openTrigger, privateAgents, triggerReader } from "../triggers/access.ts";
import { opensWorkflow } from "../workflows/names.ts";

// Settings › Spending: members read what the workspace may spend; only a person who manages it
// changes it, from their own session. Every write refuses a Job (`notJob`), whoever it acts for, and
// releases what a budget held once it commits (`Engine.budgetChanged`). The one other writer is an
// agent applying an item such a person approved (`platform/spending-proposals.ts`), through the same
// functions. A person's limit on their own subscription (`setPlanLimit`) isn't the workspace's: only
// its subscriber sets it, manager or not, or approves an agent's item of it (`platform/plan-limit.ts`), no budget
// changes with it, and what it no longer holds goes on at once.

/** An amount in cents: up to a million dollars. */
export const Cents = z.number().int().min(0).max(100_000_000);
/** A rate in millionths of a dollar per million tokens: up to a million dollars. */
const Rate = z.number().int().min(0).max(1_000_000_000_000);

const counts = meter("spending");

const now = (context: Pick<InitialContext, "now">) => (context.now ?? (() => new Date()))();

/** The person reading, the runs they may read (another person's conversations are theirs alone), and the triggers they may open. */
const reader = (context: InitialContext & Admitted) => ({
  id: context.actorId,
  asJob: !!context.job,
  readable: readableRun({ db: context.db, job: context.job, ownerId: context.actorId }),
  open: openTrigger(triggerReader(context)),
  openFlow: opensWorkflow(triggerReader(context)),
});

/**
 * How the caller is told of private agents in what the workspace spends, which records call `PRIVATE_AGENT`: `told` keeps rows about agents and
 * their triggers, with their own private ones' names back, and leaves out another person's but for a person who manages the workspace, who
 * reads its cost alone; `hidden`: those the caller may not open. One deleted while private is told to who manages the workspace.
 */
async function privateAgentsIn(context: InitialContext & Admitted) {
  const manages = !context.job && (await allowed(context, "oversee"));
  const all = await privateAgents(triggerReader(context), context.access.workspaceId);
  const mine = new Map(all.flatMap((a) => (a.open ? [[a.id, a.name]] : [])));
  const hidden = new Set(all.flatMap((a) => (a.open ? [] : [a.id])));
  const told = <T extends object>(rows: T[]): T[] =>
    rows.flatMap((row) => {
      const { agentId, name, deleted } = row as { agentId?: string | null; name?: string; deleted?: boolean };
      if (!manages && ((agentId && hidden.has(agentId)) || (!("triggerId" in row) && deleted && closedAgentName(name)))) return [];
      const own = agentId ? mine.get(agentId) : undefined;
      return [own === undefined ? row : { ...row, ["triggerId" in row ? "agentName" : "name"]: own }];
    });
  /** Refuses an agent the caller isn't told of, as one that isn't there. */
  const known = ({ agentId }: { scope?: string; agentId?: string }) => {
    if (!manages && agentId !== undefined && hidden.has(agentId)) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  };
  return { manages, hidden, told, known };
}

/**
 * How the caller is told of private triggers in what the workspace spends, whose names records leave out (`recordedNameSql`):
 * `told` keeps rows about triggers, with their own private ones' names back, and leaves out another person's (`closed`)
 * but for a person who manages the workspace, who reads its cost alone.
 */
async function privateTriggers(context: InitialContext & Admitted) {
  const { db, access } = context;
  const manages = !context.job && (await allowed(context, "oversee"));
  const closed = manages ? new Set<string>() : await closedTriggers(triggerReader(context), access.workspaceId);
  // One deleted while private has only its record left, by its name; its Jobs say whose it was. Someone who manages the workspace still reads its budget.
  const theirs = new Set(
    context.job
      ? []
      : (
          await db
            .selectDistinct({ id: runs.jobTriggerId })
            .from(runs)
            .where(and(eq(runs.workspaceId, access.workspaceId), eq(runs.ownerId, context.actorId), inArray(runs.jobTriggerName, CLOSED_NAMES)))
        ).map((r) => r.id),
  );
  const gone = (row: { triggerId: string; name?: string; deleted?: boolean }) => !!row.deleted && closedName(row.name) && !theirs.has(row.triggerId);
  const mine = new Map(
    (
      await db
        .select({ id: triggers.id, name: triggers.name })
        .from(triggers)
        .innerJoin(agents, eq(agents.id, triggers.agentId))
        .where(and(eq(agents.workspaceId, access.workspaceId), restricted("trigger"), openTrigger(triggerReader(context))))
    ).map((t) => [t.id, t.name]),
  );
  const told = <T extends object>(rows: T[]): T[] =>
    rows.flatMap((row) => {
      const id = "triggerId" in row ? (row.triggerId as string) : undefined;
      if (id === undefined) return [row];
      const name = mine.get(id);
      return closed.has(id) || (!manages && gone(row as T & { triggerId: string })) ? [] : [name === undefined ? row : { ...row, name }];
    });
  /** Refuses a trigger the caller isn't told of, as one that isn't there. */
  const known = async ({ triggerId }: { scope?: string; triggerId?: string }) => {
    if (triggerId === undefined || manages) return;
    const refused = () => {
      throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
    };
    if (closed.has(triggerId)) refused();
    const [there] = await db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, triggerId));
    if (there || theirs.has(triggerId)) return;
    // Gone: what its calls, else its budget, kept says whether it was private.
    const [spent] = await db
      .select({ id: spendingCalls.id })
      .from(spendingCalls)
      .where(and(eq(spendingCalls.workspaceId, access.workspaceId), eq(spendingCalls.triggerId, triggerId), inArray(spendingCalls.triggerName, CLOSED_NAMES)))
      .limit(1);
    const [held] = await db
      .select({ id: spendingLimits.id })
      .from(spendingLimits)
      .where(and(eq(spendingLimits.workspaceId, access.workspaceId), eq(spendingLimits.triggerId, triggerId), inArray(spendingLimits.name, CLOSED_NAMES)));
    if (spent || held) refused();
  };
  return { closed, told, known, gone };
}

/**
 * Who changes a setting, and where: a person from their own session, or who approved the item an
 * agent applies. In the write's transaction, `first` runs before it (to lock what its checks read),
 * and `check` once it is made; either throws to undo it.
 */
export type Writer = Pick<InitialContext, "db" | "engine" | "now"> & {
  at: Setter;
  first?: (tx: Tx) => Promise<void>;
  check?: (tx: Tx, change: Change) => Promise<void>;
};

/** A person's own session. */
const person = (context: InitialContext & Admitted): Writer => ({ ...context, at: { workspaceId: context.access.workspaceId, by: context.actorId } });

/**
 * Runs `write` in a transaction, then lets go on what the budgets no longer hold, and counts the
 * change. The workspace's spending writes go one at a time, so each reads its "before" after the
 * last one committed: a proposed change checks it against what its approver read.
 */
async function changing(w: Writer, write: (tx: Tx, at: Setter) => Promise<Change>): Promise<Change> {
  let made: Change | undefined;
  const release = await w.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:spending-settings:${w.at.workspaceId}`}))`);
    await w.first?.(tx);
    const change = await write(tx, w.at);
    await w.check?.(tx, change);
    made = change;
    const at = w.at;
    // Set at or below what it spent: its pause is this person's decision, and opens no item.
    if (change.setting === "budget" && change.after) await claimDecided(tx, at.workspaceId, { scope: "workspace" }, change.after);
    if (change.setting === "agentBudget" && change.after) await claimDecided(tx, at.workspaceId, { scope: "agent", agentId: change.agentId }, change.after);
    if (change.setting === "triggerBudget" && change.after)
      await claimDecided(tx, at.workspaceId, { scope: "trigger", triggerId: change.triggerId, name: change.triggerName }, change.after);
    // Why held work goes on, for its `budget.resumed`: a budget or a runner's plan limit removed, else raised (or another limit changed).
    const removed =
      (change.setting === "budget" || change.setting === "agentBudget" || change.setting === "triggerBudget" || change.setting === "runnerPlanLimit") &&
      change.after === null;
    return w.engine.budgetChanged(tx, w.at.workspaceId, removed ? "removal" : "raise");
  });
  // Its items close first in the release, letting what they still hold be told reached again (`Engine.budgetChanged`).
  await release();
  // A change of time zone may have closed an ended period's item in its own transaction (`setTimeZone`).
  if (made!.setting === "timeZone") w.engine.questionChanged(w.at.workspaceId);
  // A limit per Job changed: the Jobs past it now sit on their source's Approval, and those it let go leave it.
  if (
    (made!.setting === "jobLimit" || made!.setting === "agentJobLimit" || made!.setting === "triggerJobLimit") &&
    (await reconcileJobLimits(w.db, w.at.workspaceId))
  )
    w.engine.questionChanged(w.at.workspaceId);
  counts.counter("dispand.spending.set", { description: "Spending settings people changed" }).add(1, { "dispand.spending.setting": made!.setting });
  emitLog("spending", "info", "spending setting changed", { "dispand.spending.setting": made!.setting });
  return made!;
}

/** The workspace's limits and its month, as members read them. */
const workspace = memberProcedure.handler(({ context }) => workspaceSpending(context.db, context.access.workspaceId, now(context)));

/** This month by agent, harness and model, and every budget and limit per Job (`reads.ts`). */
const month = memberProcedure.handler(async ({ context }) => {
  const read = await monthReads(context.db, context.access.workspaceId, { ...reader(context), hidden: ofHiddenAgent(triggerReader(context)) }, now(context));
  const { closed, told, gone } = await privateTriggers(context);
  const agentsIn = await privateAgentsIn(context);
  const untold = (t: Parameters<typeof gone>[0]) => closed.has(t.triggerId) || gone(t);
  return {
    ...read,
    // What a trigger they aren't told of spent is in the rest of its agent's work, and, once it is deleted, for everyone but whose it was. All that
    // a private agent of someone else's spent is one amount.
    byAgent: agentsIn.told(read.byAgent).map((a) => {
      const kept = (t: Parameters<typeof gone>[0]) => !untold(t) && !(a.agentId && agentsIn.hidden.has(a.agentId));
      return {
        ...a,
        triggers: told(a.triggers.filter(kept)),
        other: a.triggers.filter((t) => !kept(t)).reduce((sum, t) => add(sum, t.spend), a.other),
      };
    }),
    // Since when a budget holds someone's private agent, or its trigger, is its owner's to know.
    budgets: agentsIn
      .told(told(read.budgets))
      .map((b) =>
        (b.scope !== "workspace" && b.agentId && agentsIn.hidden.has(b.agentId)) || (b.scope === "trigger" && gone(b)) ? { ...b, reachedAt: null } : b,
      ),
    jobLimits: agentsIn.told(told(read.jobLimits)),
  };
});

/** One agent's limits, for its page (`rows.ts`). */
const agent = memberProcedure.input(z.object({ agentId: z.string() })).handler(async ({ input, context }) => {
  const agentsIn = await privateAgentsIn(context);
  agentsIn.known(input);
  const read = await agentSpending(context.db, context.access.workspaceId, reader(context), input.agentId, now(context));
  if (!read) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  const setBy = context.job ? null : await settersOf(context.db, context.access.workspaceId, context.actorId, input);
  const budget = read.budget && (agentsIn.hidden.has(input.agentId) ? { ...read.budget, reachedAt: null } : read.budget);
  return { ...read, budget, others: (await privateTriggers(context)).told(read.others), ...(setBy ? { setBy } : {}) };
});

/** One trigger's limits, for its sheet (`rows.ts`). */
const trigger = memberProcedure.input(z.object({ triggerId: z.string() })).handler(async ({ input, context }) => {
  await (await privateTriggers(context)).known(input);
  const read = await triggerSpending(context.db, context.access.workspaceId, reader(context), input.triggerId, now(context));
  if (!read) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  const setBy = context.job ? null : await settersOf(context.db, context.access.workspaceId, context.actorId, input);
  const { agentId, ...told } = read;
  const budget = told.budget && ((await privateAgentsIn(context)).hidden.has(agentId) ? { ...told.budget, reachedAt: null } : told.budget);
  return { ...told, budget, ...(setBy ? { setBy } : {}) };
});

/** What one Job spent, by kind and by step, its limit per Job and what holds it now (`job.ts`): only a run the reader may open. */
const job = memberProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) => {
  const at = { db: context.db, job: context.job, ownerId: context.actorId };
  const cost = await stillReadable(at, input.runId, () => jobSpending(context.db, context.access.workspaceId, input.runId, reader(context), now(context)));
  if (!cost) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
  return cost;
});

/** The caller's own subscriptions here, their windows and their use by day (`usage.ts`): a person's own only, never a Job's. */
const mine = memberProcedure
  .use(notJob)
  .input(UsageRange)
  .handler(({ input, context }) => myUsage(context.db, context.access, context.actorId, input, now(context)));

/** The workspace's use by day, harness, model and credential (`usage.ts`): amounts, never whose. */
const usage = memberProcedure
  .input(UsageRange)
  .handler(async ({ input, context }) =>
    workspaceUsage(
      context.db,
      context.access.workspaceId,
      { everyone: await readsEveryone(context), hidden: ofHiddenAgent(triggerReader(context)) },
      input,
      now(context),
    ),
  );

/** The workspace's subscription use as shares of its value, by person and enrollment (`usage.ts`): named to a manager. */
const shares = memberProcedure
  .input(UsageRange)
  .handler(async ({ input, context }) =>
    subscriptionShares(context.db, context.access, { userId: context.actorId, everyone: await readsEveryone(context) }, input, now(context)),
  );

/** A budget subject's current day and month, to preview a new budget or a change of period (`usage.ts`). */
const periodTotalsOf = memberProcedure.input(PeriodSubject).handler(async ({ input, context }) => {
  await (await privateTriggers(context)).known(input);
  (await privateAgentsIn(context)).known(input);
  return periodTotals(context.db, context.access.workspaceId, input, now(context));
});

/** Its cloud harnesses' models with their prices; one only someone's private agent picks, to who manages the workspace while it has no list price: they price it. */
const prices = memberProcedure.handler(async ({ context }) =>
  harnessPrices(context.db, context.access.workspaceId, openAgent(triggerReader(context)), !context.job && (await allowed(context, "budgets"))),
);

/** A budget per day or per month, or null: none. */
export const OwnBudget = z.object({ period: z.enum(BUDGET_PERIODS), cents: Cents }).nullable();

/**
 * The workspace's monthly budget (null: none), or an agent's or a trigger's budget, per day or per
 * month (null: none).
 */
export const BudgetInput = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace"), cents: Cents.nullable() }),
  z.object({ scope: z.literal("agent"), agentId: z.string(), budget: OwnBudget }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string(), budget: OwnBudget }),
]);

export function changeBudget(w: Writer, input: z.infer<typeof BudgetInput>): Promise<Change> {
  return changing(w, (tx, at) => {
    switch (input.scope) {
      case "workspace":
        return setWorkspaceBudget(tx, at, input.cents);
      case "agent":
        return setAgentBudget(tx, at, input.agentId, input.budget);
      case "trigger":
        return setTriggerBudget(tx, at, input.triggerId, input.budget);
    }
  });
}

const setBudget = permittedTo("budgets")
  .use(notJob)
  .input(BudgetInput)
  .handler(async ({ input, context }) => {
    await changeBudget(person(context), input);
  });

/**
 * The workspace's limit per Job, for the Jobs whose agent and trigger set none; or an agent's or a
 * trigger's own (null: inherited, the agent's else the workspace's).
 */
export const JobLimitInput = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace"), cents: Cents }),
  z.object({ scope: z.literal("agent"), agentId: z.string(), cents: Cents.nullable() }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string(), cents: Cents.nullable() }),
]);

export function changeJobLimit(w: Writer, input: z.infer<typeof JobLimitInput>): Promise<Change> {
  return changing(w, (tx, at) => {
    switch (input.scope) {
      case "workspace":
        return putJobLimit(tx, at, input.cents);
      case "agent":
        return setAgentJobLimit(tx, at, input.agentId, input.cents);
      case "trigger":
        return setTriggerJobLimit(tx, at, input.triggerId, input.cents);
    }
  });
}

const setJobLimit = permittedTo("budgets")
  .use(notJob)
  .input(JobLimitInput)
  .handler(async ({ input, context }) => {
    await changeJobLimit(person(context), input);
  });

/**
 * How many running Jobs have spent `cents` or more under a limit per Job's subject: the ones that
 * lowering it to `cents` holds at their next model call, for the form to say before it saves. Only
 * among the runs the reader may read.
 */
const pastJobLimit = memberProcedure
  .input(
    z.object({
      subject: z.discriminatedUnion("scope", [
        z.object({ scope: z.literal("workspace") }),
        z.object({ scope: z.literal("agent"), agentId: z.string() }),
        z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
      ]),
      cents: Cents,
    }),
  )
  .handler(async ({ input, context }) => {
    await (await privateTriggers(context)).known(input.subject);
    (await privateAgentsIn(context)).known(input.subject);
    return { jobs: await jobsPast(context.db, context.access.workspaceId, input.subject, input.cents, reader(context).readable) };
  });

/** The time zone its days and months are counted in: a named zone, never an offset. */
export const TimeZoneInput = z.object({ timeZone: z.string().max(64) });

export async function changeTimeZone(w: Writer, input: z.infer<typeof TimeZoneInput>, at: Date): Promise<Change> {
  const zone = await budgetZone(w.db, input.timeZone, at);
  if (!zone) throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
  return changing(w, (tx, setter) => putTimeZone(tx, setter, zone, at));
}

const setTimeZone = permittedTo("budgets")
  .use(notJob)
  .input(TimeZoneInput)
  .handler(async ({ input, context }) => {
    await changeTimeZone(person(context), input, now(context));
  });

/** A model's four rates, "this endpoint doesn't charge", or null: its list price. */
export const PriceOf = z.union([z.object({ free: z.literal(true) }), z.object({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate }), z.null()]);

/**
 * A model's prices on a cloud harness: its four rates, "this endpoint doesn't charge" (on an
 * OpenAI-compatible harness only), or null to take the list price back. For the calls recorded from now.
 */
export const PriceInput = z.object({ harnessId: z.string(), model: CloudFields.shape.model, price: PriceOf });

export async function changePrice(w: Writer, input: z.infer<typeof PriceInput>): Promise<Change> {
  const harness = await cloudHarness(w.db, w.at.workspaceId, input.harnessId);
  if (!harness) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
  if (input.price && "free" in input.price && harness.kind !== "openai-compatible") throw new ORPCError("BAD_REQUEST", message("harness.cloud.free"));
  return changing(w, (tx, at) => putPrice(tx, at, harness.id, input.model, input.price));
}

const setPrice = permittedTo("budgets")
  .use(notJob)
  .input(PriceInput)
  .handler(async ({ input, context }) => {
    await changePrice(person(context), input);
  });

/** A person's limit on a window of their own subscription: the window's key (`windowKey`), and a share, or null to remove it. */
export const PlanLimitInput = z.object({
  enrollmentId: z.string(),
  window: z.string().regex(/^[1-9]\d{0,5}(:[^\p{Cc}\p{Cs}]{1,100})?$/u),
  percent: z.int().min(1).max(99).nullable(),
});

/** A manager's limit on a window of a runner's own login for a CLI (`runners.setPlanLimit`): a share, or null to remove it. */
export const RunnerPlanLimitInput = z.object({
  runnerId: z.string(),
  harness: z.enum(["claude-code", "codex"]),
  // A refine, not the pattern: a model's provider may refuse a tool's schema with Unicode properties.
  window: z
    .string()
    .refine((window) => PlanLimitInput.shape.window.safeParse(window).success, "a window's length in minutes, with a model's name for one model's own"),
  percent: PlanLimitInput.shape.percent,
});

export const changeRunnerPlanLimit = (w: Writer, input: z.infer<typeof RunnerPlanLimitInput>): Promise<Change> =>
  changing(w, (tx, at) => setRunnerPlanLimit(tx, at, input));

/** Sets it as `at.by`, the subscriber: one same refusal for any other enrollment, so nobody learns whose it is. */
export async function changePlanLimit(db: Db | Tx, at: Setter, input: z.infer<typeof PlanLimitInput>): Promise<void> {
  const set = await db.transaction((tx) => putPlanLimit(tx, at, input));
  const result = set ? "ok" : "refused";
  counts.counter("dispand.plan_limit.set", { description: "Limits people set on their own subscriptions" }).add(1, { "dispand.result": result });
  emitLog("spending", "info", "plan limit set", { "dispand.result": result, ...(set ? { "dispand.enrollment.id": input.enrollmentId } : {}) });
  if (!set) throw new ORPCError("NOT_FOUND", message("runners.subscriptionNotFound"));
}

/** The caller's own subscription's: a member's, never a Job's, and nobody's on someone else's, a manager included. */
const setPlanLimit = memberProcedure
  .use(notJob)
  .input(PlanLimitInput)
  .handler(async ({ input, context }) => {
    const { workspaceId } = context.access;
    await changePlanLimit(context.db, { workspaceId, by: context.actorId }, input);
    await context.engine.releaseBudgets(workspaceId, input.percent === null ? "removal" : "raise");
  });

/** Whose budget, as "What waits" names it: the workspace's, an agent's or a trigger's. */
const WaitsSubject = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace") }),
  z.object({ scope: z.literal("agent"), agentId: z.string() }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
]);
/** At most this many ids an action names: what its confirmation counted (`MAX_IDS`, as the groups name them). */
const Ids = z.array(z.string()).max(MAX_IDS);

/** Whether the caller reads everyone's use by name: who sets budgets, never in a Job. */
const readsEveryone = async (context: InitialContext & Admitted) => !context.jobPlace && (await allowed(context, "budgets"));

/** The budget `subject` names, as the steps' marks name it: by its subject alone, whatever its period. A deleted trigger's budget outlives it. */
const heldByOf = (subject: z.infer<typeof WaitsSubject>): Exclude<HeldBy, { scope: "job" }> => ({
  scope: subject.scope,
  id: subject.scope === "agent" ? subject.agentId : subject.scope === "trigger" ? subject.triggerId : undefined,
  period: "month",
});

/**
 * What a reached budget holds now, in groups, as the reader may see it (`waits.ts`); or, for `automations`, what the
 * workspace's triggers and schedules have waiting, whatever holds it, with nothing to stop or drop.
 */
const waits = memberProcedure
  .input(z.object({ subject: z.discriminatedUnion("scope", [...WaitsSubject.options, z.object({ scope: z.literal("automations") })]) }))
  .handler(async ({ input, context }): Promise<WhatWaits> => {
    const { told, known } = await privateTriggers(context);
    if (input.subject.scope === "automations") {
      const waiting = await automationsWait(context.db, context.access.workspaceId, reader(context).open, reader(context).openFlow, now(context));
      // A schedule is named by its trigger's id (or its workflow's): told as a trigger's item is.
      const schedules = told(waiting.schedules.map((s) => ({ ...s, triggerId: s.id }))).map(({ id, name, since }) => ({ id, name, since }));
      return { started: null, triggers: [], workflowRuns: null, consults: null, otherJobs: 0, items: told(waiting.items), schedules };
    }
    await known(input.subject);
    (await privateAgentsIn(context)).known(input.subject);
    const waiting = await whatWaits(context.db, context.access.workspaceId, heldByOf(input.subject), {
      ...reader(context),
      manages: await allowed(context, "budgets"),
    });
    return { ...waiting, triggers: told(waiting.triggers), items: told(waiting.items) };
  });

/** `budget.stopped` about `by`'s budget, by `userId`: what it stopped or dropped. */
const stoppedRow = (workspaceId: string, by: Exclude<HeldBy, { scope: "job" }>, userId: string, details: { jobs: number } | { items: number }): AuditEntry => ({
  workspaceId,
  ownerId: userId,
  actor: { type: "user", userId },
  agentId: by.scope === "agent" ? by.id! : null,
  action: "budget.stopped",
  resource: { type: "budget" },
  details: { scope: by.scope, ...(by.scope === "trigger" ? { triggerId: by.id } : {}), ...details },
});

/**
 * Stops the Jobs the confirmation named that the budget still holds and the reader may stop now
 * (`stoppable`): checked again under their locks, in the stop's transaction, with its `budget.stopped`.
 * A member stops only their own; nobody stops another person's chat.
 */
const stopJobs = memberProcedure
  .use(notJob)
  .input(z.object({ subject: WaitsSubject, runIds: Ids }))
  .handler(async ({ input, context }) => {
    if (input.runIds.length === 0) return { jobs: 0 };
    const who = reader(context);
    const by = heldByOf(input.subject);
    const workspaceId = context.access.workspaceId;
    const manages = await allowed(context, "budgets");
    const { stopped, out } = await context.db.transaction(async (tx) => {
      // Only runs the reader may stop are locked, then checked again under the locks, and the hold read at use (`stillHeld`).
      const named = await stoppable(tx, workspaceId, by, { ...who, manages }, input.runIds);
      const done = await context.engine.stopRuns(tx, named, async (locked) =>
        stillHeld(tx, by, await stoppable(tx, workspaceId, by, { ...who, manages }, locked), now(context)),
      );
      if (done.stopped.length) await recordAudit(tx, stoppedRow(workspaceId, by, context.actorId, { jobs: done.stopped.length }));
      return done;
    });
    context.engine.settled(out);
    counts.counter("dispand.spending.stopped", { description: "Jobs a person stopped from what a budget holds" }).add(stopped.length);
    emitLog("spending", "info", "jobs stopped at a budget", { "dispand.spending.scope": by.scope, "dispand.jobs.count": stopped.length });
    return { jobs: stopped.length };
  });

/** Drops the waiting items the confirmation named that the budget still holds: they start no Job. A manager's only. */
const dropItems = permittedTo("budgets")
  .use(notJob)
  .input(z.object({ subject: WaitsSubject, pollItemIds: Ids, tableChangeIds: Ids }))
  .handler(async ({ input, context }) => {
    const by = heldByOf(input.subject);
    const workspaceId = context.access.workspaceId;
    const items = await context.db.transaction(async (tx) => {
      const n = await dropWaiting(tx, workspaceId, by, input, () => now(context));
      if (n) await recordAudit(tx, stoppedRow(workspaceId, by, context.actorId, { items: n }));
      return n;
    });
    counts.counter("dispand.spending.dropped", { description: "Waiting items a person dropped from what a budget holds" }).add(items);
    emitLog("spending", "info", "items dropped at a budget", { "dispand.spending.scope": by.scope, "dispand.items.count": items });
    return { items };
  });

/**
 * Lets the workspace's, an agent's or a trigger's budget spend `cents` more in its current period
 * only, then lets go on what it no longer holds (`spending/items.ts`); and says whether any of what
 * it held still waits, another limit holding it (`stillWaits`).
 */
const topUp = permittedTo("budgets")
  .use(notJob)
  .input(
    z
      .object({
        subject: z.discriminatedUnion("scope", [
          z.object({ scope: z.literal("workspace") }),
          z.object({ scope: z.literal("agent"), agentId: z.string() }),
          z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
        ]),
        cents: Cents.min(1),
      })
      // Always bound to what the manager saw: its item, only while it is open on this period; or the budget a form showed, only while it is still that.
      .and(z.union([z.object({ questionId: z.string() }), z.object({ seen: z.object({ period: z.enum(BUDGET_PERIODS), cents: Cents, end: z.date() }) })])),
  )
  .handler(async ({ input, context }) => {
    const at = { workspaceId: context.access.workspaceId, by: context.actorId };
    let held: string[] = [];
    const release = await context.db.transaction(async (tx) => {
      // A trigger's budget outlives its trigger's name: its row is found by id.
      const subject = input.subject.scope === "trigger" ? { ...input.subject, name: null } : input.subject;
      // The steps this budget holds now, to tell afterwards whether any still waits.
      const by: Exclude<HeldBy, { scope: "job" }> =
        subject.scope === "workspace"
          ? { scope: "workspace", period: "month" }
          : { scope: subject.scope, id: subject.scope === "agent" ? subject.agentId : subject.triggerId, period: "day" };
      held = (
        await tx
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .where(and(eq(runs.workspaceId, at.workspaceId), activeRun, heldByMark(by)))
          // Enough to tell whether its work still waits.
          .limit(MAX_IDS)
      ).map((r) => r.id);
      const of = "questionId" in input ? { questionId: input.questionId } : { seen: input.seen };
      const done = await topUpBudget(tx, at, subject, { cents: input.cents, ...of }, () => now(context));
      if (done === "noBudget") throw new ORPCError("BAD_REQUEST", message("inbox.budget.noBudget"));
      if (done === "notPending" && "questionId" in input) throw await alreadyAnswered(tx, at.workspaceId, input.questionId, at.by);
      if (done === "changed") throw new ORPCError("CONFLICT", message("inbox.budget.changed"));
      return context.engine.budgetChanged(tx, at.workspaceId, "top-up");
    });
    // Its item closed with it: the streams count again, even when what follows fails.
    try {
      await release();
    } finally {
      context.engine.questionChanged(at.workspaceId);
    }
    // Whether any of what it held still waits, another limit holding it (counted, never named).
    const [waits] = held.length
      ? await context.db
          .select({ id: stepRuns.id })
          .from(stepRuns)
          .innerJoin(runs, eq(runs.id, stepRuns.runId))
          .where(and(inArray(stepRuns.id, held), activeRun, sql`${stepRuns.pendingAction}->>'paused' in ('budget', 'jobLimit')`))
          .limit(1)
      : [];
    return { stillWaits: !!waits };
  });

export const spending = {
  workspace,
  month,
  job,
  agent,
  trigger,
  waits,
  mine,
  usage,
  shares,
  periodTotals: periodTotalsOf,
  stopJobs,
  dropItems,
  prices,
  pastJobLimit,
  setBudget,
  setJobLimit,
  setTimeZone,
  setPrice,
  setPlanLimit,
  topUp,
};
