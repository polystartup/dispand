import { CHECK_REFUSALS } from "@dispand/runner-protocol";
import type { JobCheckProof, JobProof, RunTrigger } from "../db/schema.ts";
import { triesOf } from "../triggers/model.ts";

// What a Job's runner checks say (`engine/runner-check.ts`), read from its proof alone: which ones its end goes by, its tries, and
// how many its runners ran. Pure, for its views and lists as for the engine.

/** The tries one "Give it 2 more tries" adds. */
export const MORE_TRIES = 2;
/** Checks one Job's runners may run, early ones (`check_now`) and its end's alike: past them its person decides. */
export const MAX_CHECK_RUNS = 10;
/** Its runners ran as many checks as one Job may (`MAX_CHECK_RUNS`): its person decides, without another run. */
export const CHECK_CAPPED = `The check couldn't run: this Job's runners ran its ${MAX_CHECK_RUNS} checks already.`;
/** Checks no runner ran: one it never got, or cut by itself (a drain, a restart: they run again, `runner-check.ts`), or past the cap. */
const NOT_RUN = new Set<string>([
  CHECK_REFUSALS.stopping,
  CHECK_REFUSALS.offline,
  CHECK_REFUSALS.cut,
  CHECK_REFUSALS.sandboxPending,
  CHECK_REFUSALS.notOpened,
  CHECK_REFUSALS.notHeld,
  CHECK_CAPPED,
]);

/** The checks its end goes by: not its agent's early ones (`check_now`), which only tell it. */
export function endChecks(proof: JobProof[] | null | undefined): JobCheckProof[] {
  return (proof ?? []).filter((p): p is JobCheckProof => p.kind === "check" && !p.early);
}

/** Tries its agent used (each failed end check), and how many it has: the trigger's, and what its person gave since. */
export function triesCount(checks: JobCheckProof[], passes: { tries?: number }): { used: number; allowed: number } {
  const used = checks.filter((c) => c.passed === false).length;
  const more = checks.reduce((n, c) => n + (c.more ?? 0), 0);
  return { used, allowed: triesOf(passes) + MORE_TRIES * more };
}

/**
 * Checks a runner ran, runs, or may have started a worker for (a missing branch is found by one), early ones too: not one that
 * ran on none, nor one of `NOT_RUN`.
 */
export function checkRuns(proof: JobProof[] | null | undefined): number {
  return (proof ?? []).filter((p) => p.kind === "check" && p.runnerId !== null && !(p.error && NOT_RUN.has(p.error))).length;
}

/** While its agent corrects a failed end check (its turn given, nothing decided): which try that is, of how many. */
export function correcting(proof: JobProof[] | null | undefined, trigger: RunTrigger): { try: number; of: number } | null {
  const passes = "doneWhen" in trigger ? trigger.doneWhen?.passes : undefined;
  const checks = endChecks(proof);
  const last = checks.at(-1);
  if (!passes || last?.passed !== false || !last.corrected || last.decided || last.asking) return null;
  const { used, allowed } = triesCount(checks, passes);
  return { try: used + 1, of: allowed };
}
