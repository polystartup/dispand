import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { BUDGET_PERIODS } from "../db/schema.ts";
import { CloudFields } from "../harnesses/model.ts";
import { message } from "../messages/index.ts";
import { type Admitted, type InitialContext, managerProcedure, memberProcedure, notJob } from "../rpc/context.ts";
import type { Tx } from "../db/client.ts";
import { readableRun } from "../workspace/access.ts";
import { jobsPast } from "./past.ts";
import { jobSpending } from "./job.ts";
import { monthReads } from "./reads.ts";
import { agentSpending } from "./rows.ts";
import {
  budgetZone,
  type Change,
  cloudHarness,
  harnessPrices,
  setAgentBudget,
  setAgentJobLimit,
  setJobLimit as writeJobLimit,
  setPrice as writePrice,
  setStemBudget,
  setTimeZone as writeTimeZone,
  setWorkspaceBudget,
  type Setter,
  workspaceSpending,
} from "./settings.ts";

// Settings › Spending: members read what the workspace may spend; only a person who manages it
// changes it, from their own session. Every write refuses a Job (`notJob`), whoever it acts for, and
// releases what a budget held once it commits (`Engine.budgetChanged`).

/** An amount in cents: up to a million dollars. */
const Cents = z.number().int().min(0).max(100_000_000);
/** A rate in millionths of a dollar per million tokens: up to a million dollars. */
const Rate = z.number().int().min(0).max(1_000_000_000_000);

const now = (context: InitialContext) => (context.now ?? (() => new Date()))();

/** The person reading, and the runs they may read: another person's workflow runs and Assistant are theirs alone. */
const reader = (context: InitialContext & Admitted) => ({
  id: context.actorId,
  readable: readableRun({ db: context.db, job: context.job, ownerId: context.actorId }),
});

/** Runs `write` in a transaction, then lets go on what the budgets no longer hold. */
async function changing(context: InitialContext & Admitted, write: (tx: Tx, at: Setter) => Promise<Change>) {
  const at = { workspaceId: context.access.workspaceId, by: context.actorId };
  const release = await context.db.transaction(async (tx) => {
    const change = await write(tx, at);
    // Why held work goes on, for its `budget.resumed`: a budget removed, else raised (or another limit changed).
    const removed = (change.setting === "budget" || change.setting === "agentBudget") && change.after === null;
    return context.engine.budgetChanged(tx, at.workspaceId, removed ? "removal" : "raise");
  });
  await release();
}

/** The workspace's limits and its month, as members read them. */
const workspace = memberProcedure.handler(({ context }) => workspaceSpending(context.db, context.access.workspaceId, now(context)));

/** This month by agent, Stem, harness and model, and every budget and limit per Job, under the visibility rule (`reads.ts`). */
const month = memberProcedure.handler(({ context }) => monthReads(context.db, context.access.workspaceId, reader(context), now(context)));

/** One agent's limits, for its page: another person's Stem isn't found (`rows.ts`). */
const agent = memberProcedure.input(z.object({ agentId: z.string() })).handler(async ({ input, context }) => {
  const read = await agentSpending(context.db, context.access.workspaceId, reader(context), input.agentId, now(context));
  if (!read) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
  return read;
});

/** What one Job spent, by kind and by step, its limit per Job and what holds it now (`job.ts`): only a run the reader may open. */
const job = memberProcedure.input(z.object({ runId: z.string() })).handler(async ({ input, context }) => {
  const cost = await jobSpending(context.db, context.access.workspaceId, input.runId, reader(context), now(context));
  if (!cost) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
  return cost;
});

/** Its cloud harnesses' models with their prices. */
const prices = memberProcedure.handler(({ context }) => harnessPrices(context.db, context.access.workspaceId, context.actorId));

/**
 * The workspace's monthly budget (null: none); Stem's budget for each person, per day or per month,
 * which is never none; or an agent's budget, per day or per month (null: none).
 */
const setBudget = managerProcedure
  .use(notJob)
  .input(
    z.discriminatedUnion("scope", [
      z.object({ scope: z.literal("workspace"), cents: Cents.nullable() }),
      z.object({ scope: z.literal("stem"), period: z.enum(BUDGET_PERIODS), cents: Cents }),
      z.object({ scope: z.literal("agent"), agentId: z.string(), budget: z.object({ period: z.enum(BUDGET_PERIODS), cents: Cents }).nullable() }),
    ]),
  )
  .handler(({ input, context }) =>
    changing(context, (tx, at) =>
      input.scope === "workspace"
        ? setWorkspaceBudget(tx, at, input.cents)
        : input.scope === "stem"
          ? setStemBudget(tx, at, { cents: input.cents, period: input.period })
          : setAgentBudget(tx, at, input.agentId, input.budget),
    ),
  );

/** The workspace's limit per Job, for the Jobs whose agent and trigger set none; or an agent's own (null: the workspace's). */
const setJobLimit = managerProcedure
  .use(notJob)
  .input(
    z.discriminatedUnion("scope", [
      z.object({ scope: z.literal("workspace"), cents: Cents }),
      z.object({ scope: z.literal("agent"), agentId: z.string(), cents: Cents.nullable() }),
    ]),
  )
  .handler(({ input, context }) =>
    changing(context, (tx, at) => (input.scope === "workspace" ? writeJobLimit(tx, at, input.cents) : setAgentJobLimit(tx, at, input.agentId, input.cents))),
  );

/**
 * How many running Jobs have spent `cents` or more under a limit per Job's subject: the ones that
 * lowering it to `cents` holds at their next model call, for the form to say before it saves. Only
 * among the runs the reader may read: another person's workflow runs and Assistant are theirs alone.
 */
const pastJobLimit = memberProcedure
  .input(
    z.object({
      subject: z.discriminatedUnion("scope", [z.object({ scope: z.literal("workspace") }), z.object({ scope: z.literal("agent"), agentId: z.string() })]),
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
const setTimeZone = managerProcedure
  .use(notJob)
  .input(z.object({ timeZone: z.string().max(64) }))
  .handler(async ({ input, context }) => {
    const at = now(context);
    const zone = await budgetZone(context.db, input.timeZone, at);
    if (!zone) throw new ORPCError("BAD_REQUEST", message("workflows.schedule.unknownTimezone"));
    await changing(context, (tx, setter) => writeTimeZone(tx, setter, zone, at));
  });

/**
 * A model's prices on a cloud harness: its four rates, "this endpoint doesn't charge" (on an
 * OpenAI-compatible harness only), or null to take the list price back. For the calls recorded from now.
 */
const setPrice = managerProcedure
  .use(notJob)
  .input(
    z.object({
      harnessId: z.string(),
      model: CloudFields.shape.model,
      price: z.union([z.object({ free: z.literal(true) }), z.object({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate }), z.null()]),
    }),
  )
  .handler(async ({ input, context }) => {
    const harness = await cloudHarness(context.db, context.access.workspaceId, input.harnessId);
    if (!harness) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
    if (input.price && "free" in input.price && harness.kind !== "openai-compatible") throw new ORPCError("BAD_REQUEST", message("harness.cloud.free"));
    await changing(context, (tx, at) => writePrice(tx, at, harness.id, input.model, input.price));
  });

export const spending = { workspace, month, job, agent, prices, pastJobLimit, setBudget, setJobLimit, setTimeZone, setPrice };
