import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, spending, spendingCalls, spendingReservations, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import type { PendingAction } from "../db/jsonb.ts";
import type { Hold } from "./holds.ts";
import { limitsOf } from "./limits.ts";
import { lockedZone, periodOf } from "./periods.ts";
import type { Price } from "./prices.ts";

// Before each cloud model call, its worst case is checked against every limit that holds it and
// reserved on the budget's spending row of the period it counts in; the call settles to its real
// cost when it is recorded (`ledger.ts`). Reservations are rows, summed at use under the spending
// row's lock, so calls of several processes reserve in turn and can't pass a budget together.
//
// Lock order, after any run, step or harness lock: the budget time zone (`lockedZone`), then the
// spending rows by scope: workspace, agent, trigger, Stem, then the Job's. Never a run, step or
// harness lock after a spending row.

const counts = meter("spending");

/** The margin on an estimated input: the inverse of the fifth `contextBudget` keeps spare, since tokens are estimated. */
const INPUT_MARGIN = 1.25;

/** Millionths of a dollar in a cent. */
const MICROS_PER_CENT = 10_000;

/** How long a reservation may stand: a call that old has no process left to settle it. */
export const RESERVATION_TTL_MS = 60 * 60_000;

/**
 * A call's worst case, in millionths of a dollar: its estimated input with a margin, at the dearest
 * of the input, cache-read and cache-write rates, and its output cap at the output rate. A model
 * whose endpoint doesn't charge reserves nothing.
 */
export function worstCase(price: Price, inputTokens: number, outputCap: number): number {
  if (price.free) return 0;
  const input = Math.ceil(inputTokens * INPUT_MARGIN);
  const r = price.long && input > price.long.above ? price.long.rates : price.rates;
  return Math.ceil((input * Math.max(r.input, r.cacheRead, r.cacheWrite) + outputCap * r.output) / 1_000_000);
}

/** What a held call sends, priced again at each check of its hold (`PendingAction.call`). */
export type HeldCall = NonNullable<PendingAction["call"]>;

/** What a call may do now: go, its worst case reserved (`id`, null with no budget to reserve on); wait for other calls to settle; or be held. */
export type Gate = { kind: "go"; id: string | null } | { kind: "wait" } | { kind: "held"; hold: Hold; need: number };

/**
 * The limit per Job that holds a step's calls, and what it spent, or null when none does: a chat,
 * a person's Stem's Job and a step on a person's own subscription have none. A Job's limit counts
 * all its calls; a workflow run's applies to each agent step on its own.
 */
export async function jobLimitOf(db: Db | Tx, stepId: string): Promise<{ limitMicros: number; spentMicros: number } | null> {
  const [s] = await db
    .select({
      runId: runs.id,
      workspaceId: runs.workspaceId,
      source: runs.source,
      builtIn: agents.builtIn,
      chat: sql<boolean>`coalesce((${stepRuns.start}->>'interactive')::boolean, false)`,
      harnessId: stepRuns.harnessId,
      placement: stepRuns.placement,
    })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(stepRuns.id, stepId));
  if (!s?.harnessId || s.chat || s.builtIn === "assistant" || s.placement?.kind === "personal") return null;
  const { jobLimitCents } = await limitsOf(db, s.workspaceId);
  const [spent] = await db
    .select({ micros: sql<string>`coalesce(sum(${spendingCalls.costMicros}), 0)` })
    .from(spendingCalls)
    .where(and(eq(spendingCalls.runId, s.runId), s.source === "workflow" ? eq(spendingCalls.stepRunId, stepId) : undefined));
  return { limitMicros: jobLimitCents * MICROS_PER_CENT, spentMicros: Number(spent?.micros ?? 0) };
}

/**
 * Whether a call of `worst` may go now, in `tx`: held when the Job's limit, or the workspace's
 * budget after its settled spend alone, has no room for it; told to wait when only other calls'
 * reservations take the room; else its worst case is reserved, for `connection` (when given).
 */
export async function decide(tx: Tx, stepId: string, worst: number, connection?: string, now = new Date()): Promise<Gate> {
  const [s] = await tx
    .select({ workspaceId: runs.workspaceId, harnessId: stepRuns.harnessId, placement: stepRuns.placement })
    .from(stepRuns)
    .innerJoin(runs, eq(runs.id, stepRuns.runId))
    .where(eq(stepRuns.id, stepId));
  // A step on its person's own subscription costs nothing and is never held.
  if (!s?.harnessId || s.placement?.kind === "personal") return { kind: "go", id: null };
  const job = await jobLimitOf(tx, stepId);
  if (job && job.spentMicros + worst > job.limitMicros) return { kind: "held", hold: "jobLimit", need: worst };
  const { budget } = await limitsOf(tx, s.workspaceId);
  if (!budget) return { kind: "go", id: null };
  const month = await periodOf(tx, "month", await lockedZone(tx, s.workspaceId), now);
  await tx
    .insert(spending)
    .values({ id: newId("spend"), workspaceId: s.workspaceId, scope: "workspace", periodStart: month.start, periodEnd: month.end })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ id: spending.id, settled: spending.settledMicros, topUpCents: spending.topUpCents })
    .from(spending)
    .where(
      and(eq(spending.workspaceId, s.workspaceId), eq(spending.scope, "workspace"), sql`${spending.agentId} is null`, eq(spending.periodStart, month.start)),
    )
    .for("update");
  const limitMicros = (budget.cents + row!.topUpCents) * MICROS_PER_CENT;
  if (row!.settled >= limitMicros || row!.settled + worst > limitMicros) return { kind: "held", hold: "budget", need: worst };
  const [reserved] = await tx
    .select({ micros: sql<string>`coalesce(sum(${spendingReservations.micros}), 0)` })
    .from(spendingReservations)
    .where(eq(spendingReservations.spendingId, row!.id));
  if (row!.settled + Number(reserved?.micros ?? 0) + worst > limitMicros) {
    counts.counter("dispand.spending.waits", { description: "Model calls that waited for other calls' reservations to settle" }).add(1);
    return { kind: "wait" };
  }
  if (!connection) return { kind: "go", id: null };
  const id = newId("resv");
  await tx.insert(spendingReservations).values({ id, workspaceId: s.workspaceId, spendingId: row!.id, stepRunId: stepId, connection, micros: worst });
  return { kind: "go", id };
}

/** Gives back a call's reservation: settled with it (`ledger.ts`), or ended with nothing to settle. Nothing when it is gone already. */
export async function releaseReservation(db: Db | Tx, id: string): Promise<void> {
  await db.delete(spendingReservations).where(eq(spendingReservations.id, id));
}

/** The reservations of steps whose sessions this process takes over (`CloudRunner.recover`): no call of theirs is under way anywhere. */
export async function releaseStepReservations(db: Db, stepIds: string[]): Promise<number> {
  if (stepIds.length === 0) return 0;
  const gone = await db.delete(spendingReservations).where(inArray(spendingReservations.stepRunId, stepIds)).returning({ id: spendingReservations.id });
  if (gone.length) emitLog("spending", "info", "reservations of recovered sessions released", { "dispand.spending.released": gone.length });
  return gone.length;
}

/** The reservations older than any call: their process died before settling them. From the scheduler's tick. */
export async function releaseStaleReservations(db: Db, now: Date): Promise<number> {
  const gone = await db
    .delete(spendingReservations)
    .where(lt(spendingReservations.createdAt, new Date(now.getTime() - RESERVATION_TTL_MS)))
    .returning({ id: spendingReservations.id });
  if (gone.length) counts.counter("dispand.spending.stale_reservations", { description: "Reservations released after their process died" }).add(gone.length);
  return gone.length;
}
