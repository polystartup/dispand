import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, BUDGET_PERIODS, runs, spending, spendingCalls, spendingReservations, stepRuns } from "../db/schema.ts";
import { recordedAgentNameSql } from "../triggers/access.ts";
import type { Usage } from "../cloud/model-client.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import { newId } from "../ids.ts";
import { stepAgentId } from "../engine/tooling.ts";
import { errorKind, logError } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { openWarnedFor } from "./items.ts";
import { lockedZone, periodOf } from "./periods.ts";
import { type Counts, costOf, type Price, priceOf } from "./prices.ts";

// The ledger: one row per metered model call, priced when it ends, and the period totals the limits
// read, moved in the same transaction so a limit reads one row and never sums the ledger.

const traces = tracer("spending");
const counts = meter("spending");

/** About this many bytes make a token, as the context budget estimates (`cloud/model-client.ts`). */
const BYTES_PER_TOKEN = 3;

/** Tokens in `bytes` of text, for a call whose provider reported no usage. */
export const tokensOfSize = (bytes: number) => Math.ceil(bytes / BYTES_PER_TOKEN);

/** A provider's counts in the four kinds a price has: the cached input taken out of the input. */
export function countsOf(u: Usage): Counts {
  const cacheRead = u.cacheRead ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  return {
    input: Math.max(0, u.input - cacheRead - cacheWrite),
    output: u.output,
    cacheRead,
    cacheWrite,
    cacheWrite1h: Math.min(u.cacheWrite1h ?? 0, cacheWrite),
  };
}

/** Counts an endpoint of the owner's could send: only whole numbers that can be. */
const countable = (u: Usage) => [u.input, u.output, u.cacheRead ?? 0, u.cacheWrite ?? 0, u.cacheWrite1h ?? 0].every((n) => Number.isSafeInteger(n) && n >= 0);

export type Call = {
  stepRunId: string;
  /** When the call started: it counts in that period. */
  at: Date;
  harness: { id: string; kind: CloudKind };
  model: string;
  /** What the provider reported; `estimated` when it reported none, from the size of what went and came. */
  usage: Usage;
  /** How many calls `usage` sums: a CLI's report may sum several (`costOf`). One by default. */
  calls?: number;
  estimated?: boolean;
  /** The worst case reserved for it on each budget's row (`reservations.ts`): settled to its real cost with it. */
  reservation?: string[] | null;
  /** The price its gate admitted it at (`decide`): a price changed while it ran doesn't change its cost. Without one, the price now. */
  price?: Price;
  /** Through a runner's plan login (`spending/cli.ts`): subscription use, counted at the same prices. */
  planLogin?: boolean;
  /**
   * On a person's own subscription: its subscriber and enrollment, as its step was placed. It keeps its
   * tokens and its value, costs nothing and moves no budget.
   */
  personal?: { userId: string; enrollmentId: string };
  /** On its owner's Private model key, as its gate decided (`decide`): it costs nothing and moves no budget. A later change of the harness's access changes nothing. */
  ownKey?: { userId: string | null };
};

/**
 * Records a cloud model call: its row, priced now at the harness's price for its model, and the
 * totals of the periods it started in: the workspace's month, and its agent's and its Job's trigger's
 * day and month (all kept whether or not a budget is set, so one set later counts the whole
 * period). Its agent is the step's: a workflow run's node names it. Its trigger is the
 * one the Job keeps, a deleted one too. A later price change leaves it.
 */
export async function recordCall(db: Db, call: Call): Promise<void> {
  if (!countable(call.usage)) return;
  await inSpan(traces, "spending.record", { "dispand.harness.kind": call.harness.kind, "dispand.step.id": call.stepRunId }, errorKind, (span) =>
    db.transaction(async (tx) => {
      const [who] = await tx
        .select({
          run: { source: runs.source, agentId: runs.agentId, def: runs.def, workflowId: runs.workflowId, version: runs.version },
          nodeId: stepRuns.nodeId,
          workspaceId: runs.workspaceId,
          runId: runs.id,
          runAgentName: runs.agentName,
          // The trigger the Job was made from, as it was named then: kept once the trigger is deleted.
          triggerId: runs.jobTriggerId,
          triggerName: runs.jobTriggerName,
        })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .where(eq(stepRuns.id, call.stepRunId));
      // Its step was deleted meanwhile (its run, by retention): nothing left to count it toward.
      if (!who) return;
      // On its owner's Private model key, as its gate decided: theirs, as their subscription's calls are, with no enrollment.
      const own = call.personal ?? (call.ownKey ? { userId: call.ownKey.userId, enrollmentId: null } : undefined);
      const agentId = (await stepAgentId(tx, who.run, who.nodeId)) ?? null;
      const [agent] = agentId ? await tx.select({ name: recordedAgentNameSql }).from(agents).where(eq(agents.id, agentId)) : [];
      const price = call.price ?? (await priceOf(tx, call.harness, call.model));
      const c = countsOf(call.usage);
      const value = costOf(price, c, call.calls);
      const cost = own ? 0 : value;
      await tx.insert(spendingCalls).values({
        id: newId("call"),
        workspaceId: who.workspaceId,
        at: call.at,
        runId: who.runId,
        stepRunId: call.stepRunId,
        harnessId: call.harness.id,
        model: call.model,
        agentId,
        agentName: agent?.name ?? (agentId === who.run.agentId ? who.runAgentName : null),
        triggerId: who.triggerId,
        triggerName: who.triggerName,
        inputTokens: c.input,
        cacheReadTokens: c.cacheRead,
        cacheWriteTokens: c.cacheWrite,
        cacheWrite1hTokens: c.cacheWrite1h,
        outputTokens: c.output,
        costMicros: cost,
        priceNotSet: !!price.notSet,
        estimated: !!call.estimated,
        planLogin: !!call.planLogin,
        personal: !!own,
        userId: own?.userId ?? null,
        enrollmentId: own?.enrollmentId ?? null,
        valueMicros: value,
        provider: call.harness.kind,
      });
      const zone = await lockedZone(tx, who.workspaceId);
      const add = (row: Pick<typeof spending.$inferInsert, "scope" | "agentId" | "triggerId" | "period" | "periodStart" | "periodEnd">) =>
        tx
          .insert(spending)
          .values({ id: newId("spend"), workspaceId: who.workspaceId, settledMicros: cost, ...row })
          .onConflictDoUpdate({
            target: [spending.workspaceId, spending.scope, spending.agentId, spending.triggerId, spending.runId, spending.period, spending.periodStart],
            set: { settledMicros: sql`${spending.settledMicros} + ${cost}` },
          });
      // In the fixed order: the workspace's row, then the agent's, then the trigger's, each day before its month.
      // A call on a person's own subscription or Private model key moves none of them.
      const month = await periodOf(tx, "month", zone, call.at);
      if (!own) await add({ scope: "workspace", periodStart: month.start, periodEnd: month.end });
      for (const period of !own && agentId ? BUDGET_PERIODS : []) {
        const p = await periodOf(tx, period, zone, call.at);
        await add({ scope: "agent", agentId, period, periodStart: p.start, periodEnd: p.end });
      }
      for (const period of !own && who.triggerId ? BUDGET_PERIODS : []) {
        const p = await periodOf(tx, period, zone, call.at);
        await add({ scope: "trigger", triggerId: who.triggerId, period, periodStart: p.start, periodEnd: p.end });
      }
      if (call.reservation?.length) await tx.delete(spendingReservations).where(inArray(spendingReservations.id, call.reservation));
      const priced = price.free ? "free" : price.notSet ? "notSet" : "priced";
      const login = call.personal ? "personal" : own ? "ownKey" : call.planLogin ? "plan" : "key";
      span.setAttributes({ "dispand.spending.price": priced, "dispand.spending.estimated": !!call.estimated, "dispand.spending.login": login });
      counts.counter("dispand.spending.calls", { description: "Model calls recorded in the spending ledger" }).add(call.calls ?? 1, {
        "dispand.harness.kind": call.harness.kind,
        "dispand.spending.price": priced,
        "dispand.spending.estimated": !!call.estimated,
        "dispand.spending.login": login,
      });
      counts
        .counter("dispand.spending.cost", { unit: "{micro-dollar}", description: "What recorded model calls cost, in millionths of a dollar" })
        .add(cost, { "dispand.harness.kind": call.harness.kind });
    }),
  );
  // Once the call is counted: a notice that fails to open leaves it counted, and opens on a later call.
  await openWarnedFor(db, call.stepRunId).catch((err: unknown) => logError("spending.warn failed", err));
}
