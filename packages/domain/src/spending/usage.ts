import { ownersAloneAt } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, eq, gte, inArray, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { type BudgetPeriod, harnesses, organizations, runners, spending, spendingCalls, subscriptionEnrollments, user, workspaces } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { liveEnrollments } from "../runners/enrollments.ts";
import { authorize } from "../workspace/authorize.ts";
import { limitsOf } from "./limits.ts";
import { periodOf } from "./periods.ts";
import { type AccountLimits, type PlanCaps, planAccounts } from "./plan-holds.ts";
import { ownKeyCall } from "./own-key.ts";

// Usage over a date range, for a person's own subscriptions (`mine`) and for the workspace (`usage`,
// `shares`), and a budget's current day and month (`periodTotals`). Amounts are in millionths of a
// dollar. Two amounts never mix: `costMicros` is what a call counts toward the workspace's budgets
// (0 on a person's own subscription), and `valueMicros` its tokens at the prices it was priced at,
// whoever pays: list prices for every subscription call, a CLI's, which no manager's price changes. A
// model without a price counts at its provider's dearest rates, in the shares too (`unpricedCalls`).
// A day is a calendar day in the workspace's budget time zone.

/** A calendar day in the workspace's budget time zone, `YYYY-MM-DD`. */
export const LocalDay = z.iso.date();

/** The most days one read covers. */
export const MAX_RANGE_DAYS = 400;

/** From and to, both included. */
export const UsageRange = z.object({ from: LocalDay, to: LocalDay });
export type UsageRange = z.infer<typeof UsageRange>;

/** The CLIs a subscription serves, and their providers. */
export type SubscriptionHarness = "claude-code" | "codex";
export type Provider = "anthropic" | "openai";

/**
 * Which credential served a call, as recorded when it was made: a workspace key or endpoint
 * (`key`), a runner's own plan login (`shared`), a person's enrolled subscription (`personal`).
 * `unknown`: a personal subscription whose person isn't recorded (a call made before Dispand
 * recorded it, or a person since deleted). Never inferred from today's logins.
 */
export type Credential = "key" | "shared" | "personal" | "unknown";

/** Tokens and calls. `calls` counts the ledger's rows (a CLI's report may sum several). `inputTokens` include the cached ones. */
export type Tokens = { calls: number; inputTokens: number; cachedTokens: number; outputTokens: number };

/** Where the range starts before what the workspace keeps: those days are unavailable, not zero. */
export type Coverage = {
  timeZone: string;
  from: string;
  to: string;
  /** The first whole day still kept (the day retention cuts into is partial): days of the range before it are unavailable. */
  keptFrom: string;
};

/** One of my enrollments in this workspace: a live one, or one I removed that still has calls in the range. */
export type MyEnrollment = {
  enrollmentId: string;
  harness: SubscriptionHarness;
  provider: Provider;
  /** Its runner, while the enrollment is live; null once it was removed. */
  runnerId: string | null;
  runnerName: string | null;
  live: boolean;
  signInNeeded: boolean;
  /** Its account's windows, whichever of my runners reported them last, mine alone: they may count use outside Dispand. Null until one does. */
  limits: AccountLimits | null;
  /** My limits on its CLI's windows, the same on all my subscriptions of it (`plan-holds.ts`): window key to share. */
  caps: PlanCaps;
};

/** One of my Private model keys in this workspace (a Private cloud harness): a live one, or one with calls in the range. Charged to me, never to the workspace. */
export type MyKey = {
  harnessId: string;
  /** Null once it was removed. */
  name: string | null;
  provider: Provider | "unknown";
  live: boolean;
};

/** My calls of one day, subscription (`enrollmentId`) or Private harness (`harnessId`), and model. */
export type MyUsageRow = Tokens & {
  day: string;
  enrollmentId: string | null;
  harnessId: string | null;
  provider: Provider | "unknown";
  model: string;
  valueMicros: number;
  /** Calls of a model without a price: counted at the provider's dearest rates. */
  unpricedCalls: number;
};

/** `spending.mine`: the caller's own subscriptions and Private harnesses in this workspace and their use. Never someone else's, never a Job's. */
export type MyUsage = Coverage & { enrollments: MyEnrollment[]; keys: MyKey[]; rows: MyUsageRow[] };

/** The workspace's calls of one day, harness, model and credential. */
export type UsageRow = Tokens & {
  day: string;
  harnessId: string | null;
  harnessName: string | null;
  /** The provider whose prices it took; null when that can't be known (a deleted harness). */
  provider: string | null;
  model: string;
  credential: Credential;
  costMicros: number;
  /** Its tokens at the prices it was priced at, whoever paid: list prices for a CLI's calls, which no manager's price changes. */
  valueMicros: number;
  unpricedCalls: number;
  estimatedCalls: number;
};

/**
 * `spending.usage`: the workspace's use by day, harness, model and credential. Amounts only: no person, agent, Job or
 * title. A person's own subscription's and unknown use have no harness for a reader who doesn't read everyone.
 */
export type WorkspaceUsage = Coverage & { rows: UsageRow[] };

/** One part of the workspace's subscription use, with its share of the whole subscription value here. */
export type SharePart = Tokens & {
  valueMicros: number;
  /** `valueMicros` over the total; null when no subscription use has a value. */
  share: number | null;
  unpricedCalls: number;
  /** Calls recorded with no value (a personal call from before Dispand recorded one): counted, never priced now. */
  unvaluedCalls: number;
};

export type EnrollmentShare = SharePart & { enrollmentId: string; harness: SubscriptionHarness; runnerName: string | null; live: boolean };

export type PersonShare = SharePart & {
  userId: string;
  name: string;
  me: boolean;
  enrollments: EnrollmentShare[];
};

/**
 * `spending.shares`: the workspace's subscription use in the range, as shares of its value. The
 * parts add up to `total`: `people` (named to a manager; to a member only their own), `others`
 * (to a member, everyone else's personal use as one part), `former` (people no longer in the
 * workspace, unnamed), `shared` (runners' own plan logins, nobody's) and `unknown` (personal use
 * whose person isn't recorded). `others` and `former` are null when empty.
 */
export type Shares = Coverage & {
  total: SharePart;
  named: boolean;
  people: PersonShare[];
  others: SharePart | null;
  former: SharePart | null;
  shared: SharePart;
  unknown: SharePart;
};

export const PeriodSubject = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("workspace") }),
  z.object({ scope: z.literal("agent"), agentId: z.string() }),
  z.object({ scope: z.literal("trigger"), triggerId: z.string() }),
]);

/** One period of a budget's subject: what it settled so far, as its limit counts it. */
export type PeriodTotal = { period: BudgetPeriod; start: Date; end: Date; settledMicros: number };

/** `spending.periodTotals`: the subject's current day and month, for previewing a new budget or a change of period. The workspace has a month only. */
export type PeriodTotals = { day: PeriodTotal | null; month: PeriodTotal };

// ---- The reads ----

const PROVIDER_OF: Record<SubscriptionHarness, Provider> = { "claude-code": "anthropic", codex: "openai" };
const providerOf = (p: string | null): Provider | "unknown" => (p === "anthropic" || p === "openai" ? p : "unknown");

const HARNESS_OF: Record<string, SubscriptionHarness> = { anthropic: "claude-code", openai: "codex" };

type Place = { organizationId: string; workspaceId: string };

/** The range's instants in the workspace's budget time zone, and the first whole day retention keeps. */
async function coverage(db: Db | Tx, workspaceId: string, range: UsageRange, now: Date) {
  if (range.from > range.to) throw new ORPCError("BAD_REQUEST", message("spending.range.order"));
  const { timeZone } = await limitsOf(db, workspaceId);
  const result = await db.execute(sql`
    select (${range.from}::date)::timestamp at time zone ${timeZone} as "start",
      ((${range.to}::date) + 1)::timestamp at time zone ${timeZone} as "end",
      (${range.to}::date - ${range.from}::date) + 1 as "days",
      to_char(date_trunc('day', (${now.toISOString()}::timestamptz - make_interval(days => (
        select ${organizations.auditRetentionDays} from ${organizations} join ${workspaces} on ${workspaces.organizationId} = ${organizations.id}
        where ${workspaces.id} = ${workspaceId}))) at time zone ${timeZone}) + interval '1 day', 'YYYY-MM-DD') as "keptFrom"`);
  const [row] = (result as unknown as { rows: { start: Date | string; end: Date | string; days: number | string; keptFrom: string }[] }).rows;
  if (Number(row!.days) > MAX_RANGE_DAYS) throw new ORPCError("BAD_REQUEST", message("spending.range.tooLong", { days: String(MAX_RANGE_DAYS) }));
  const day = sql<string>`to_char(${spendingCalls.at} at time zone ${timeZone}, 'YYYY-MM-DD')`;
  // The instants a day ago either side, for the index, then each call's own local day: a zone whose midnight repeats
  // (a change of daylight saving time at midnight) has no one instant a day starts at.
  const DAY_MS = 86_400_000;
  const at = and(
    eq(spendingCalls.workspaceId, workspaceId),
    gte(spendingCalls.at, new Date(new Date(row!.start).getTime() - DAY_MS)),
    lt(spendingCalls.at, new Date(new Date(row!.end).getTime() + DAY_MS)),
    sql`${day} between ${range.from} and ${range.to}`,
  );
  // Grouped and ordered by its position, the first column: its time zone is a parameter, which Postgres won't match across clauses.
  return { cover: { timeZone, from: range.from, to: range.to, keptFrom: row!.keptFrom } satisfies Coverage, at, day, byDay: sql`1` };
}

const tokenColumns = {
  calls: sql<string>`count(*)`,
  inputTokens: sql<string>`sum(${spendingCalls.inputTokens} + ${spendingCalls.cacheReadTokens} + ${spendingCalls.cacheWriteTokens})`,
  cachedTokens: sql<string>`sum(${spendingCalls.cacheReadTokens})`,
  outputTokens: sql<string>`sum(${spendingCalls.outputTokens})`,
  valueMicros: sql<string>`coalesce(sum(${spendingCalls.valueMicros}), 0)`,
  unpricedCalls: sql<string>`count(*) filter (where ${spendingCalls.priceNotSet})`,
  unvaluedCalls: sql<string>`count(*) filter (where ${spendingCalls.valueMicros} is null)`,
};
type TokenRow = { [K in keyof typeof tokenColumns]: string | number };
type Part = Tokens & { valueMicros: number; unpricedCalls: number; unvaluedCalls: number };
const partOf = (r: TokenRow): Part => ({
  calls: Number(r.calls),
  inputTokens: Number(r.inputTokens),
  cachedTokens: Number(r.cachedTokens),
  outputTokens: Number(r.outputTokens),
  valueMicros: Number(r.valueMicros),
  unpricedCalls: Number(r.unpricedCalls),
  unvaluedCalls: Number(r.unvaluedCalls),
});
const EMPTY: Part = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, valueMicros: 0, unpricedCalls: 0, unvaluedCalls: 0 };
const plus = (a: Part, b: Part): Part => ({
  calls: a.calls + b.calls,
  inputTokens: a.inputTokens + b.inputTokens,
  cachedTokens: a.cachedTokens + b.cachedTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  valueMicros: a.valueMicros + b.valueMicros,
  unpricedCalls: a.unpricedCalls + b.unpricedCalls,
  unvaluedCalls: a.unvaluedCalls + b.unvaluedCalls,
});

/** The live enrollments of this workspace, with their runner's name, `where` narrowing them. */
async function enrollmentsOf(db: Db | Tx, place: Place, where?: SQL) {
  const live = await liveEnrollments(db, place, where);
  const names = new Map(
    live.length
      ? (
          await db
            .select({ id: runners.id, name: runners.name })
            .from(runners)
            .where(inArray(runners.id, [...new Set(live.map((e) => e.runnerId))]))
        ).map((r) => [r.id, r.name])
      : [],
  );
  return new Map(live.map((e) => [e.id, { ...e, runnerName: names.get(e.runnerId) ?? null }]));
}

/**
 * `spending.mine`: `userId`'s own live enrollments here with their plan limits, their Private model keys, and their personal
 * calls in the range by day, enrollment or Private harness, provider and model. Read only for `userId` itself: nobody else's, whatever their role.
 */
export async function myUsage(db: Db | Tx, place: Place, userId: string, range: UsageRange, now: Date): Promise<MyUsage> {
  const { cover, at, day, byDay } = await coverage(db, place.workspaceId, range, now);
  const keyHarness = sql<string | null>`case when ${spendingCalls.enrollmentId} is null then ${spendingCalls.harnessId} end`;
  const grouped = await db
    .select({
      day,
      enrollmentId: spendingCalls.enrollmentId,
      harnessId: keyHarness.as("key_harness"),
      provider: spendingCalls.provider,
      model: spendingCalls.model,
      ...tokenColumns,
    })
    .from(spendingCalls)
    .where(and(at, eq(spendingCalls.personal, true), eq(spendingCalls.userId, userId), or(isNotNull(spendingCalls.enrollmentId), ownKeyCall)))
    .groupBy(byDay, spendingCalls.enrollmentId, sql`key_harness`, spendingCalls.provider, spendingCalls.model)
    .orderBy(byDay, spendingCalls.enrollmentId, sql`key_harness`, spendingCalls.model);
  const rows: MyUsageRow[] = grouped.map((r) => {
    const { unvaluedCalls: _, ...part } = partOf(r);
    return { day: r.day, enrollmentId: r.enrollmentId, harnessId: r.harnessId, provider: providerOf(r.provider), model: r.model, ...part };
  });
  // Their live Private model keys, and every one with calls in the range, a removed one too (by its calls).
  const used = [...new Set(rows.flatMap((r) => (r.harnessId ? [r.harnessId] : [])))];
  const own = await db
    .select({ id: harnesses.id, name: harnesses.name, kind: harnesses.kind })
    .from(harnesses)
    .where(
      and(
        eq(harnesses.workspaceId, place.workspaceId),
        ownersAloneAt(harnesses.access),
        eq(harnesses.ownerId, userId),
        used.length ? or(eq(harnesses.type, "cloud"), inArray(harnesses.id, used)) : eq(harnesses.type, "cloud"),
      ),
    );
  const keys: MyKey[] = own.map((h) => ({
    harnessId: h.id,
    name: h.name,
    provider: providerOf(PROVIDER_OF[h.kind as SubscriptionHarness] ?? h.kind),
    live: true,
  }));
  for (const id of used)
    if (!keys.some((k) => k.harnessId === id)) keys.push({ harnessId: id, name: null, provider: rows.find((r) => r.harnessId === id)!.provider, live: false });
  const live = await enrollmentsOf(db, place, eq(subscriptionEnrollments.userId, userId));
  const account = await planAccounts(db, place.workspaceId, userId, [...live.values()]);
  const enrollments: MyEnrollment[] = [...live.values()].map((e) => ({
    enrollmentId: e.id,
    harness: e.harness,
    provider: PROVIDER_OF[e.harness],
    runnerId: e.runnerId,
    runnerName: e.runnerName,
    live: true,
    signInNeeded: e.signInNeeded,
    ...account(e),
  }));
  // A removed or replaced one, by the calls it served: never another person's.
  for (const r of rows)
    if (r.enrollmentId && !enrollments.some((e) => e.enrollmentId === r.enrollmentId))
      enrollments.push({
        enrollmentId: r.enrollmentId,
        harness: HARNESS_OF[r.provider] ?? "claude-code",
        provider: r.provider === "unknown" ? "anthropic" : r.provider,
        runnerId: null,
        runnerName: null,
        live: false,
        signInNeeded: false,
        limits: null,
        caps: {},
      });
  return { ...cover, enrollments, keys, rows };
}

const credentialOf = sql<Credential>`case when ${spendingCalls.personal} and ${spendingCalls.userId} is null then 'unknown'
  when ${spendingCalls.personal} then 'personal' when ${spendingCalls.planLogin} then 'shared' else 'key' end`;

/**
 * `spending.usage`: the workspace's calls in the range by day, harness, model and credential: amounts, never whose. To a
 * reader who doesn't read everyone (`readsEveryone`, `spending/procedures.ts`), personal and unknown use come without their harness.
 */
export async function workspaceUsage(
  db: Db | Tx,
  workspaceId: string,
  { everyone, hidden }: { everyone: boolean; hidden: SQL },
  range: UsageRange,
  now: Date,
): Promise<WorkspaceUsage> {
  const { cover, at, day, byDay } = await coverage(db, workspaceId, range, now);
  // A CLI harness is one runner's, which has one enrollment per CLI: to a reader who doesn't read everyone, a person's
  // use by harness would be that person's. Theirs (personal and unknown) is grouped and ordered without it. Nor is
  // anyone but its owner told the harness of a private agent.
  const masked = (column: typeof spendingCalls.harnessId | typeof harnesses.name) =>
    sql<string | null>`case when ${everyone ? hidden : sql`${spendingCalls.personal} or ${hidden}`} then null else ${column} end`;
  // Counted, by no model's name: which one a private agent runs on is its owner's to know (`ofHiddenAgent`), and that there is one, theirs and
  // who manages the workspace's. To anyone else its use is "Other", on no harness.
  const model = everyone
    ? sql<string>`case when ${hidden} then 'Private agent' else ${spendingCalls.model} end`.as("told_model")
    : sql<string>`case when ${hidden} then 'Other' else ${spendingCalls.model} end`.as("told_model");
  const grouped = await db
    .select({
      day,
      // Grouped by these names: what a condition compares with is a parameter, which Postgres won't match across clauses.
      harnessId: masked(spendingCalls.harnessId).as("told_harness"),
      harnessName: masked(harnesses.name).as("told_harness_name"),
      provider: spendingCalls.provider,
      model,
      credential: credentialOf,
      costMicros: sql<string>`sum(${spendingCalls.costMicros})`,
      estimatedCalls: sql<string>`count(*) filter (where ${spendingCalls.estimated})`,
      ...tokenColumns,
    })
    .from(spendingCalls)
    .leftJoin(harnesses, eq(harnesses.id, spendingCalls.harnessId))
    // A Private model key's calls are its owner's, as the shares leave them out: on Your usage only.
    .where(and(at, sql`not (${ownKeyCall})`))
    .groupBy(byDay, sql`told_harness`, sql`told_harness_name`, spendingCalls.provider, sql`told_model`, credentialOf)
    .orderBy(byDay, sql`told_model`, sql`told_harness`, credentialOf);
  return {
    ...cover,
    rows: grouped.map((r) => {
      const { unvaluedCalls: _, ...part } = partOf(r);
      return {
        day: r.day,
        harnessId: r.harnessId,
        harnessName: r.harnessName,
        provider: r.provider,
        model: r.model,
        credential: r.credential,
        costMicros: Number(r.costMicros),
        estimatedCalls: Number(r.estimatedCalls),
        ...part,
      };
    }),
  };
}

type ByEnrollment = Map<string, Part & { provider: string | null }>;

/** Subscription calls split into the runners' shared logins, unattributed personal use, and each person's by enrollment. */
function splitShares(grouped: (TokenRow & { personal: boolean; userId: string | null; enrollmentId: string | null; provider: string | null })[]) {
  let shared = EMPTY;
  let unknown = EMPTY;
  const byPerson = new Map<string, ByEnrollment>();
  for (const r of grouped) {
    const part = partOf(r);
    if (!r.personal) shared = plus(shared, part);
    else if (!r.userId || !r.enrollmentId) unknown = plus(unknown, part);
    else {
      const mine = byPerson.get(r.userId) ?? byPerson.set(r.userId, new Map()).get(r.userId)!;
      const was = mine.get(r.enrollmentId);
      mine.set(r.enrollmentId, { ...(was ? plus(was, part) : part), provider: r.provider });
    }
  }
  return { shared, unknown, byPerson };
}

function enrollmentShare(
  enrollmentId: string,
  { provider, ...part }: Part & { provider: string | null },
  live: { harness: SubscriptionHarness; runnerName: string | null } | undefined,
) {
  return {
    enrollmentId,
    harness: live?.harness ?? HARNESS_OF[provider ?? ""] ?? ("claude-code" as const),
    runnerName: live?.runnerName ?? null,
    live: !!live,
    ...part,
    share: null,
  };
}

/**
 * `spending.shares`: the workspace's subscription use in the range (runners' own plan logins and people's own
 * subscriptions), as shares of its value. A person is named only while they may open the workspace, and to a reader who
 * doesn't read everyone (`readsEveryone`, `spending/procedures.ts`) only themselves: everyone else's personal use is one unnamed part.
 */
export async function subscriptionShares(
  db: Db | Tx,
  place: Place,
  reader: { userId: string; everyone: boolean },
  range: UsageRange,
  now: Date,
): Promise<Shares> {
  const { cover, at } = await coverage(db, place.workspaceId, range, now);
  const grouped = await db
    .select({
      personal: spendingCalls.personal,
      userId: spendingCalls.userId,
      enrollmentId: spendingCalls.enrollmentId,
      provider: spendingCalls.provider,
      ...tokenColumns,
    })
    .from(spendingCalls)
    // A Private model key's calls are its owner's money, not a subscription's share.
    .where(and(at, or(eq(spendingCalls.personal, true), eq(spendingCalls.planLogin, true)), sql`not (${ownKeyCall})`))
    .groupBy(spendingCalls.personal, spendingCalls.userId, spendingCalls.enrollmentId, spendingCalls.provider);
  const { shared, unknown, byPerson } = splitShares(grouped);
  const ids = [...byPerson.keys()];
  const names = new Map(
    ids.length ? (await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))).map((u) => [u.id, u.name]) : [],
  );
  const present = new Set<string>();
  // Only whom the reader may be told by name: everyone else's use is one part, whether they left or not.
  for (const id of ids)
    if ((reader.everyone || id === reader.userId) && (await authorize(db, id, place.organizationId, place.workspaceId)) !== null) present.add(id);
  const live = await enrollmentsOf(db, place);

  const people: Omit<PersonShare, "share">[] = [];
  let others = EMPTY;
  let former = EMPTY;
  let total = plus(shared, unknown);
  for (const [userId, enrollments] of byPerson) {
    const sum = [...enrollments.values()].reduce((s, e) => plus(s, e), EMPTY);
    total = plus(total, sum);
    const me = userId === reader.userId;
    if (!present.has(userId) && !me) former = plus(former, sum);
    if (!present.has(userId) && !me) continue;
    if (!me && !reader.everyone) {
      others = plus(others, sum);
      continue;
    }
    people.push({
      userId,
      name: names.get(userId) ?? "",
      me,
      ...sum,
      enrollments: [...enrollments].map(([enrollmentId, e]) => enrollmentShare(enrollmentId, e, live.get(enrollmentId))),
    });
  }
  // To a reader who doesn't read everyone, a former member is one of the others.
  if (!reader.everyone) {
    others = plus(others, former);
    former = EMPTY;
  }
  const share = (p: Part) => (total.valueMicros > 0 ? p.valueMicros / total.valueMicros : null);
  const withShare = <T extends Part>(p: T) => ({ ...p, share: share(p) });
  const order = (a: Part & { name?: string }, b: Part & { name?: string }) => b.valueMicros - a.valueMicros || (a.name ?? "").localeCompare(b.name ?? "");
  return {
    ...cover,
    total: withShare(total),
    named: reader.everyone,
    people: people.toSorted(order).map((p) => ({ ...withShare(p), enrollments: p.enrollments.toSorted(order).map(withShare) })),
    others: others.calls ? withShare(others) : null,
    former: former.calls ? withShare(former) : null,
    shared: withShare(shared),
    unknown: withShare(unknown),
  };
}

/** `spending.periodTotals`: what the subject settled in its current day and month, as its budget counts it. */
export async function periodTotals(db: Db | Tx, workspaceId: string, subject: z.infer<typeof PeriodSubject>, now: Date): Promise<PeriodTotals> {
  const { timeZone } = await limitsOf(db, workspaceId);
  const of = async (period: BudgetPeriod): Promise<PeriodTotal> => {
    const p = await periodOf(db, period, timeZone, now);
    const [row] = await db
      .select({ settled: spending.settledMicros })
      .from(spending)
      .where(
        and(
          eq(spending.workspaceId, workspaceId),
          eq(spending.scope, subject.scope),
          subject.scope === "agent" ? eq(spending.agentId, subject.agentId) : isNull(spending.agentId),
          subject.scope === "trigger" ? eq(spending.triggerId, subject.triggerId) : isNull(spending.triggerId),
          isNull(spending.runId),
          subject.scope === "workspace" ? isNull(spending.period) : eq(spending.period, period),
          eq(spending.periodStart, p.start),
        ),
      );
    return { period, start: p.start, end: p.end, settledMicros: Number(row?.settled ?? 0) };
  };
  return { day: subject.scope === "workspace" ? null : await of("day"), month: await of("month") };
}
