import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, spendingLimits, workspaces, workspaceSettings, type BudgetPeriod } from "../db/schema.ts";

// A workspace's limits, read at use. No row is the default, as `checkpointOf` reads the checkpoint,
// so every workspace, however it was made, has them with nothing written.

/** The workspace's monthly budget while no person has set or removed it: $50. */
export const DEFAULT_BUDGET_CENTS = 5000;
/** The limit per Job while no person has changed it: $5. */
export const DEFAULT_JOB_LIMIT_CENTS = 500;
/** The budget Stem is made with (`agents.ensureAssistant`), an agent's like any other from then on: $5 a day. */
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
};

/** An agent's own limits: its budget (none until a person sets one), and its limit per Job (null: the workspace's). */
export type AgentLimits = { budget: Budget | null; jobLimitCents: number | null };

/** A trigger's own limits, as an agent's, and when a deleted trigger's budget stops holding (`ends_at`, set by `keepTriggerLimits`). */
export type TriggerLimits = AgentLimits & { endsAt: Date | null };

/**
 * The limits that apply to work, in one statement: the workspace's; with `agentId`, the agent's own;
 * with `triggerId`, the trigger's (a deleted trigger's budget while its period lasts); with `runId`,
 * the limit per Job its Job kept from a deleted trigger. Read at one moment, a write that moves a
 * limit from one place to another (a trigger deleted, its limit per Job written onto its Jobs) is
 * seen whole or not at all.
 */
export async function appliedLimits(
  db: Db | Tx,
  q: { workspaceId: string; agentId?: string | null; triggerId?: string | null; runId?: string },
  now = new Date(),
): Promise<Applied> {
  const ids = { agentIds: q.agentId ? [q.agentId] : [], triggerIds: q.triggerId ? [q.triggerId] : [], runId: q.runId };
  return limitsOfRows(await limitRows(db, q.workspaceId, ids, now), q);
}
export type Applied = { workspace: WorkspaceLimits; agent: AgentLimits | null; trigger: TriggerLimits | null; kept: number | null };

/** `appliedLimits`' statement, for several agents and triggers at once: `limitsOfRows` reads each one's from its rows. */
export function limitRows(db: Db | Tx, workspaceId: string, q: { agentIds: string[]; triggerIds: string[]; runId?: string | undefined }, now = new Date()) {
  return db
    .select({
      since: workspaces.budgetsSince,
      timeZone: workspaceSettings.budgetTimeZone,
      kept: runs.jobLimitCents,
      kind: spendingLimits.kind,
      scope: spendingLimits.scope,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
      endsAt: spendingLimits.endsAt,
      agentId: spendingLimits.agentId,
      triggerId: spendingLimits.triggerId,
    })
    .from(workspaces)
    .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, workspaces.id))
    .leftJoin(runs, and(eq(runs.id, q.runId ?? ""), eq(runs.workspaceId, workspaces.id)))
    .leftJoin(
      spendingLimits,
      and(
        eq(spendingLimits.workspaceId, workspaces.id),
        or(
          eq(spendingLimits.scope, "workspace"),
          q.agentIds.length ? and(eq(spendingLimits.scope, "agent"), inArray(spendingLimits.agentId, q.agentIds)) : undefined,
          q.triggerIds.length
            ? and(
                eq(spendingLimits.scope, "trigger"),
                inArray(spendingLimits.triggerId, q.triggerIds),
                or(isNull(spendingLimits.endsAt), gt(spendingLimits.endsAt, now)),
              )
            : undefined,
        ),
      ),
    )
    .where(eq(workspaces.id, workspaceId));
}

/** One subject's limits (`appliedLimits`) from `limitRows`' rows: the workspace's, and its agent's and trigger's own. */
export function limitsOfRows(rows: Awaited<ReturnType<typeof limitRows>>, q: { agentId?: string | null; triggerId?: string | null }): Applied {
  const find = (scope: string, kind: string) =>
    rows.find(
      (r) => r.scope === scope && r.kind === kind && (scope !== "agent" || r.agentId === q.agentId) && (scope !== "trigger" || r.triggerId === q.triggerId),
    );
  const ownOf = (scope: "agent" | "trigger"): TriggerLimits => {
    const budget = find(scope, "budget");
    return {
      budget: budget?.cents != null && budget.period ? { cents: budget.cents, period: budget.period } : null,
      jobLimitCents: find(scope, "jobLimit")?.cents ?? null,
      // A deleted trigger's budget: it holds until then, no longer.
      endsAt: budget?.endsAt ?? null,
    };
  };
  const budget = find("workspace", "budget");
  const agent = q.agentId ? ownOf("agent") : null;
  return {
    workspace: {
      timeZone: rows[0]?.timeZone ?? DEFAULT_TIME_ZONE,
      budget: !budget ? { cents: DEFAULT_BUDGET_CENTS, period: "month" } : budget.cents === null ? null : { cents: budget.cents, period: "month" },
      budgetSet: !!budget,
      since: rows[0]?.since ?? null,
      jobLimitCents: find("workspace", "jobLimit")?.cents ?? DEFAULT_JOB_LIMIT_CENTS,
    },
    agent: agent && { budget: agent.budget, jobLimitCents: agent.jobLimitCents },
    trigger: q.triggerId ? ownOf("trigger") : null,
    kept: rows[0]?.kept ?? null,
  };
}

export async function limitsOf(db: Db | Tx, workspaceId: string): Promise<WorkspaceLimits> {
  return (await appliedLimits(db, { workspaceId })).workspace;
}

export async function agentLimitsOf(db: Db | Tx, workspaceId: string, agentId: string): Promise<AgentLimits> {
  return (await appliedLimits(db, { workspaceId, agentId })).agent ?? { budget: null, jobLimitCents: null };
}

/** A trigger's own limits (`TriggerLimits`): a deleted trigger's budget while its period lasts. */
export async function triggerLimitsOf(db: Db | Tx, workspaceId: string, triggerId: string, now: Date): Promise<TriggerLimits> {
  return (await appliedLimits(db, { workspaceId, triggerId }, now)).trigger ?? { budget: null, jobLimitCents: null, endsAt: null };
}
