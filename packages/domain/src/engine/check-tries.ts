import { type Answer, CHECK_REFUSALS, dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agents, type AnsweredBy, type JobCheckProof, questions, runs } from "../db/schema.ts";
import { setCheck } from "../jobs/proof.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";
import { meter } from "../telemetry/index.ts";
import type { PassesCheck } from "../triggers/model.ts";
import { CHECK_CAPPED, checkRuns, MAX_CHECK_RUNS, MORE_TRIES } from "../jobs/check-proof.ts";
import { can } from "../workspace/permissions.ts";
import { GITHUB_REFUSALS } from "../git/github-checks.ts";
import { addresseeOf } from "./addressee.ts";
import { guidanceText } from "./check-decider.ts";
import { CHECK_MOVED, CHECK_NOT_PUBLISHED, CHECK_STACK } from "./check-branch.ts";
import { EngineError } from "./errors.ts";
import { recordInteraction } from "./interactions.ts";
import { type QuestionRow, runBound } from "./views.ts";

// The correction loop of a trigger's "Done when" check (`runner-check.ts`): a failed check sends its agent a correction turn, up to
// its tries; then its person decides, in a Question, whether it gets more, is accepted without proof, or fails. A check that
// couldn't run (`error`) uses no try: the work is done, only its proof is missing, so its person decides at once whether it runs
// again, is accepted without proof, or fails.

export const TRIES_OPTIONS = {
  more: `Give it ${MORE_TRIES} more tries`,
  again: "Run the check again",
  accepted: "Accept without proof",
  failed: "Mark it failed",
} as const;

/** A check that couldn't run: the Job ran on no runner (`runner-check.ts`). */
export const CHECK_NO_RUNNER = "The check couldn't run: the Job ran on no runner.";
/** A check that can't run again, whatever its person says: none ran its Job, or its runners ran as many as one Job may. */
// Again, it would only be refused again: no runner, no check left, a repository the Job no longer runs to open, or a branch an
// ended Job won't publish again (GitHub finding it moved too: a rerun checks the same published commit).
const noRerun = (error: string | undefined, published = false) =>
  (published && error === GITHUB_REFUSALS.moved) ||
  error === CHECK_NO_RUNNER ||
  error === CHECK_CAPPED ||
  error === CHECK_REFUSALS.notOpened ||
  error === CHECK_REFUSALS.notHeld ||
  error === CHECK_NOT_PUBLISHED ||
  error === CHECK_MOVED ||
  error === CHECK_STACK;

const short = (sha: string | null) => (sha ?? "").slice(0, 7) || "unknown";

/** The correction turn its agent is sent: what failed, the end of its output (content, from the repository), and which try comes. */
export function correctionText(passes: PassesCheck, check: JobCheckProof, next: number, of: number): string {
  const what = check.timedOut ? `went past its time limit (${passes.minutes} min)` : `failed (exit code ${check.exitCode ?? 0})`;
  const lines = [
    check.github
      ? `Done when's check \`${passes.command}\` passed on commit ${short(check.sha)} of ${check.branch}, but GitHub's checks on it failed.`
      : `Done when's check \`${passes.command}\` ${what} on commit ${short(check.sha)} of ${check.branch}.`,
  ];
  if (check.output) {
    const tag = dataTag();
    lines.push(`${check.github ? "The checks that failed" : "The end of its output"}:\n${dataBlock(tag, check.output)}\n\n${dataRule(tag)}`);
  }
  // The agent its trigger names sent it back (`check-decider.ts`): its guidance, as its words.
  const sent = check.sentBack?.at(-1);
  if (sent) lines.push(guidanceText(sent));
  // The branch the Job publishes is checked on what it published: a fix only pushed is never checked.
  const publish = passes.published ? ", publish it with publish_branch" : "";
  lines.push(`Fix it, push to ${check.branch}${publish}, and finish again. Try ${next} of ${of}.`);
  return lines.join("\n\n");
}

/**
 * Asks the Job's person what comes of a check that still fails at the end of its tries, or when its limit per Job stopped the
 * correction (`limitMicros`), or of one that couldn't run: a Question on the run, never routed on, which keeps it waiting (`syncWaiting`) and holds nothing.
 */
export async function askAtEnd(
  tx: Tx,
  runId: string,
  passes: PassesCheck,
  check: JobCheckProof,
  {
    used,
    limitMicros,
    more = true,
    capped = false,
    line,
  }: { used: number; limitMicros: number | null; more?: boolean; capped?: boolean; /** What its decider does (`check-decider.ts`). */ line?: string },
): Promise<QuestionRow> {
  // Its person, or past them only someone who sets budgets: who may decide (`settleTries`).
  const addresseeId = await addresseeOf(tx, runId, { decides: true });
  const [run] = await tx.select({ agent: agents.name, proof: runs.proof }).from(runs).leftJoin(agents, eq(agents.id, runs.agentId)).where(eq(runs.id, runId));
  const agent = run?.agent ?? "The agent";
  const result = check.github
    ? "passes, but GitHub's checks on it fail"
    : check.timedOut
      ? `went past its time limit (${passes.minutes} min)`
      : `fails (exit code ${check.exitCode ?? 0})`;
  // One that couldn't run used no try: the work is done, only its proof is missing. Its reason is one of the fixed sentences.
  const ran = check.passed === false;
  const body = [
    ran
      ? `${agent} delivered commit ${short(check.sha)} on ${check.branch}. Its check ${result}. It stopped trying.`
      : `${agent} finished its work${check.branch ? ` on ${check.branch}` : ""}, but its check couldn't run, so it has no proof. ${check.error ?? ""} No try was used.`,
    ...(limitMicros !== null
      ? [`Correcting stopped: this Job reached its limit per Job ($${(limitMicros / 1_000_000).toFixed(2)}). Raise the limit or decide below.`]
      : []),
    ...(capped && ran ? [`Correcting stopped: its runners ran its ${MAX_CHECK_RUNS} checks, as many as one Job may.`] : []),
    ...(line ? [line] : []),
  ].join(" ");
  const [q] = await tx
    .insert(questions)
    .values({
      id: newId("q"),
      ownerId: addresseeId,
      addresseeId,
      runId,
      placement: "notifications",
      kind: "question",
      route: null,
      answerBy: null,
      payload: {
        kind: "choice",
        questions: [
          {
            question: body,
            header: ran ? `Tests still fail after ${used} ${used === 1 ? "try" : "tries"}` : "The check couldn't run",
            options: [
              ...(ran && more
                ? [{ label: TRIES_OPTIONS.more, description: `Its agent gets ${MORE_TRIES} more tries to fix it.` }]
                : ran || noRerun(check.error, passes.published) || checkRuns(run?.proof) >= MAX_CHECK_RUNS
                  ? []
                  : [{ label: TRIES_OPTIONS.again, description: "Dispand runs the check once more on the branch's latest commit." }]),
              { label: TRIES_OPTIONS.accepted, description: "The Job succeeds and shows 'Accepted without proof by you'." },
              { label: TRIES_OPTIONS.failed, description: "The Job fails, with the check it missed." },
            ],
            multiSelect: false,
          },
        ],
      },
      status: "pending",
    })
    .returning();
  const question = runBound(q!);
  await recordInteraction(tx, question, "created");
  meter("engine").counter("dispand.questions.opened").add(1, { "dispand.question.kind": "question" });
  return question;
}

/**
 * An answer to an end-of-tries Question (`askAtEnd`), in its transaction, its run locked: recorded on its check. Only the person
 * the Job runs for, or a manager of its workspace, decides; never an agent. Words of their own pick none: they are asked again.
 * True when the Job goes on (its run advances once committed).
 */
export async function settleTries(tx: Tx, q: QuestionRow, answer: Answer, by: AnsweredBy | undefined): Promise<boolean> {
  if (q.kind !== "question" || q.payload.kind !== "choice") return false;
  const [run] = await tx
    .select({ proof: runs.proof, workspaceId: runs.workspaceId, ownerId: runs.ownerId, agentId: runs.agentId, trigger: runs.trigger })
    .from(runs)
    .where(eq(runs.id, q.runId));
  const check = run?.proof?.find((p): p is JobCheckProof => p.kind === "check" && p.asking === q.id);
  if (!run || !check) return false;
  // The Job's person, or who sets budgets in its workspace now (read here): holding the Question isn't enough.
  if (by?.type !== "user" || ((await addresseeOf(tx, q.runId, { decides: true })) !== by.userId && !(await can(tx, run.workspaceId, by.userId, "budgets"))))
    throw new EngineError("FORBIDDEN", message("questions.answer.jobPersonOnly"));
  const said = answer.kind === "choice" ? answer.answers[q.payload.questions[0]!.question] : undefined;
  const label = Array.isArray(said) ? said[0] : said;
  // Only an option this Question offered: the same words typed as their own pick none.
  const offered = q.payload.questions[0]!.options.some((o) => o.label === label);
  const picked = offered ? (Object.keys(TRIES_OPTIONS) as (keyof typeof TRIES_OPTIONS)[]).find((k) => TRIES_OPTIONS[k] === label) : undefined;
  const { asking: _, ...rest } = check;
  const at = new Date().toISOString();
  const passes = "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
  // Words of their own decide nothing: refused, so the Question still waits for one of its options.
  if (!picked) throw new EngineError("INVALID", message("questions.answer.pickOne"));
  // An imported Job keeps no command (`imports/values.ts`), one that ran on no runner has none to run it, and one at its cap of
  // runs may run no more: nothing can run again, so only accepting or failing it decides.
  // One that couldn't run (GitHub's checks not read, say) after its last allowed run: running it again would only be refused.
  if (
    (!passes || noRerun(check.error, passes.published) || (picked === "again" && checkRuns(run.proof) >= MAX_CHECK_RUNS)) &&
    (picked === "more" || picked === "again")
  )
    throw new EngineError("INVALID", message("questions.answer.noCheckHere"));
  await setCheck(
    tx,
    q.runId,
    check.requestId,
    picked === "more"
      ? { ...rest, more: (check.more ?? 0) + 1 }
      : picked === "again"
        ? { ...rest, retried: true }
        : { ...rest, decided: { outcome: picked, by: by.userId, at } },
  );
  // Who chose what, for which Job: never the Question's words. Marked failed, the Job's own `job.failed` row follows.
  const action = { accepted: "job.acceptedWithoutProof", more: "job.checkMoreTries", again: "job.checkRunAgain", failed: null } as const;
  if (action[picked])
    await recordAudit(tx, {
      workspaceId: run.workspaceId,
      ownerId: run.ownerId,
      actor: { type: "user", userId: by.userId },
      agentId: run.agentId,
      jobId: q.runId,
      action: action[picked],
      resource: { type: "job", id: q.runId },
      details: { questionId: q.id },
    });
  return true;
}

/** Whether `q` is a check's end-of-tries Question (`askAtEnd`): only who may decide it receives it (`QuestionFlow.readdress`). */
export async function asksTries(tx: Tx, q: Pick<QuestionRow, "id" | "runId">): Promise<boolean> {
  const [run] = await tx.select({ proof: runs.proof }).from(runs).where(eq(runs.id, q.runId));
  return !!run?.proof?.some((p) => p.kind === "check" && p.asking === q.id);
}

/**
 * The trigger's decider sends the Job back at the end of its tries (`decide_check`), in its transaction, its run locked: the same
 * tries a person's Give it more tries adds, with its guidance for the next correction turn, and its Question answered as the
 * agent's. Null when it may no longer: its Question was decided meanwhile, or no more tries can be given (no check left to run).
 */
export async function sendBack(tx: Tx, q: QuestionRow, by: { agentId: string; runId: string; name: string }, guidance: string): Promise<QuestionRow | null> {
  const [run] = await tx
    .select({ proof: runs.proof, workspaceId: runs.workspaceId, ownerId: runs.ownerId, trigger: runs.trigger })
    .from(runs)
    .where(eq(runs.id, q.runId));
  const check = run?.proof?.find((p): p is JobCheckProof => p.kind === "check" && p.asking === q.id);
  const passes = run && "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
  if (!run || !check || check.passed !== false || !passes || q.status !== "pending" || q.payload.kind !== "choice") return null;
  // Only while its person could still give more tries: the option is on their Question.
  const question = q.payload.questions[0]!;
  if (!question.options.some((o) => o.label === TRIES_OPTIONS.more)) return null;
  const at = new Date();
  const { asking: _, ...rest } = check;
  const sent = { ...by, at: at.toISOString(), sha: check.sha, ...(check.exitCode === undefined ? {} : { exitCode: check.exitCode }), guidance };
  await setCheck(tx, q.runId, check.requestId, { ...rest, more: (check.more ?? 0) + 1, sentBack: [...(check.sentBack ?? []), sent] });
  const answeredBy: AnsweredBy = { type: "agent", ...by };
  const [answered] = await tx
    .update(questions)
    .set({ status: "answered", answer: { kind: "choice", answers: { [question.question]: TRIES_OPTIONS.more } }, answeredAt: at, answeredBy })
    .where(and(eq(questions.id, q.id), eq(questions.status, "pending")))
    .returning();
  if (!answered) return null;
  const settled = runBound(answered);
  await recordInteraction(tx, settled, "answered", { type: "job", runId: by.runId });
  // Which agent and Job sent it back, for which Job and Question: never its guidance.
  await recordAudit(tx, {
    workspaceId: run.workspaceId,
    ownerId: run.ownerId,
    actor: { type: "job", runId: by.runId },
    jobId: q.runId,
    action: "job.checkSentBack",
    resource: { type: "job", id: q.runId },
    details: { questionId: q.id },
  });
  return settled;
}
