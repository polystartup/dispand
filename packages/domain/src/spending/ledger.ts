import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, spendingReservations, stepRuns, triggers } from "../db/schema.ts";
import type { Usage } from "../cloud/model-client.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { lockedZone, periodOf } from "./periods.ts";
import { type Counts, costOf, priceOf } from "./prices.ts";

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
  estimated?: boolean;
  /** The worst case reserved for it (`reservations.ts`): settled to its real cost with it. */
  reservation?: string | null;
};

/**
 * Records a cloud model call: its row, priced now at the harness's price for its model, and the
 * workspace's total for the month it started in. A later price change leaves it as it is.
 */
export async function recordCall(db: Db, call: Call): Promise<void> {
  if (!countable(call.usage)) return;
  await inSpan(traces, "spending.record", { "dispand.harness.kind": call.harness.kind, "dispand.step.id": call.stepRunId }, errorKind, (span) =>
    db.transaction(async (tx) => {
      const [who] = await tx
        .select({
          workspaceId: runs.workspaceId,
          runId: runs.id,
          agentId: runs.agentId,
          agentName: sql<string | null>`coalesce(${agents.name}, ${runs.agentName})`,
          builtIn: agents.builtIn,
          ownerId: agents.ownerId,
          triggerId: runs.triggerId,
          triggerName: triggers.name,
        })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId))
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(triggers, eq(triggers.id, runs.triggerId))
        .where(eq(stepRuns.id, call.stepRunId));
      // Its step was deleted meanwhile (its run, by retention): nothing left to count it toward.
      if (!who) return;
      const price = await priceOf(tx, call.harness, call.model);
      const c = countsOf(call.usage);
      const cost = costOf(price, c);
      await tx.insert(spendingCalls).values({
        id: newId("call"),
        workspaceId: who.workspaceId,
        at: call.at,
        runId: who.runId,
        stepRunId: call.stepRunId,
        harnessId: call.harness.id,
        model: call.model,
        agentId: who.agentId,
        agentName: who.agentName,
        triggerId: who.triggerId,
        triggerName: who.triggerName,
        personId: who.builtIn === "assistant" ? who.ownerId : null,
        inputTokens: c.input,
        cacheReadTokens: c.cacheRead,
        cacheWriteTokens: c.cacheWrite,
        cacheWrite1hTokens: c.cacheWrite1h,
        outputTokens: c.output,
        costMicros: cost,
        priceNotSet: !!price.notSet,
        estimated: !!call.estimated,
      });
      const month = await periodOf(tx, "month", await lockedZone(tx, who.workspaceId), call.at);
      await tx
        .insert(spending)
        .values({ id: newId("spend"), workspaceId: who.workspaceId, scope: "workspace", periodStart: month.start, periodEnd: month.end, settledMicros: cost })
        .onConflictDoUpdate({
          target: [spending.workspaceId, spending.scope, spending.agentId, spending.triggerId, spending.personId, spending.runId, spending.periodStart],
          set: { settledMicros: sql`${spending.settledMicros} + ${cost}` },
        });
      if (call.reservation) await tx.delete(spendingReservations).where(eq(spendingReservations.id, call.reservation));
      const priced = price.free ? "free" : price.notSet ? "notSet" : "priced";
      span.setAttributes({ "dispand.spending.price": priced, "dispand.spending.estimated": !!call.estimated });
      counts
        .counter("dispand.spending.calls", { description: "Model calls recorded in the spending ledger" })
        .add(1, { "dispand.harness.kind": call.harness.kind, "dispand.spending.price": priced, "dispand.spending.estimated": !!call.estimated });
      counts
        .counter("dispand.spending.cost", { unit: "{micro-dollar}", description: "What recorded model calls cost, in millionths of a dollar" })
        .add(cost, { "dispand.harness.kind": call.harness.kind });
    }),
  );
}
