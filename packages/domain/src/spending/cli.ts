import type { HarnessEvent, HoldReason } from "@dispand/runner-protocol";
import { eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs, spendingReservations, stepRuns } from "../db/schema.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import { meter } from "../telemetry/index.ts";
import { workspaceMonth } from "./holds.ts";
import { recordCall } from "./ledger.ts";
import { type Counts, costOf, priceOf } from "./prices.ts";
import { jobLimitOf } from "./reservations.ts";

// What a CLI session spends: each usage report its runner sends (protocol 42) is priced and
// recorded in the ledger in the period it arrives in, by the server's clock, then checked against
// the limits that hold its step. A CLI reports a call once it has ended: it reserves nothing, and
// may pass a limit by what it spent since its last report. Past one, the engine holds its step:
// the session cuts its turn, ends once that turn has, and resumes its transcript in a new turn when
// the limit lets it (`Engine`).

type Usage = Extract<HarnessEvent, { type: "usage" }>;
type Model = Usage["models"][number];

const counts = meter("spending");

/** The provider whose list prices a CLI's calls take, and whose dearest rates a model it doesn't list. */
const PROVIDER: Record<CliKind, CloudKind> = { "claude-code": "anthropic", codex: "openai" };

type CliKind = "claude-code" | "codex";

/** A CLI session's step, as its reports are priced and recorded. `personal`: on its person's own subscription. */
export type CliStep = { id: string; harnessId: string; kind: CliKind; personal: boolean };

const countsOf = (m: Model): Counts => ({ input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, cacheWrite1h: m.cacheWrite1h });

/** What a report costs, in millionths of a dollar, at its harness's prices: nothing on a person's own subscription. */
export async function reportCost(db: Db | Tx, step: CliStep, report: Usage): Promise<number> {
  if (step.personal) return 0;
  let cost = 0;
  for (const m of report.models) cost += costOf(await priceOf(db, { id: step.harnessId, kind: PROVIDER[step.kind] }, m.model), countsOf(m));
  return cost;
}

/**
 * The limit with no room left once `cost` more is spent, or null: the step's limit per Job, else its
 * workspace's budget after what other calls reserved (a cloud call's reservation keeps its room).
 * Read without locking anything: the engine holds the step before the report is recorded, so it
 * locks no harness after a spending row.
 */
export async function cliHeld(db: Db | Tx, stepId: string, cost: number, now = new Date()): Promise<HoldReason | null> {
  const job = await jobLimitOf(db, stepId);
  if (job && job.spentMicros + cost >= job.limitMicros) return "jobLimit";
  const [step] = await db.select({ workspaceId: runs.workspaceId }).from(stepRuns).innerJoin(runs, eq(runs.id, stepRuns.runId)).where(eq(stepRuns.id, stepId));
  if (!step) return null;
  const month = await workspaceMonth(db, step.workspaceId, now);
  if (month.limitMicros === null) return null;
  const [reserved] = month.spendingId
    ? await db
        .select({ micros: sql<string>`coalesce(sum(${spendingReservations.micros}), 0)` })
        .from(spendingReservations)
        .where(eq(spendingReservations.spendingId, month.spendingId))
    : [];
  return month.settledMicros + Number(reserved?.micros ?? 0) + cost >= month.limitMicros ? "budget" : null;
}

/** Records a report in the ledger at `at`: a call per model, flagged as the runner said (an estimate, a plan login). */
export async function recordReport(tx: Tx, step: CliStep, report: Usage, at: Date): Promise<void> {
  for (const m of report.models)
    // A savepoint in the event's transaction: the ledger's one path, which moves the period's total with each call.
    await recordCall(tx as unknown as Db, {
      stepRunId: step.id,
      at,
      harness: { id: step.harnessId, kind: PROVIDER[step.kind] },
      model: m.model,
      // The ledger takes a provider's input, which holds its cache reads and writes.
      usage: { input: m.input + m.cacheRead + m.cacheWrite, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, cacheWrite1h: m.cacheWrite1h },
      ...(report.estimated ? { estimated: true } : {}),
      planLogin: report.login === "plan",
      personal: step.personal,
    });
}

/** Counts a hold sent to a CLI session. */
export function countHold(reason: HoldReason): void {
  counts.counter("dispand.spending.cli_holds", { description: "Holds sent to CLI sessions at a limit" }).add(1, { "dispand.pause.reason": reason });
}
