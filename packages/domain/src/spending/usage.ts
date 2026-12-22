import { z } from "zod";
import type { PlanWindow } from "@dispand/runner-protocol";
import type { BudgetPeriod } from "../db/schema.ts";

// Usage over a date range, for a person's own subscriptions (`mine`) and for the workspace (`usage`,
// `shares`), and a budget's current day and month (`periodTotals`). Amounts are in millionths of a
// dollar. Two amounts never mix: `costMicros` is what a call counts toward the workspace's budgets
// (0 on a person's own subscription), and `valueMicros` its tokens at list prices (a CLI's calls
// always take them), whoever pays. A day is a calendar day in the workspace's budget time zone.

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

/** Tokens and calls. `inputTokens` include the cached ones. */
export type Tokens = { calls: number; inputTokens: number; cachedTokens: number; outputTokens: number };

/** Where the range starts before what the workspace keeps: those days are unavailable, not zero. */
export type Coverage = {
  timeZone: string;
  from: string;
  to: string;
  /** The first whole day still kept; days of the range before it are unavailable (`null`: every day is). */
  keptFrom: string | null;
};

/** A plan window of the person's own subscription, as its runner last reported it. */
export type OwnLimits = { windows: PlanWindow[]; reached: boolean; reportedAt: string };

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
  /** Its provider's windows, mine alone: they may count use outside Dispand. Null until its runner reports them. */
  limits: OwnLimits | null;
};

/** My calls of one day, enrollment and model. */
export type MyUsageRow = Tokens & {
  day: string;
  enrollmentId: string;
  provider: Provider;
  model: string;
  valueMicros: number;
  /** Calls of a model without a price: counted at the provider's dearest rates. */
  unpricedCalls: number;
};

/** `spending.mine`: the caller's own subscriptions in this workspace and their use. Never someone else's, never a Job's. */
export type MyUsage = Coverage & { enrollments: MyEnrollment[]; rows: MyUsageRow[] };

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
  /** Its tokens at list prices, whoever paid. */
  valueMicros: number;
  unpricedCalls: number;
  estimatedCalls: number;
};

/** `spending.usage`: the workspace's use by day, harness, model and credential. Amounts only: no person, agent, Job or title. */
export type WorkspaceUsage = Coverage & { rows: UsageRow[] };

/** One part of the workspace's subscription use, with its share of the whole subscription value here. */
export type SharePart = Tokens & {
  valueMicros: number;
  /** `valueMicros` over the total; null when no subscription use has a value. */
  share: number | null;
  unpricedCalls: number;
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
