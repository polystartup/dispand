import { ORPCError } from "@orpc/server";
import { and, eq, inArray, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, BUDGET_PERIODS, triggers } from "../db/schema.ts";
import { CloudFields } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, isTheirStem, managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import type { Tx } from "../db/client.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";
import { jobsPast } from "./past.ts";
import { claimDecided, topUp as topUpBudget } from "./items.ts";
import { jobSpending } from "./job.ts";
import { monthReads } from "./reads.ts";
import { NOTHING_WAITS, whatWaits } from "./waits.ts";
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
// releases what a budget held once it commits (`Engine.budgetChanged`). The one other writer is a
// person's Stem applying an item they approved (`platform/stem-spending.ts`), through the same
// functions.

/** An amount in cents: up to a million dollars. */
export const Cents = z.number().int().min(0).max(100_000_000);
/** A rate in millionths of a dollar per million tokens: up to a million dollars. */
const Rate = z.number().int().min(0).max(1_000_000_000_000);

const now = (context: InitialContext) => (context.now ?? (() => new Date()))();

const counts = meter("spending");

/** No person's id: whose Stem a Job reads as, when it isn't one. */
const NO_ONE = "";

/**
 * The person reading, and the runs they may read: another person's workflow runs and Assistant are
 * theirs alone. A Job reads as its person, but only their own Stem's Job is told their Stem apart:
 * the workspace reads any other agent's Job, so to it every Stem is another person's.
 */
async function reader(context: InitialContext & Admitted) {
  const readable = readableRun({ db: context.db, job: context.job, ownerId: context.actorId });
  if (!context.job) return { id: context.actorId, readable };
  return { id: (await isTheirStem(context.db, context.job.runId, context.actorId)) ? context.actorId : NO_ONE, readable };
}

/**
 * Who changes a setting, and where: a person from their own session, or their Stem as they approved
 * it (`at.via`). `check` runs in the write's transaction once it is made, and throws to undo it.
 */
export type Writer = Pick<InitialContext, "db" | "engine"> & { at: Setter; check?: (tx: Tx, change: Change) => Promise<void> };

/** A person's own session. */
const person = (context: InitialContext & Admitted): Writer => ({ ...context, at: { workspaceId: context.access.workspaceId, by: context.actorId } });

/**
 * Runs `write` in a transaction, then lets go on what the budgets no longer hold, and counts the
 * change. The workspace's spending writes go one at a time, so each reads its "before" after the
 * last one committed: a Stem's change checks it against what its person approved.
 */
async function changing(w: Writer, write: (tx: Tx, at: Setter) => Promise<Change>): Promise<Change> {
  let made: Change | undefined;
  const release = await w.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:spending-settings:${w.at.workspaceId}`}))`);
    const change = await write(tx, w.at);
    await w.check?.(tx, change);
    made = change;
    const at = w.at;
    // Set at or below what it spent: its pause is this person's decision, and opens no item.
    if (change.setting === "budget" && change.after) await claimDecided(tx, at.workspaceId, { scope: "workspace" }, change.after);
    if (change.setting === "agentBudget" && change.after) await claimDecided(tx, at.workspaceId, { scope: "agent", agentId: change.agentId }, change.after);
    if (change.setting === "triggerBudget" && change.after)
      await claimDecided(tx, at.workspaceId, { scope: "trigger", triggerId: change.triggerId, name: change.triggerName }, change.after);
    // Why held work goes on, for its `budget.resumed`: a budget removed, else raised (or another limit changed).
    const removed = (change.setting === "budget" || change.setting === "agentBudget" || change.setting === "triggerBudget") && change.after === null;
    return w.engine.budgetChanged(tx, w.at.workspaceId, removed ? "removal" : "raise");
  });
  await release();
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
  const cost = await jobSpending(context.db, context.access.workspaceId, input.runId, await reader(context), now(context));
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
 * among the runs the reader may read: another person's workflow runs and Assistant are theirs alone.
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

/**
 * What a reached budget holds now, in groups, as the reader may see it (`waits.ts`): the
 * workspace's, an agent's, a trigger's, or the reader's own Stem's. The marks name a budget by its
 * subject alone, whatever its period.
 */
const waits = memberProcedure
  .input(
    z.object({
      subject: z.discriminatedUnion("scope", [
        z.object({ scope: z.literal("workspace") }),
        z.object({ scope: z.literal("agent"), agentId: z.string() }),
        z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
        z.object({ scope: z.literal("stem") }),
      ]),
    }),
  )
  .handler(async ({ input, context }) => {
    const who = await reader(context);
    const { subject } = input;
    const workspaceId = context.access.workspaceId;
    // Another person's Stem, or its trigger, holds nothing to this reader, exactly as an id that names nothing: never told apart. A deleted trigger's budget outlives it.
    const privateStem = (agentIds: SQL) =>
      context.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(agentIds, eq(agents.workspaceId, workspaceId), isNotNull(agents.builtIn), ne(agents.ownerId, who.id)));
    const ofAgent =
      subject.scope === "agent"
        ? eq(agents.id, subject.agentId)
        : subject.scope === "trigger"
          ? inArray(agents.id, context.db.select({ id: triggers.agentId }).from(triggers).where(eq(triggers.id, subject.triggerId)))
          : null;
    if (ofAgent && (await privateStem(ofAgent)).length > 0) return NOTHING_WAITS;
    const id = subject.scope === "agent" ? subject.agentId : subject.scope === "trigger" ? subject.triggerId : subject.scope === "stem" ? who.id : undefined;
    return whatWaits(context.db, workspaceId, { scope: subject.scope, id, period: "month" }, who);
  });

/** Lets the workspace's, an agent's or a trigger's budget spend `cents` more in its current period only, then lets go on what it no longer holds (`spending/items.ts`). */
const topUp = managerProcedure
  .use(notJob)
  .input(
    z.object({
      subject: z.discriminatedUnion("scope", [
        z.object({ scope: z.literal("workspace") }),
        z.object({ scope: z.literal("agent"), agentId: z.string() }),
        z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
      ]),
      cents: Cents.min(1),
    }),
  )
  .handler(async ({ input, context }) => {
    const at = { workspaceId: context.access.workspaceId, by: context.actorId };
    const release = await context.db.transaction(async (tx) => {
      // A trigger's budget outlives its trigger's name: its row is found by id.
      const subject = input.subject.scope === "trigger" ? { ...input.subject, name: null } : input.subject;
      if (!(await topUpBudget(tx, at, subject, input.cents, now(context)))) throw new ORPCError("BAD_REQUEST", message("inbox.budget.noBudget"));
      return context.engine.budgetChanged(tx, at.workspaceId, "top-up");
    });
    await release();
    // Its item closed with it: the streams count again.
    context.engine.questionChanged(at.workspaceId);
  });

export const spending = { workspace, month, job, agent, trigger, waits, prices, pastJobLimit, setBudget, setJobLimit, setTimeZone, setPrice, topUp };
