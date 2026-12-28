import { CHECK_MINUTES, CHECK_REFUSALS, type CheckRanMessage } from "@dispand/runner-protocol";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type JobCheckProof, runs, stepRuns } from "../db/schema.ts";
import { addProof, setCheck } from "../jobs/proof.ts";
import { newId } from "../ids.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { logError } from "../log.ts";
import { inRunScope } from "../db/scope.ts";
import { CLOUD_SOURCE, type HarnessAdapter } from "./harness.ts";
import { type Out, runView } from "./views.ts";

// A trigger's "Done when" check on a commit (`passes`): as a Job that ended well is about to succeed, its runner checks the
// branch's commit, cloned from its public repository (`check.run`); the Job stays running ("Checking…") until the reply, which is
// recorded as proof, then ends as `checkResult` says. One check a Job: the correction loop (tries) is a later slice.

/** What the Job is told when no reply came: offline, gone, timed out, or lost with this server. */
export const CHECK_LOST = "The check couldn't run: no answer came from its runner.";
export const CHECK_NO_RUNNER = "The check couldn't run: the Job ran on no runner.";
const NO_RUNNER = CHECK_NO_RUNNER;
/** A trial of the trigger runs no check: nobody started a Job to run the branch's code. */
export const CHECK_NOT_IN_TRIAL = "The check couldn't run: a trial of the trigger runs none. A Job of the trigger does.";
/** A check its Job's stop ended: its reply, if one comes, is dropped. */
export const CHECK_STOPPED = "The check was stopped with its Job.";
/** How long past its time limit a check may still answer before its Job stops waiting (`waits`, after a restart). */
const GRACE_MS = 5 * 60_000;
/** The longest a runner may run a check (its longest time limit and `GRACE_MS`): a hold waits for it (`workspace/at-work.ts`). */
export const CHECK_OPEN_MS = CHECK_MINUTES.max * 60_000 + GRACE_MS;
/** The errors a check keeps: a runner's words that aren't one of them are its failure to start (`settle`). */
const KNOWN_ERRORS = new Set<string>([...Object.values(CHECK_REFUSALS), CHECK_LOST]);

/** A check's outcome as a code, for its Job's last Audit row: never its words. */
export function checkOutcome(check: JobCheckProof): string {
  if (check.at === null) return "running";
  if (check.passed) return "passed";
  if (check.passed === false) return check.timedOut ? "timed_out" : "failed";
  if (check.error === CHECK_STOPPED) return "stopped";
  if (check.error === CHECK_LOST) return "lost";
  if (check.error === CHECK_REFUSALS.cut) return "cut";
  return "not_run";
}

/**
 * A check its runner cut short or never got (a drain, a restart, a lost connection, a sandbox not ready yet): it runs again
 * once the runner is back, as many times as that takes within `RERUN_FOR_MS` of the Job's first check. None counts as a try.
 */
const RERUN = new Set<string>([CHECK_REFUSALS.stopping, CHECK_REFUSALS.offline, CHECK_REFUSALS.cut, CHECK_REFUSALS.sandboxPending]);
/** How long after its first check a Job still runs one again (`RERUN`). */
const RERUN_FOR_MS = 30 * 60_000;
/** How long a Job waits before it runs a cut check again: a runner's restart. */
export const RERUN_MS = 60_000;

/** How often a Job whose organization the install refuses looks again before its check starts (`waits`). */
const REFUSED_RETRY_MS = 60_000;

type Host = {
  advance(runId: string): Promise<void>;
  runTx<T>(runId: string, work: (tx: Tx) => Promise<T>): Promise<T | undefined>;
  publish(out: Out[]): void;
  /** Whether the install refuses the Job's organization now (`refusedRun`): no check starts for it meanwhile. */
  refused(tx: Tx, runId: string): Promise<boolean>;
};

export class RunnerChecks {
  /** Checks this process asked for and waits on; one it didn't (a restart since) gets a wake-up at its deadline. */
  private readonly asked = new Set<string>();
  private readonly woken = new Set<string>();

  constructor(
    private readonly shared: { db: Db; adapter: HarnessAdapter; keep: (work: Promise<void>) => void },
    private readonly host: Host,
  ) {}

  /**
   * Whether a Job that ended well waits for its check before it ends: its trigger asks for one, and none ended yet. The
   * first time, the check is recorded as running and sent to the runner its step last ran on; a check this server lost
   * (past its limit and `GRACE_MS`, a restart since) ends as `CHECK_LOST`.
   */
  async waits(runId: string): Promise<boolean> {
    const out: Out[] = [];
    const send = await this.host.runTx(runId, async (tx) => {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
      const passes = run && "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
      // A Job stopped since its caller read it: no check is sent for it.
      if (!run || !passes || !ACTIVE_RUN.includes(run.status)) return false;
      const checks = (run.proof ?? []).filter((p): p is JobCheckProof => p.kind === "check");
      const check = checks.at(-1);
      if (check && check.at !== null) {
        if (!check.error || !RERUN.has(check.error) || Date.now() - Date.parse(checks[0]!.startedAt) > RERUN_FOR_MS) return false;
        const wait = Date.parse(check.at) + RERUN_MS - Date.now();
        if (wait > 0) {
          this.wake(runId, `rerun:${check.requestId}`, wait);
          return true;
        }
        // Its runner had time to come back: a new check, as the first one was sent.
      } else if (check) {
        const left = Date.parse(check.startedAt) + passes.minutes * 60_000 + GRACE_MS - Date.now();
        if (left > 0) {
          if (!this.asked.has(check.requestId)) this.wake(runId, check.requestId, left);
          return true;
        }
        await setCheck(tx, runId, check.requestId, { ...check, error: CHECK_LOST, at: new Date().toISOString() });
        return false;
      }
      // Its organization refused: no check starts, as no Tool or Data step does; the Job waits and looks again (a restart's `recover` too).
      if (await this.host.refused(tx, runId)) return "refused" as const;
      if ("trial" in run.trigger && run.trigger.trial) {
        const at = new Date().toISOString();
        await addProof(tx, runId, [
          {
            kind: "check",
            requestId: newId("req"),
            runnerId: null,
            repository: passes.repository,
            branch: passes.branch,
            sha: null,
            passed: null,
            startedAt: at,
            at,
            error: CHECK_NOT_IN_TRIAL,
          },
        ]);
        return false;
      }
      const [step] = await tx
        .select({ runnerId: stepRuns.runnerId })
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId)))
        .orderBy(desc(stepRuns.startedAt))
        .limit(1);
      // A cloud session's step names no runner of the workspace's: none runs its check.
      const runnerId = step?.runnerId && step.runnerId !== CLOUD_SOURCE ? step.runnerId : null;
      const now = new Date().toISOString();
      const item: JobCheckProof = {
        ...{ kind: "check", requestId: newId("req"), runnerId, repository: passes.repository, branch: passes.branch },
        ...{ sha: null, passed: null, startedAt: now, at: null },
      };
      if (!runnerId) {
        await addProof(tx, runId, [{ ...item, error: NO_RUNNER, at: now }]);
        return false;
      }
      await addProof(tx, runId, [item]);
      await this.shown(tx, runId, out);
      return { runnerId, requestId: item.requestId, passes, startedAt: now };
    });
    this.host.publish(out);
    if (send === "refused") {
      this.wake(runId, `refused:${runId}`, REFUSED_RETRY_MS);
      return true;
    }
    if (typeof send !== "object") return send ?? false;
    const { runnerId, requestId, passes, startedAt } = send;
    const msg = { type: "check.run" as const, requestId, ...passes, timeoutMs: passes.minutes * 60_000 };
    this.asked.add(requestId);
    const ask = this.shared.adapter.runCheck ? this.shared.adapter.runCheck(runnerId, msg) : Promise.reject(new Error("no runner adapter"));
    this.shared.keep(
      ask
        .then(
          (reply) => this.settle(runId, requestId, reply),
          (err: unknown) => {
            logError("runner check lost", err, { runnerId });
            return this.settle(runId, requestId, { type: "check.ran", requestId, durationMs: 0, error: CHECK_LOST });
          },
        )
        // A reply that couldn't be recorded (the database, say): the Job looks again at the check's deadline, from its start.
        .catch((err: unknown) => {
          logError("runner check not recorded", err, { runnerId });
          this.wake(runId, requestId, Math.max(0, Date.parse(startedAt) + passes.minutes * 60_000 + GRACE_MS - Date.now()));
        })
        .finally(() => this.asked.delete(requestId)),
    );
    return true;
  }

  /** Advances the Job once its check is past its deadline, so that one no reply will reach ends as `CHECK_LOST`. */
  private wake(runId: string, requestId: string, ms: number) {
    if (this.woken.has(requestId)) return;
    this.woken.add(requestId);
    setTimeout(() => {
      this.woken.delete(requestId);
      this.shared.keep(inRunScope(this.shared.db, runId, () => this.host.advance(runId)));
    }, ms + 1000).unref();
  }

  /** As its Job is stopped (`Engine.stopIn`, under its lock): a check still running ends with it, and its reply is dropped. */
  async stopped(tx: Tx, runId: string): Promise<void> {
    const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
    const check = run?.proof?.findLast((p): p is JobCheckProof => p.kind === "check");
    if (check && check.at === null) await setCheck(tx, runId, check.requestId, { ...check, error: CHECK_STOPPED, at: new Date().toISOString() });
  }

  /** Records the runner's reply on its check, while that one still runs, then lets the Job end. */
  private async settle(runId: string, requestId: string, reply: CheckRanMessage): Promise<void> {
    const out: Out[] = [];
    const settled = await this.host.runTx(runId, async (tx) => {
      const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
      const check = run?.proof?.find((p): p is JobCheckProof => p.kind === "check" && p.requestId === requestId);
      if (!check || check.at !== null) return false;
      const passed = reply.error !== undefined ? null : reply.exitCode === 0 && !reply.timedOut;
      await setCheck(tx, runId, requestId, {
        ...check,
        sha: reply.sha ?? null,
        passed,
        ...(reply.exitCode !== undefined ? { exitCode: reply.exitCode } : {}),
        ...(reply.timedOut ? { timedOut: true } : {}),
        ...(reply.error !== undefined ? { error: KNOWN_ERRORS.has(reply.error) ? reply.error : CHECK_REFUSALS.notStarted } : {}),
        ...(reply.output ? { output: reply.output } : {}),
        at: new Date().toISOString(),
      });
      await this.shown(tx, runId, out);
      return true;
    });
    this.host.publish(out);
    if (settled) await this.host.advance(runId);
  }

  /** The run as its page shows it, with its proof as it is now. */
  private async shown(tx: Tx, runId: string, out: Out[]) {
    const [row] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (row) out.push({ type: "run", run: runView(row) });
  }
}
