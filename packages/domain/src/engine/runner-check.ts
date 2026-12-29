import { CHECK_MINUTES, CHECK_REFUSALS, type CheckRanMessage, dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { OPEN_STEP } from "./step-status.ts";
import type { Db, Tx } from "../db/client.ts";
import { type JobCheckProof, type JobProof, runs, stepRuns } from "../db/schema.ts";
import { addProof, setCheck } from "../jobs/proof.ts";
import { newId } from "../ids.ts";
import { ACTIVE_RUN } from "./discovery.ts";
import { logError } from "../log.ts";
import { inRunScope } from "../db/scope.ts";
import { CLOUD_SOURCE, type HarnessAdapter } from "./harness.ts";
import { type Out, questionView, runView } from "./views.ts";
import { askAtEnd, CHECK_NO_RUNNER, correctionText } from "./check-tries.ts";
import { CHECK_CAPPED, checkRuns, endChecks, MAX_CHECK_RUNS, triesCount } from "../jobs/check-proof.ts";
import { writeWaitOver } from "./waits.ts";
import { isConversation } from "../platform/manager-items.ts";
import type { PassesCheck } from "../triggers/model.ts";
import { jobLimitOf } from "../spending/reservations.ts";
import { markSteered } from "./steering.ts";
import { recordAudit } from "../audit/record.ts";
import { checkRoute, checkTokenOf } from "../git/check-token.ts";
import type { SecretBox } from "../secrets.ts";
import { CHECK_MOVED, CHECK_STACK, checkTarget } from "./check-branch.ts";

// A trigger's "Done when" check on a commit (`passes`): as a Job that ended well is about to succeed, its runner checks the
// branch's commit, cloned from its repository, anonymously or through the Git gateway (`check.run`); the Job stays running ("Checking…") until the reply, which is
// recorded as proof, then ends as `checkResult` says. A failed one sends its agent a correction turn, up to its tries, then asks
// its person (`check-tries.ts`). While it works, its agent may run the same check itself (`check_now`): an early check, whose
// result comes to its session as a message and which its end never goes by. One Job's runners run `MAX_CHECK_RUNS` at most.

/** What the Job is told when no reply came: offline, gone, timed out, or lost with this server. */
export const CHECK_LOST = "The check couldn't run: no answer came from its runner.";
export { CHECK_CAPPED, CHECK_NO_RUNNER };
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
/** What a call of `check_now` is told when it can't run one now. */
export const CHECK_NOW_REFUSALS = {
  over: "This Job is over",
  conversation: "A conversation runs no check: only a Job of a trigger with a Done when check does",
  none: "This Job's trigger has no Done when check to run",
  trial: "A trial of the trigger runs no check",
  running: "A check of this Job is running already: its result comes to you as a message",
  capped: `This Job ran its ${MAX_CHECK_RUNS} checks already: finish, and its person decides`,
  noRunner: "This Job runs on no runner of the workspace's that can run its check",
  notPublished: "Its check runs on the branch this Job publishes: publish it with publish_branch first",
  stack: "Its check runs on one branch this Job publishes: its last publish_branch sent several together, so none can stand for them",
} as const;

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

/** A correction turn given (`Host.correct`): its step, the session to stop once committed, and whether it took a place. */
export type CorrectionTurn = { stepId: string; sessionId: string; runnerId: string; got: "working" | "queued" };

type Host = {
  advance(runId: string): Promise<void>;
  runTx<T>(runId: string, work: (tx: Tx) => Promise<T>): Promise<T | undefined>;
  publish(out: Out[]): void;
  /** Whether the install refuses the Job's organization now (`refusedRun`): no check starts for it meanwhile. */
  refused(tx: Tx, runId: string): Promise<boolean>;
  /** The Job's last step goes on with a correction turn (`Engine.correct`); null when none can take one. */
  correct(tx: Tx, runId: string, text: string, out: Out[]): Promise<CorrectionTurn | null>;
  /** Once committed: its old session stopped, and its turn handed a place. */
  corrected(turn: CorrectionTurn): Promise<void>;
  /** The run's status as its pending Questions say (`Engine.syncWaiting`). */
  syncWaiting(tx: Tx, runId: string, out: Out[]): Promise<void>;
  /** Once committed: what its step's session is owed goes to it (`Engine.ask`). */
  ask(stepId: string): void;
};

export class RunnerChecks {
  /** Checks this process asked for and waits on; one it didn't (a restart since) gets a wake-up at its deadline. */
  private readonly asked = new Set<string>();
  private readonly woken = new Set<string>();

  constructor(
    private readonly shared: { db: Db; adapter: HarnessAdapter; keep: (work: Promise<void>) => void; secrets?: SecretBox | undefined },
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
      if (!run || !ACTIVE_RUN.includes(run.status)) return false;
      const checks = endChecks(run.proof);
      const check = checks.at(-1);
      // Its person's Question still waits, an imported Job's too (which has no command any more): it waits on.
      if (check?.asking && !check.decided) return true;
      if (!passes) return false;
      // Failed, and its agent not yet told: a correction, or its person's Question. Told already, it finished again: a new check.
      if (check?.passed === false && !check.corrected) return this.decide(tx, runId, passes, checks, out);
      // Its correction still runs (another advance read its step before it went on): its next check waits for its finish.
      if (check?.passed === false && !(await this.finishedAgain(tx, runId))) return true;
      if (check?.passed) return false;
      // A trial's runs none: nobody started a Job to run the branch's code. Any other that couldn't run: its person decides,
      // once it ran again by itself as long as it may (`RERUN`). One its person had run again: a new check, at once.
      if (check && check.at !== null && check.passed === null && !check.retried) {
        if (check.error === CHECK_NOT_IN_TRIAL) return false;
        // Reruns count from this try's first check: the one after its last failure, or the last one its person had run again.
        const first = checks[checks.findLastIndex((c) => c.passed === false || c.retried) + 1]!;
        const rerun = !!check.error && RERUN.has(check.error) && Date.now() - Date.parse(first.startedAt) <= RERUN_FOR_MS;
        if (!rerun) return this.decide(tx, runId, passes, checks, out);
        const wait = Date.parse(check.at) + RERUN_MS - Date.now();
        if (wait > 0) {
          this.wake(runId, `rerun:${check.requestId}`, wait);
          return true;
        }
        // Its runner had time to come back: a new check, as the first one was sent.
      } else if (check?.at === null) {
        const left = Date.parse(check.startedAt) + passes.minutes * 60_000 + GRACE_MS - Date.now();
        if (left > 0) {
          if (!this.asked.has(check.requestId)) this.wake(runId, check.requestId, left);
          return true;
        }
        // Lost with this server (a restart since): as a lost reply, its person decides.
        const lost = { ...check, error: CHECK_LOST, at: new Date().toISOString() };
        await setCheck(tx, runId, check.requestId, lost);
        return this.decide(tx, runId, passes, [...checks.slice(0, -1), lost], out);
      }
      // Its agent's early check still runs: its end's waits for it, one check at a time, and goes once it answers (`tell`).
      const early = await this.earlyLeft(tx, runId, run.proof, passes.minutes);
      if (early !== null) {
        this.wake(runId, `early:${runId}`, early);
        return true;
      }
      // Its organization refused: no check starts, as no Tool or Data step does; the Job waits and looks again (a restart's `recover` too).
      if (await this.host.refused(tx, runId)) return "refused" as const;
      const found = checkTarget(passes, run.proof);
      const target = "refused" in found ? null : found;
      if ("trial" in run.trigger && run.trigger.trial) {
        const at = new Date().toISOString();
        await addProof(tx, runId, [
          {
            kind: "check",
            requestId: newId("req"),
            runnerId: null,
            repository: passes.repository,
            // None ran: a branch its agent published, its own choice, isn't kept for it.
            branch: passes.branch ?? "",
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
        ...{ kind: "check", requestId: newId("req"), runnerId, repository: passes.repository, branch: target?.branch ?? "" },
        ...{ sha: null, ...(target?.sha ? { expected: target.sha } : {}), passed: null, startedAt: now, at: null },
      };
      // Nothing to check, none can run it, or its runners ran as many as one Job may: its person decides, as for any check that
      // couldn't run (accept or fail: running it again can't help).
      const refusal = "refused" in found ? found.refused : !runnerId ? NO_RUNNER : checkRuns(run.proof) >= MAX_CHECK_RUNS ? CHECK_CAPPED : null;
      if (refusal) {
        const none = { ...item, error: refusal, at: now };
        await addProof(tx, runId, [none]);
        return this.decide(tx, runId, passes, [...checks, none], out);
      }
      await addProof(tx, runId, [item]);
      await this.shown(tx, runId, out);
      return { runnerId: runnerId!, requestId: item.requestId, passes, branch: item.branch, startedAt: now };
    });
    this.host.publish(out);
    if (typeof send === "object" && "turn" in send) {
      await this.host.corrected(send.turn);
      return true;
    }
    if (send === "refused") {
      this.wake(runId, `refused:${runId}`, REFUSED_RETRY_MS);
      return true;
    }
    if (typeof send !== "object") return send ?? false;
    this.sendCheck(runId, send);
    return true;
  }

  /** Sends a check recorded as running to its runner; its reply, or its loss, is recorded on it (`settle`). */
  private sendCheck(
    runId: string,
    { runnerId, requestId, passes, branch, startedAt }: { runnerId: string; requestId: string; passes: PassesCheck; branch: string; startedAt: string },
  ) {
    const { command, repository, minutes } = passes;
    const msg = { type: "check.run" as const, requestId, command, repository, branch, minutes, timeoutMs: minutes * 60_000 };
    this.asked.add(requestId);
    const refused = (error: string): CheckRanMessage => ({ type: "check.ran", requestId, durationMs: 0, error });
    const ask = (async () => {
      const { adapter, secrets } = this.shared;
      if (!adapter.runCheck) throw new Error("no runner adapter");
      // Through the Git gateway, narrowed, once the Job holds private code or checks a branch it pushed (`check-token.ts`). Read under
      // the run's lock with the check itself: one its Job's stop ended meanwhile is sent nowhere (its reply would be dropped).
      const route = await this.host.runTx(runId, async (tx) => {
        const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
        if (!run?.proof?.some((p) => p.kind === "check" && p.requestId === requestId && p.at === null)) return "ended" as const;
        return checkRoute(tx, runId, { repository, branch });
      });
      if (route === undefined || route === "ended") return refused(CHECK_STOPPED);
      if (route === "notOpened") return refused(CHECK_REFUSALS.notOpened);
      if (!route) return adapter.runCheck(runnerId, msg);
      // shortcut: only a test engine has no secrets, and runs no check through the gateway.
      if (!secrets) return refused(CHECK_REFUSALS.notStarted);
      return adapter.runCheck(runnerId, {
        ...msg,
        repository: route.repository,
        gateway: { token: checkTokenOf(secrets, runId, requestId), narrow: route.narrow },
      });
    })();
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
  }

  /**
   * `check_now`: its agent runs its trigger's check while it works, on the branch's latest commit. Recorded as an early check (it
   * only tells its agent: its end goes by none), sent to the runner its step runs on; its result comes to its session as a message
   * (`settle`). Refused in a conversation, without a check, in a trial, while one runs, past `MAX_CHECK_RUNS`, or on no runner.
   */
  async checkNow(runId: string): Promise<{ ok: true; minutes: number } | { ok: false; error: string }> {
    const out: Out[] = [];
    const done = await this.host.runTx(runId, async (tx) => {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (!run || !ACTIVE_RUN.includes(run.status)) return CHECK_NOW_REFUSALS.over;
      if (run.conversationId || (await isConversation(tx, runId))) return CHECK_NOW_REFUSALS.conversation;
      const passes = "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
      if (!passes) return CHECK_NOW_REFUSALS.none;
      if ("trial" in run.trigger && run.trigger.trial) return CHECK_NOW_REFUSALS.trial;
      if (run.proof?.some((p) => p.kind === "check" && p.at === null && !p.early)) return CHECK_NOW_REFUSALS.running;
      if ((await this.earlyLeft(tx, runId, run.proof, passes.minutes)) !== null) return CHECK_NOW_REFUSALS.running;
      if (checkRuns(run.proof) >= MAX_CHECK_RUNS) return CHECK_NOW_REFUSALS.capped;
      const target = checkTarget(passes, run.proof);
      if ("refused" in target) return target.refused === CHECK_STACK ? CHECK_NOW_REFUSALS.stack : CHECK_NOW_REFUSALS.notPublished;
      const [step] = await tx
        .select({ runnerId: stepRuns.runnerId })
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId), inArray(stepRuns.status, OPEN_STEP)))
        .orderBy(desc(stepRuns.startedAt))
        .limit(1);
      if (!step?.runnerId || step.runnerId === CLOUD_SOURCE) return CHECK_NOW_REFUSALS.noRunner;
      const now = new Date().toISOString();
      const item: JobCheckProof = {
        ...{ kind: "check", requestId: newId("req"), runnerId: step.runnerId, repository: passes.repository, branch: target.branch },
        ...{ sha: null, ...(target.sha ? { expected: target.sha } : {}), passed: null, startedAt: now, at: null, early: true },
      };
      await addProof(tx, runId, [item]);
      // Its Audit row, in the transaction that records it, before its runner gets it: which runner runs the Job's command.
      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        ownerId: run.ownerId,
        actor: { type: "job", runId },
        agentId: run.agentId,
        jobId: runId,
        action: "job.checkNow",
        resource: { type: "job", id: runId },
        details: { runnerId: step.runnerId },
      });
      await this.shown(tx, runId, out);
      return { runnerId: step.runnerId, requestId: item.requestId, passes, branch: target.branch, startedAt: now };
    });
    this.host.publish(out);
    if (typeof done !== "object") return { ok: false, error: done ?? CHECK_NOW_REFUSALS.over };
    this.sendCheck(runId, done);
    return { ok: true, minutes: done.passes.minutes };
  }

  /**
   * A failed check its agent wasn't told of, or one that couldn't run: decided by its person (accepted or failed: the Job ends as
   * `checkResult` says), waiting for them, for a failed one a correction turn while tries are left and its limit per Job has room,
   * else its person's Question (`askAtEnd`). A correction no session can take (its transcript gone, say) asks too.
   */
  private async decide(tx: Tx, runId: string, passes: PassesCheck, checks: JobCheckProof[], out: Out[]) {
    const check = checks.at(-1)!;
    if (check.decided) return false;
    if (check.asking) return true;
    const { used, allowed } = triesCount(checks, passes);
    // Its runners ran as many checks as one Job may: a correction's next check couldn't run, so none is given, nor more tries.
    const [row] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
    const capped = checkRuns(row?.proof) >= MAX_CHECK_RUNS;
    if (check.passed !== false) return this.ask(tx, runId, { passes, check, used, limitMicros: null }, out);
    const [last] = await tx
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId)))
      .orderBy(desc(stepRuns.startedAt))
      .limit(1);
    const limit = last ? await jobLimitOf(tx, last.id) : null;
    const spent = limit !== null && limit.spentMicros >= limit.limitMicros;
    if (used < allowed && !spent && !capped) {
      const turn = await this.host.correct(tx, runId, correctionText(passes, check, used + 1, allowed), out);
      if (turn) {
        // Its failure and output are the repository's, which whoever may push to the branch writes: outside text, so the Job is
        // steered in the transaction that gives the turn, before its session gets it; its resume starts steered (`launchHere`).
        await markSteered(tx, runId, "check-output");
        await setCheck(tx, runId, check.requestId, { ...check, corrected: true });
        await this.shown(tx, runId, out);
        return { turn };
      }
      // No session can take one (its transcript gone, say): more tries would change nothing, so they aren't offered.
      return this.ask(tx, runId, { passes, check, used, limitMicros: null, more: false }, out);
    }
    return this.ask(tx, runId, { passes, check, used, limitMicros: spent ? limit.limitMicros : null, more: !capped, capped }, out);
  }

  /**
   * Its agent's early check still running (`check_now`): how long it may still answer. One past its time limit and `GRACE_MS`,
   * lost with this server (a restart since), ends as `CHECK_LOST`: none is left then.
   */
  private async earlyLeft(tx: Tx, runId: string, proof: JobProof[] | null, minutes: number): Promise<number | null> {
    const open = (proof ?? []).find((p): p is JobCheckProof => p.kind === "check" && !!p.early && p.at === null);
    if (!open) return null;
    const left = Date.parse(open.startedAt) + minutes * 60_000 + GRACE_MS - Date.now();
    if (left > 0) return left;
    await setCheck(tx, runId, open.requestId, { ...open, error: CHECK_LOST, at: new Date().toISOString() });
    return null;
  }

  /** Whether the Job's runner step, read under its run's lock, finished again since its correction went: no other open step. */
  private async finishedAgain(tx: Tx, runId: string): Promise<boolean> {
    const [open] = await tx
      .select({ id: stepRuns.id })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId), inArray(stepRuns.status, OPEN_STEP)))
      .limit(1);
    return !open;
  }

  /** Its person's Question about `check` (`askAtEnd`), recorded on it; the Job waits on it. */
  private async ask(
    tx: Tx,
    runId: string,
    at: { passes: PassesCheck; check: JobCheckProof; used: number; limitMicros: number | null; more?: boolean; capped?: boolean },
    out: Out[],
  ) {
    const { passes, check, ...rest } = at;
    const q = await askAtEnd(tx, runId, passes, check, rest);
    await setCheck(tx, runId, check.requestId, { ...check, asking: q.id });
    out.push({ type: "question", question: questionView(q) });
    await this.host.syncWaiting(tx, runId, out);
    return true;
  }

  /**
   * A correction turn whose transcript is gone (`cannot-resume`), in its run's lock: its check is no longer corrected, so the
   * Job's next `waits` asks its person (no session can take another turn) rather than failing it. False for any other step.
   */
  async uncorrected(tx: Tx, runId: string): Promise<boolean> {
    const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
    const check = endChecks(run?.proof).at(-1);
    if (check?.passed !== false || !check.corrected) return false;
    const { corrected: _, ...rest } = check;
    await setCheck(tx, runId, check.requestId, rest);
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

  /**
   * As its Job is stopped or fails (`Engine.stopIn`, `Engine.fail`, under its lock): a check still running, early or not,
   * ends with it, and its reply is dropped. Once committed, its runner is told to remove it (`out`).
   */
  async stopped(tx: Tx, runId: string, out: Out[]): Promise<void> {
    const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
    for (const check of (run?.proof ?? []).filter((p): p is JobCheckProof => p.kind === "check" && p.at === null)) {
      await setCheck(tx, runId, check.requestId, { ...check, error: CHECK_STOPPED, at: new Date().toISOString() });
      if (check.runnerId) out.push({ type: "checkStop", runnerId: check.runnerId, requestId: check.requestId });
    }
  }

  /** Records the runner's reply on its check, while that one still runs, then lets the Job end; an early one's goes to its agent. */
  private async settle(runId: string, requestId: string, reply: CheckRanMessage): Promise<void> {
    const out: Out[] = [];
    const settled = await this.host.runTx(runId, async (tx): Promise<boolean | { told: string }> => {
      const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, runId));
      const check = run?.proof?.find((p): p is JobCheckProof => p.kind === "check" && p.requestId === requestId);
      if (!check || check.at !== null) return false;
      // The branch the Job publishes, found at another commit than it published: what ran proves nothing about the Job's work.
      const moved = !!check.expected && reply.error === undefined && reply.sha !== check.expected;
      const passed = reply.error !== undefined ? null : reply.exitCode === 0 && !reply.timedOut;
      const ran: JobCheckProof = moved
        ? { ...check, sha: reply.sha ?? null, passed: null, error: CHECK_MOVED, at: new Date().toISOString() }
        : {
            ...check,
            sha: reply.sha ?? null,
            passed,
            ...(reply.exitCode !== undefined ? { exitCode: reply.exitCode } : {}),
            ...(reply.timedOut ? { timedOut: true } : {}),
            ...(reply.error !== undefined ? { error: KNOWN_ERRORS.has(reply.error) ? reply.error : CHECK_REFUSALS.notStarted } : {}),
            ...(reply.output ? { output: reply.output } : {}),
            at: new Date().toISOString(),
          };
      await setCheck(tx, runId, requestId, ran);
      await this.shown(tx, runId, out);
      return check.early ? this.tell(tx, runId, ran, out) : true;
    });
    this.host.publish(out);
    if (typeof settled === "object") this.host.ask(settled.told);
    else if (settled) await this.host.advance(runId);
  }

  /**
   * An early check's result, to the session of its Job's step still at work: a message it is owed (as a wait's end is), which
   * goes into its turn. Its output is the repository's, which whoever may push to the branch writes: outside text, so the Job is
   * steered in the same transaction, before its session gets it (a session started unsteered is resumed steered first:
   * `Delivery.steeredFirst`). A step that finished meanwhile is told nothing: its end's own check, which waited for it, goes now.
   */
  private async tell(tx: Tx, runId: string, check: JobCheckProof, out: Out[]): Promise<boolean | { told: string }> {
    const [run] = await tx.select({ trigger: runs.trigger }).from(runs).where(eq(runs.id, runId));
    const passes = run && "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
    const [step] = await tx
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.runnerId), inArray(stepRuns.status, OPEN_STEP)))
      .orderBy(desc(stepRuns.startedAt))
      .limit(1);
    if (!passes) return false;
    if (!step) return true;
    if (check.output) await markSteered(tx, runId, "check-output");
    await writeWaitOver(tx, step, earlyText(passes, check), out);
    return { told: step.id };
  }

  /** The run as its page shows it, with its proof as it is now. */
  private async shown(tx: Tx, runId: string, out: Out[]) {
    const [row] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (row) out.push({ type: "run", run: runView(row) });
  }
}

/** What an early check (`check_now`) tells its agent: its outcome on which commit, and the end of its output (content, from the repository). */
export function earlyText(passes: PassesCheck, check: JobCheckProof): string {
  const sha = (check.sha ?? "").slice(0, 7) || "unknown";
  const what =
    check.error !== undefined
      ? check.error
      : check.passed
        ? `passed on commit ${sha} of ${check.branch}.`
        : check.timedOut
          ? `went past its time limit (${passes.minutes} min) on commit ${sha} of ${check.branch}.`
          : `failed (exit code ${check.exitCode ?? 0}) on commit ${sha} of ${check.branch}.`;
  const lines = [`Your check_now: Done when's check \`${passes.command}\` ${check.error !== undefined ? `didn't run. ${what}` : what}`];
  if (check.output) {
    const tag = dataTag();
    lines.push(`The end of its output:\n${dataBlock(tag, check.output)}\n\n${dataRule(tag)}`);
  }
  lines.push("It counts for nothing: your Job's own check runs once you finish.");
  return lines.join("\n\n");
}
