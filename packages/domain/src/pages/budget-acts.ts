import { everyone } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, harnesses, spendingLimits } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { canonical } from "../platform/canonical.ts";
import { endpointOf } from "../platform/spending-proposals.ts";
import type { SecretBox } from "../secrets.ts";
import type { Db, Tx } from "../db/client.ts";
import { type Budget, limitsOf } from "../spending/limits.ts";
import { harnessPrices } from "../spending/settings.ts";
import {
  BudgetInput,
  Cents,
  changeBudget,
  changeJobLimit,
  changePrice,
  changeTimeZone,
  JobLimitInput,
  OwnBudget,
  PriceInput,
  PriceOf,
  TimeZoneInput,
  type Writer,
} from "../spending/procedures.ts";
import type { Change } from "../spending/settings.ts";
import { can } from "../workspace/permissions.ts";
import type { ActPage, PageAct } from "./acts.ts";
import { inReach, manageable } from "./agent-acts.ts";
import type { PageRead } from "./reads.ts";
import { sameToken, shownToken } from "./shown.ts";

// What a page with manager rights sets of what the workspace may spend (`setBudgets`): the workspace's budget, limit per Job and
// time zone, and those of the agents a page may manage (`agent-acts.ts`), never a private agent's nor a trigger's. Settings ›
// Spending's own writes, as the manager who has the page open, on their click, checked in the write's transaction: they still
// manage the workspace, and the setting is still what the page read (`before`), never written over.

/** The workspace's limits and those of the agents a page may manage: settings only, never what anything spent. */
export const budgetsOverview: PageRead = {
  name: "budgets_overview",
  input: z.object({}),
  output: z.object({
    timeZone: z.string(),
    budget: OwnBudget.describe("The workspace's monthly budget; null: none"),
    jobLimitCents: z.number().describe("The workspace's limit per Job, for the Jobs whose agent sets none"),
    agents: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        budget: OwnBudget.describe("Null: none"),
        jobLimitCents: z.number().nullable().describe("Null: it inherits the workspace's"),
      }),
    ),
  }),
  read: async (context) => {
    const { workspaceId } = context.access;
    const limits = await limitsOf(context.db, workspaceId);
    // The agents and their own limits in one statement: a budget and a limit per Job each at most one row.
    const rows = await context.db
      .select({ id: agents.id, name: agents.name, kind: spendingLimits.kind, period: spendingLimits.period, cents: spendingLimits.amountCents })
      .from(agents)
      .leftJoin(spendingLimits, and(eq(spendingLimits.workspaceId, workspaceId), eq(spendingLimits.scope, "agent"), eq(spendingLimits.agentId, agents.id)))
      .where(manageable(workspaceId))
      .orderBy(asc(agents.name), asc(agents.id));
    const own = new Map<string, { id: string; name: string; budget: Budget | null; jobLimitCents: number | null }>();
    for (const r of rows) {
      const a = own.get(r.id) ?? { id: r.id, name: r.name, budget: null, jobLimitCents: null };
      if (r.kind === "budget" && r.period && r.cents != null) a.budget = { period: r.period, cents: r.cents };
      if (r.kind === "jobLimit") a.jobLimitCents = r.cents;
      own.set(r.id, a);
    }
    return { timeZone: limits.timeZone, budget: limits.budget, jobLimitCents: limits.jobLimitCents, agents: [...own.values()] };
  },
};

type Context = Parameters<PageAct["act"]>[0];

/**
 * Makes `write` as the person who has the page open, with the page's check and Audit row in its transaction once the change is
 * made, before it commits: they still manage the workspace, an agent's is still within reach (its row locked by the write), and
 * the setting was `before`. Then the act is told committed.
 */
async function setting(
  context: Context,
  page: Pick<ActPage, "hold" | "ok" | "committed">,
  before: unknown,
  write: (w: Writer) => Promise<Change>,
  first?: Writer["first"],
): Promise<Record<string, never>> {
  const { workspaceId } = context.access;
  await write({
    db: context.db,
    engine: context.engine,
    now: context.now,
    at: { workspaceId, by: context.actorId },
    first,
    check: async (tx, made) => {
      await page.hold(tx);
      if (!(await can(tx, workspaceId, context.actorId, "budgets"))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
      if ("agentId" in made) await inReach(tx, workspaceId, made.agentId);
      if (canonical(made.before) !== canonical(before)) throw new ORPCError("CONFLICT", message("pages.spendingMoved"));
      const kind =
        made.setting === "price"
          ? "price"
          : made.setting === "timeZone"
            ? "time-zone"
            : made.setting === "budget" || made.setting === "agentBudget"
              ? "budget"
              : "job-limit";
      await page.ok(tx, null, { setting: kind, ...("agentId" in made ? { agentId: made.agentId } : {}) });
    },
  });
  // shortcut: told committed once the write returns; a failure of what it does after its commit (counting held Jobs again) adds a
  // failed row after the ok one, as an agent's change does (`agent-acts.ts`).
  page.committed();
  return {};
}

// The workspace's and an agent's: never a trigger's (`BudgetInput`, `JobLimitInput`'s third).
const PageBudget = z.discriminatedUnion("scope", [BudgetInput.options[0], BudgetInput.options[1]]);
const PageJobLimit = z.discriminatedUnion("scope", [JobLimitInput.options[0], JobLimitInput.options[1]]);

/** The workspace's monthly budget, or an agent's per day or per month; null: none. `before`: as the page read it. */
const budgetsSet: PageAct = {
  name: "budgets_set",
  applies: "before",
  input: z.object({ change: PageBudget, before: OwnBudget }),
  act: (context, input: { change: z.infer<typeof PageBudget>; before: unknown }, page) =>
    setting(context, page, input.before, (w) => changeBudget(w, input.change)),
};

/** The workspace's limit per Job, or an agent's own (null: it inherits). `before`: as the page read it. */
const jobLimitsSet: PageAct = {
  name: "job_limits_set",
  applies: "before",
  input: z.object({ change: PageJobLimit, before: Cents.nullable() }),
  act: (context, input: { change: z.infer<typeof PageJobLimit>; before: unknown }, page) =>
    setting(context, page, input.before, (w) => changeJobLimit(w, input.change)),
};

/** The time zone the budgets' days and months are counted in. `before`: as the page read it. */
const timeZoneSet: PageAct = {
  name: "time_zone_set",
  applies: "before",
  input: TimeZoneInput.extend({ before: z.string().max(64) }),
  act: (context, input: { timeZone: string; before: string }, page) =>
    setting(context, page, input.before, (w) => changeTimeZone(w, { timeZone: input.timeZone }, context.now?.() ?? new Date())),
};

export const BUDGET_ACTS: PageAct[] = [budgetsSet, jobLimitsSet, timeZoneSet];

/**
 * A harness's provider and address as a page gets them: the digest a proposed price is checked against (`endpointOf`), keyed
 * by the server's secret key and bound to this harness, so page code can't confirm a guess of the address, nor match it with another harness's. Empty for no such harness.
 */
async function digestOf(secrets: SecretBox, db: Db | Tx, harnessId: string, lock = false): Promise<string> {
  const endpoint = (await endpointOf(db, harnessId, lock))?.endpoint;
  return endpoint ? shownToken(secrets, "endpoint", harnessId, endpoint) : "";
}

/**
 * The workspace's cloud harnesses with the models their agents open to everyone pick and those priced, each with its price per
 * million tokens in millionths of a dollar: the one a manager set (`set`), else the list price (`notSet`: none known). Never a
 * model only a private agent picks unless a manager priced it, as every member reads in Settings › Spending, nor the harness's
 * address but as a digest.
 */
export const pricesOverview: PageRead = {
  name: "prices_overview",
  input: z.object({}),
  output: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      endpoint: z.string().describe("Its provider and address, as an opaque digest, keyed by the server: give it back to prices_set"),
      models: z.array(
        z.object({
          model: z.string(),
          rates: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
          set: z.boolean(),
          free: z.boolean(),
          notSet: z.boolean(),
        }),
      ),
    }),
  ),
  read: async (context) => {
    const { workspaceId } = context.access;
    // The digests first: a harness pointed elsewhere before its prices are read leaves an old digest, which prices_set refuses.
    const ids = await context.db
      .select({ id: harnesses.id })
      .from(harnesses)
      .where(and(eq(harnesses.workspaceId, workspaceId), eq(harnesses.type, "cloud")));
    const digests = new Map(await Promise.all(ids.map(async ({ id }) => [id, await digestOf(context.secrets, context.db, id)] as const)));
    const cloud = await harnessPrices(context.db, workspaceId, sql`${everyone("agent")}`, false);
    return cloud.map((h) => ({ ...h, endpoint: digests.get(h.id) ?? "" }));
  },
};

/** A model's prices on a cloud harness (null: its list price). `before`: the price a manager set, as the page read it (null: none). */
const pricesSet: PageAct = {
  name: "prices_set",
  applies: "before",
  input: PriceInput.extend({ before: PriceOf, endpoint: z.string().max(128) }),
  act: (context, { before, endpoint, ...change }: z.infer<typeof PriceInput> & { before: unknown; endpoint: string }, page) =>
    setting(
      context,
      page,
      before,
      (w) => changePrice(w, change),
      // The harness share-locked before its price is written, at the provider and address the page read: a repoint, which drops
      // its prices, comes wholly before (refused) or after (dropping this one), as for a proposed price.
      async (tx) => {
        if (!sameToken(await digestOf(context.secrets, tx, change.harnessId, true), endpoint)) throw new ORPCError("CONFLICT", message("pages.spendingMoved"));
      },
    ),
};

export const PRICE_ACTS: PageAct[] = [pricesSet];
