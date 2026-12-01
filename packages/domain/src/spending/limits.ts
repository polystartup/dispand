import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { spendingLimits, workspaces, workspaceSettings, type BudgetPeriod } from "../db/schema.ts";

// A workspace's limits, read at use. No row is the default, as `checkpointOf` reads the checkpoint,
// so every workspace, however it was made, has them with nothing written.

/** The workspace's monthly budget while no person has set or removed it: $50. */
export const DEFAULT_BUDGET_CENTS = 5000;
/** The limit per Job while no person has changed it: $5. */
export const DEFAULT_JOB_LIMIT_CENTS = 500;
/** Stem's budget for each person while no person has changed it: $5 a day. */
export const DEFAULT_STEM_BUDGET = { cents: 500, period: "day" } as const satisfies Budget;
export const DEFAULT_TIME_ZONE = "UTC";

export type Budget = { cents: number; period: BudgetPeriod };

export type WorkspaceLimits = {
  /** The IANA time zone its days and months are counted in. */
  timeZone: string;
  /** Its monthly budget; null once a person removed it. */
  budget: Budget | null;
  /** Whether a person set or removed the budget: until then it is the default. */
  budgetSet: boolean;
  /** When its budgets started counting, for a workspace that existed when budgets came. */
  since: Date | null;
  /** The limit per Job of its Jobs whose agent and trigger set none. */
  jobLimitCents: number;
  /** Stem's budget, for each person's Stem on its own. */
  stem: Budget;
};

export async function limitsOf(db: Db | Tx, workspaceId: string): Promise<WorkspaceLimits> {
  const [workspace] = await db
    .select({ since: workspaces.budgetsSince, timeZone: workspaceSettings.budgetTimeZone })
    .from(workspaces)
    .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, workspaces.id))
    .where(eq(workspaces.id, workspaceId));
  const set = await db
    .select({ kind: spendingLimits.kind, scope: spendingLimits.scope, period: spendingLimits.period, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .where(and(eq(spendingLimits.workspaceId, workspaceId), inArray(spendingLimits.scope, ["workspace", "stem"])));
  const budget = set.find((l) => l.kind === "budget" && l.scope === "workspace");
  const jobLimit = set.find((l) => l.kind === "jobLimit" && l.scope === "workspace");
  const stem = set.find((l) => l.kind === "budget" && l.scope === "stem");
  return {
    timeZone: workspace?.timeZone ?? DEFAULT_TIME_ZONE,
    budget: !budget ? { cents: DEFAULT_BUDGET_CENTS, period: "month" } : budget.cents === null ? null : { cents: budget.cents, period: "month" },
    budgetSet: !!budget,
    since: workspace?.since ?? null,
    jobLimitCents: jobLimit?.cents ?? DEFAULT_JOB_LIMIT_CENTS,
    stem: stem?.cents != null && stem.period ? { cents: stem.cents, period: stem.period } : DEFAULT_STEM_BUDGET,
  };
}

/** An agent's own limits: its budget (none until a person sets one), and its limit per Job (null: the workspace's). */
export type AgentLimits = { budget: Budget | null; jobLimitCents: number | null };

export async function agentLimitsOf(db: Db | Tx, workspaceId: string, agentId: string): Promise<AgentLimits> {
  const set = await db
    .select({ kind: spendingLimits.kind, period: spendingLimits.period, cents: spendingLimits.amountCents })
    .from(spendingLimits)
    .where(and(eq(spendingLimits.workspaceId, workspaceId), eq(spendingLimits.scope, "agent"), eq(spendingLimits.agentId, agentId)));
  const budget = set.find((l) => l.kind === "budget");
  const jobLimit = set.find((l) => l.kind === "jobLimit");
  return {
    budget: budget?.cents != null && budget.period ? { cents: budget.cents, period: budget.period } : null,
    jobLimitCents: jobLimit?.cents ?? null,
  };
}

/**
 * A trigger's own limits, as an agent's: its budget, a deleted trigger's while its period lasts
 * (`ends_at`, set by `keepTriggerLimits`), and its limit per Job (null: the agent's, else the workspace's).
 */
export async function triggerLimitsOf(db: Db | Tx, workspaceId: string, triggerId: string, now: Date): Promise<AgentLimits & { endsAt: Date | null }> {
  const set = await db
    .select({ kind: spendingLimits.kind, period: spendingLimits.period, cents: spendingLimits.amountCents, endsAt: spendingLimits.endsAt })
    .from(spendingLimits)
    .where(
      and(
        eq(spendingLimits.workspaceId, workspaceId),
        eq(spendingLimits.scope, "trigger"),
        eq(spendingLimits.triggerId, triggerId),
        or(isNull(spendingLimits.endsAt), gt(spendingLimits.endsAt, now)),
      ),
    );
  const budget = set.find((l) => l.kind === "budget");
  const jobLimit = set.find((l) => l.kind === "jobLimit");
  return {
    budget: budget?.cents != null && budget.period ? { cents: budget.cents, period: budget.period } : null,
    jobLimitCents: jobLimit?.cents ?? null,
    // A deleted trigger's budget: it holds until then, no longer.
    endsAt: budget?.endsAt ?? null,
  };
}
