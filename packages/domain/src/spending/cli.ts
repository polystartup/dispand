import type { HarnessEvent, HoldReason } from "@dispand/runner-protocol";
import type { Tx } from "../db/client.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import { meter } from "../telemetry/index.ts";
import { recordCall } from "./ledger.ts";

// What a CLI session spends: each usage report its runner sends (protocol 42) is priced and
// recorded in the ledger in the period it arrives in, by the server's clock; the engine then asks
// its step's limits by what was settled (`callHeld`). A CLI reports a call once it has ended: it
// reserves nothing, and may pass a limit by what it spent since its last report. Past one, the
// engine holds its step: the session cuts its turn, ends once that turn has, and resumes its
// transcript in a new turn when the limit lets it (`Engine`).

type Usage = Extract<HarnessEvent, { type: "usage" }>;

const counts = meter("spending");

/** The provider whose list prices a CLI's calls take, and whose dearest rates a model it doesn't list. */
const PROVIDER: Record<CliKind, CloudKind> = { "claude-code": "anthropic", codex: "openai" };

type CliKind = "claude-code" | "codex";

/** A CLI session's step, as its reports are priced and recorded. `personal`: the subscriber and enrollment it was placed on. */
export type CliStep = { id: string; harnessId: string; kind: CliKind; personal?: { userId: string; enrollmentId: string } };

/** Records a report in the ledger at `at`: a row per model, flagged as the runner said (an estimate, a plan login). */
export async function recordReport(tx: Tx, step: CliStep, report: Usage, at: Date): Promise<void> {
  for (const m of report.models)
    // A savepoint in the event's transaction: the ledger's one path, which moves the period's total with each call.
    await recordCall(tx, {
      stepRunId: step.id,
      at,
      harness: { id: step.harnessId, kind: PROVIDER[step.kind] },
      model: m.model,
      // The ledger takes a provider's input, which holds its cache reads and writes.
      usage: { input: m.input + m.cacheRead + m.cacheWrite, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, cacheWrite1h: m.cacheWrite1h },
      // The calls it sums, each judged on its share of the prompt for a long-context rate (protocol 50); an older runner's, one.
      ...(m.calls ? { calls: m.calls } : {}),
      ...(report.estimated ? { estimated: true } : {}),
      planLogin: report.login === "plan",
      ...(step.personal ? { personal: step.personal } : {}),
    });
}

/** Counts a hold sent to a CLI session. */
export function countHold(reason: HoldReason): void {
  counts.counter("dispand.spending.cli_holds", { description: "Holds sent to CLI sessions at a limit" }).add(1, { "dispand.pause.reason": reason });
}
