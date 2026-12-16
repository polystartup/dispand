import { ORPCError } from "@orpc/server";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { type AuditEntry, recordAudit } from "../audit/record.ts";
import { z } from "zod";
import { agents, BUDGET_PERIODS, runs, stepRuns, triggers } from "../db/schema.ts";
import { activeRun } from "../engine/discovery.ts";
import { CloudFields } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import type { Tx } from "../db/client.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { privateViewer, readableRun, stillReadable } from "../workspace/access.ts";
import { type HeldBy, heldByMark } from "./audit.ts";
import { jobsPast } from "./past.ts";
import { claimDecided, rearmStems, topUp as topUpBudget } from "./items.ts";
import { reconcileJobLimits } from "./job-items.ts";
import { jobSpending } from "./job.ts";
import { monthReads } from "./reads.ts";
import { dropWaiting, MAX_IDS, NOTHING_WAITS, stillHeld, stoppable, whatWaits } from "./waits.ts";
import { agentSpending, triggerSpending } from "./rows.ts";
import {
  budgetZone,
  type Change,
  cloudHarness,
  harnessPrices,
  setAgentBudget,
  setAgentJobLimit,
  setJobLimit as putJobLimit,
  setPrice as putPrice,
  setStemBudget,
  setTimeZone as putTimeZone,
  setTriggerBudget,
  setTriggerJobLimit,
  setWorkspaceBudget,
  type Setter,
  workspaceSpending,
} from "./settings.ts";

// Settings › Spending: members read what the workspace may spend; only a person who manages it
// changes it, from their own session. Every write refuses a Job (`notJob`), whoever it acts for, and
// releases what a budget held once it commits (`Engine.budgetChanged`). The one other writer is an
// agent applying an item such a person approved (`platform/spending-proposals.ts`), through the same
// functions.

/** An amount in cents: up to a million dollars. */
export const Cents = z.number().int().min(0).max(100_000_000);
/** A rate in millionths of a dollar per million tokens: up to a million dollars. */
const Rate = z.number().int().min(0).max(1_000_000_000_000);

const counts = meter("spending");

const now = (context: Pick<InitialContext, "now">) => (context.now ?? (() => new Date()))();

/**
 * The person reading, and the runs they may read: another person's conversations and Assistant are
 * theirs alone. A Job reads as its person, but only their own Stem's Job is told their Stem apart:
 * the workspace reads any other agent's Job, so to it every Stem is another person's.
 */
async function reader(context: InitialContext & Admitted) {
  const at = { db: context.db, job: context.job, ownerId: context.actorId };
  return { id: await privateViewer(at), readable: readableRun(at) };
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
    // Raised (or another period kind): every person's Stem's period with room now may be told reached again.
    if (change.setting === "stemBudget" && (change.after.period !== change.before.period || change.after.cents > change.before.cents))
      await rearmStems(tx, at.workspaceId, change.after, now(w));
    // Why held work goes on, for its `budget.resumed`: a budget removed, else raised (or another limit changed).
    const removed = (change.setting === "budget" || change.setting === "agentBudget" || change.setting === "triggerBudget") && change.after === null;
    return w.engine.budgetChanged(tx, w.at.workspaceId, removed ? "removal" : "raise");
  });
  // Its items close first in the release, letting what they still hold be told reached again (`Engine.budgetChanged`).
  await release();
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

/** This month by agent, Stem, harness and model, and every budget and limit per Job, under the visibility rule (`reads.ts`). */
const month = memberProcedure.handler(async ({ context }) => monthReads(context.db, context.access.workspaceId, await reader(context), now(context)));

/** One agent's limits, for its page: another person's Stem isn't found (`rows.ts`). */
const agent = memberProcedure.input(z.object({ agentId: z.string() })).handler(async ({ input, context }) => {
  const read = await agentSpending(context.db, context.access.workspaceId, await reader(context), input.agentId, now(context));
  if (!read) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  return read;
});

/** One trigger's limits, for its sheet: another person's Stem's trigger isn't found (`rows.ts`). */
const trigger = memberProcedure.input(z.object({ triggerId: z.string() })).handler(async ({ input, context }) => {
  const read = await triggerSpending(context.db, context.access.workspaceId, await reader(context), input.triggerId, now(context));
  if (!read) throw new ORPCError("NOT_FOUND", message("triggers.notFound"));
  return read;
});

/** What one Job spent, by kind and by step, its limit per Job and what holds it now (`job.ts`): only a run the reader may open. */
const job = memberProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) => {
  const at = { db: context.db, job: context.job, ownerId: context.actorId };
  const cost = await stillReadable(at, input.runId, async () =>
    jobSpending(context.db, context.access.workspaceId, input.runId, await reader(context), now(context)),
  );
  if (!cost) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
  return cost;
});

/** Its cloud harnesses' models with their prices. */
const prices = memberProcedure.handler(({ context }) => harnessPrices(context.db, context.access.workspaceId, context.actorId));

/** A budget per day or per month, or null: none. */
export const OwnBudget = z.object({ period: z.enum(BUDGET_PERIODS), cents: Cents }).nullable();

/**
 * The workspace's monthly budget (null: none); Stem's budget for each person, per day or per month,
 * which is never none; or an agent's or a trigger's budget, per day or per month (null: none).
 */
export const BudgetInput = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace"), cents: Cents.nullable() }),
  z.object({ scope: z.literal("stem"), period: z.enum(BUDGET_PERIODS), cents: Cents }),
  z.object({ scope: z.literal("agent"), agentId: z.string(), budget: OwnBudget }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string(), budget: OwnBudget }),
]);

export function changeBudget(w: Writer, input: z.infer<typeof BudgetInput>): Promise<Change> {
  return changing(w, (tx, at) => {
    switch (input.scope) {
      case "workspace":
        return setWorkspaceBudget(tx, at, input.cents);
      case "stem":
        return setStemBudget(tx, at, { cents: input.cents, period: input.period });
      case "agent":
        return setAgentBudget(tx, at, input.agentId, input.budget);
      case "trigger":
        return setTriggerBudget(tx, at, input.triggerId, input.budget);
    }
  });
}

const setBudget = managerProcedure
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

const setJobLimit = managerProcedure
  .use(notJob)
  .input(JobLimitInput)
  .handler(async ({ input, context }) => {
    await changeJobLimit(person(context), input);
  });

/**
 * How many running Jobs have spent `cents` or more under a limit per Job's subject: the ones that
 * lowering it to `cents` holds at their next model call, for the form to say before it saves. Only
 * among the runs the reader may read: another person's conversations and Assistant are theirs alone.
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
  .handler(async ({ input, context }) => ({
    jobs: await jobsPast(
      context.db,
      context.access.workspaceId,
      input.subject,
      input.cents,
      readableRun({ db: context.db, job: context.job, ownerId: context.actorId }),
    ),
  }));

/** The time zone its days and months are counted in: a named zone, never an offset. */
export const TimeZoneInput = z.object({ timeZone: z.string().max(64) });

export async function changeTimeZone(w: Writer, input: z.infer<typeof TimeZoneInput>, at: Date): Promise<Change> {
  const zone = await budgetZone(w.db, input.timeZone, at);
  if (!zone) throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
  return changing(w, (tx, setter) => putTimeZone(tx, setter, zone, at));
}

const setTimeZone = managerProcedure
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

const setPrice = managerProcedure
  .use(notJob)
  .input(PriceInput)
  .handler(async ({ input, context }) => {
    await changePrice(person(context), input);
  });

/** Whose budget, as "What waits" names it: the workspace's, an agent's, a trigger's, or the reader's own Stem's. */
const WaitsSubject = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace") }),
  z.object({ scope: z.literal("agent"), agentId: z.string() }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
  z.object({ scope: z.literal("stem") }),
]);
/** At most this many ids an action names: what its confirmation counted (`MAX_IDS`, as the groups name them). */
const Ids = z.array(z.string()).max(MAX_IDS);

/**
 * The budget `subject` names, as the steps' marks name it (by its subject alone, whatever its
 * period), or none: another person's Stem, or its trigger, holds nothing to this reader, exactly as
 * an id that names nothing, so neither is ever told apart. A deleted trigger's budget outlives it.
 */
async function heldByOf(
  context: InitialContext & Admitted,
  readerId: string,
  subject: z.infer<typeof WaitsSubject>,
): Promise<Exclude<HeldBy, { scope: "job" }> | null> {
  const ofAgent =
    subject.scope === "agent"
      ? eq(agents.id, subject.agentId)
      : subject.scope === "trigger"
        ? inArray(agents.id, context.db.select({ id: triggers.agentId }).from(triggers).where(eq(triggers.id, subject.triggerId)))
        : null;
  if (ofAgent) {
    const [stem] = await context.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(ofAgent, eq(agents.workspaceId, context.access.workspaceId), isNotNull(agents.builtIn), ne(agents.ownerId, readerId)));
    if (stem) return null;
  }
  const id = subject.scope === "agent" ? subject.agentId : subject.scope === "trigger" ? subject.triggerId : subject.scope === "stem" ? readerId : undefined;
  return { scope: subject.scope, id, period: "month" };
}

/** What a reached budget holds now, in groups, as the reader may see it (`waits.ts`). */
const waits = memberProcedure.input(z.object({ subject: WaitsSubject })).handler(async ({ input, context }) => {
  const who = await reader(context);
  const by = await heldByOf(context, who.id, input.subject);
  const manages = context.access.role === "owner" || context.access.role === "manager";
  return by ? whatWaits(context.db, context.access.workspaceId, by, { ...who, manages }) : NOTHING_WAITS;
});

/** `budget.stopped` about `by`'s budget, by `userId`: what it stopped or dropped. A person's Stem's by the `stem` actor, naming no one. */
const stoppedRow = (workspaceId: string, by: Exclude<HeldBy, { scope: "job" }>, userId: string, details: { jobs: number } | { items: number }): AuditEntry => ({
  workspaceId,
  ownerId: by.scope === "stem" ? null : userId,
  actor: by.scope === "stem" ? { type: "stem" } : { type: "user", userId },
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
    const who = await reader(context);
    const by = await heldByOf(context, who.id, input.subject);
    if (!by || input.runIds.length === 0) return { jobs: 0 };
    const workspaceId = context.access.workspaceId;
    const manages = context.access.role === "owner" || context.access.role === "manager";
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
const dropItems = managerProcedure
  .use(notJob)
  .input(z.object({ subject: WaitsSubject, pollItemIds: Ids, tableChangeIds: Ids }))
  .handler(async ({ input, context }) => {
    const who = await reader(context);
    const by = await heldByOf(context, who.id, input.subject);
    if (!by) return { items: 0 };
    const workspaceId = context.access.workspaceId;
    const items = await context.db.transaction(async (tx) => {
      const n = await dropWaiting(tx, workspaceId, by, input, { readerId: who.id, now: () => now(context) });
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
const topUp = managerProcedure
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
      if (done === "notPending") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
      if (done === "changed") throw new ORPCError("CONFLICT", message("inbox.budget.changed"));
      return context.engine.budgetChanged(tx, at.workspaceId, "top-up");
    });
    await release();
    // Its item closed with it: the streams count again.
    context.engine.questionChanged(at.workspaceId);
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
  stopJobs,
  dropItems,
  prices,
  pastJobLimit,
  setBudget,
  setJobLimit,
  setTimeZone,
  setPrice,
  topUp,
};
