import { openToAllAt } from "../access/kinds.ts";
import { ownersAlone } from "../access/settings.ts";
import { dataBlock, dataRule, dataTag } from "@dispand/runner-protocol";
import { z } from "zod";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, events, type JobCheckProof, questions, runs, stepRuns, triggers } from "../db/schema.ts";
import { stepsWhere } from "../spending/scopes.ts";
import type { PassesCheck } from "../triggers/model.ts";
import { StorableText } from "../text.ts";
import { endChecks, MORE_TRIES, triesCount } from "../jobs/check-proof.ts";
import { addresseeOf } from "./addressee.ts";
import { chainAgents } from "./consults.ts";
import type { QuestionRow } from "./views.ts";

// The agent a trigger names to decide first when its Done when check still fails at the end of its tries (`passes.decider`): a
// consult Dispand opens beside its person's Question (`Consulting.openDecision`), whose Job may only send the Job back with
// guidance or leave it to its person (`decide_check`). Accepting without proof and failing it stay a person's (`settleTries`).
// Read at each use from the trigger as it is now, so clearing it takes effect at once.

/** How long the deciding agent has before the Question is its person's alone, pushed to them. */
export const DECISION_MINUTES = 60;
export const GUIDANCE_MAX = 2000;
export const REASON_MAX = 500;

/** The line the person's Question carries about its decider, replaced as the decision ends. */
export const DECISION_LINES = {
  looking: (name: string) => `${name} is looking at this. You can still decide.`,
  left: (name: string, reason: string) => `${name} left it to you: ${reason}`,
  late: (name: string) => `${name} didn't decide in time.`,
  ended: (name: string) => `${name} didn't decide.`,
  refused: (name: string, why: string) => `${name} couldn't look at this: ${why}`,
  tookPart: (name: string) => `${name} took part in this work, so it didn't look at it.`,
  takenBack: (name: string) => `${name} no longer decides for this trigger.`,
};

/** Why an agent named may not decide a Job now, in the person's words, or "tookPart"; null when it may. */
export type DeciderProblem = null | string;

/** A trigger's decider as the trigger names it now, for its Job `runId`: none on a private trigger, nor a private or deleted agent. */
export async function deciderFor(db: Db | Tx, runId: string): Promise<{ agentId: string; name: string; triggerId: string } | null> {
  const [row] = await db.select({ triggerId: runs.triggerId, workspaceId: runs.workspaceId, source: runs.source }).from(runs).where(eq(runs.id, runId));
  if (!row?.triggerId || row.source !== "agent") return null;
  const [trigger] = await db.select({ doneWhen: triggers.doneWhen, access: triggers.access }).from(triggers).where(eq(triggers.id, row.triggerId));
  const agentId = trigger?.doneWhen?.passes?.decider;
  // A colleague's agent never decides on someone's private work, as its Questions are never passed.
  if (!agentId || ownersAlone(trigger)) return null;
  const [agent] = await db
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, row.workspaceId), openToAllAt(agents.access)));
  return agent ? { agentId, name: agent.name, triggerId: row.triggerId } : null;
}

/** Whether the agent decides for some trigger other than `exceptTrigger`: it may then name no decider of its own. */
export async function decidesForSome(db: Db | Tx, agentId: string, exceptTrigger?: string): Promise<boolean> {
  const [row] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(and(sql`${triggers.doneWhen}->'passes'->>'decider' = ${agentId}`, exceptTrigger ? ne(triggers.id, exceptTrigger) : undefined))
    .limit(1);
  return !!row;
}

/** Whether a trigger of the agent names a decider, other than `exceptTrigger`: it may then decide for nobody. */
export async function handsOver(db: Db | Tx, agentId: string, exceptTrigger?: string): Promise<boolean> {
  const [row] = await db
    .select({ id: triggers.id })
    .from(triggers)
    .where(
      and(
        eq(triggers.agentId, agentId),
        sql`${triggers.doneWhen}->'passes'->>'decider' is not null`,
        exceptTrigger ? ne(triggers.id, exceptTrigger) : undefined,
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * The agents that took part in the Job's work: its own and those of the Jobs above it (`chainAgents`), those it consulted (not
 * its decisions), and, for a Job a write started, the Job that wrote and the first of its chain, a workflow run's agents that ran included.
 */
export async function workAgents(db: Db | Tx, runId: string): Promise<Set<string>> {
  const found = new Set(await chainAgents(db, runId));
  const asked = await db
    .select({ payload: questions.payload })
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.kind, "consult"), isNull(questions.decides)));
  for (const { payload } of asked) if (payload.kind === "consult") found.add(payload.agentId);
  const [run] = await db.select({ cause: runs.cause }).from(runs).where(eq(runs.id, runId));
  const cause = run?.cause?.kind === "event" ? run.cause : null;
  if (!cause) return found;
  // A Job's write names its Job and the first of its chain; a workflow run's names none: its run is the event's writer.
  const [event] = cause.jobId ? [] : await db.select({ runId: events.actorRunId }).from(events).where(eq(events.id, cause.eventId));
  const above = [cause.jobId, cause.rootJobId, event?.runId].filter((id): id is string => !!id);
  for (const r of await db.select({ id: runs.id, agentId: runs.agentId }).from(runs).where(inArray(runs.id, above))) {
    if (r.agentId) found.add(r.agentId);
    // The agents of its steps that ran, as each step's node names it (a workflow run's, from its version's definition).
    for (const step of await stepsWhere(db, eq(stepRuns.runId, r.id)))
      if (step.agentId && step.status !== "pending" && step.status !== "skipped") found.add(step.agentId);
  }
  return found;
}

/**
 * Why `agentId` may not decide the Job `runId` now, beyond its consult's own rules (`consultProblem`): it took part in the work, or
 * its own triggers hand their decisions to an agent (deciders are leaves, so no two agents decide for each other).
 */
export async function deciderProblem(db: Db | Tx, runId: string, agentId: string): Promise<DeciderProblem> {
  if ((await workAgents(db, runId)).has(agentId)) return "tookPart";
  if (await handsOver(db, agentId)) return "Its own Jobs hand their decisions to an agent.";
  return null;
}

const short = (sha: string | null) => (sha ?? "").slice(0, 7) || "unknown";

/** The question Dispand asks the deciding agent: what failed, its output and the Job's agent's claims as data, and what it may do. */
export function decisionText(
  { passes, check, used, agent, claims }: { passes: PassesCheck; check: JobCheckProof; used: number; agent: string; claims: string[] },
  jobId: string,
  more: number,
): string {
  const tag = dataTag();
  const what = check.github
    ? "passed, but GitHub's checks on it failed"
    : check.timedOut
      ? `went past its time limit (${passes.minutes} min)`
      : `failed (exit code ${check.exitCode ?? 0})`;
  return [
    `You decide for a Job (${jobId}) of ${agent}: its Done when check \`${passes.command}\` ${what} on commit ${short(check.sha)} of ${check.branch} after ${used} ${used === 1 ? "try" : "tries"}. Read it with jobs_show if you need more.`,
    ...(check.output ? [`${check.github ? "The checks that failed" : "The end of its output"}:\n${dataBlock(tag, check.output)}`] : []),
    ...(claims.length ? [`What ${agent} says it checked (its own words, not checked by Dispand):\n${dataBlock(tag, claims.join("\n"))}`] : []),
    dataRule(tag),
    `Decide with decide_check: send it back with guidance for ${agent} (it gets ${more} more tries, and the check must still pass), or leave it to the person the Job runs for, with your reason. You can't accept or fail it. If you're unsure, leave it to them.`,
  ].join("\n\n");
}

/** The guidance a send-back gave, as the Job's next correction turn carries it: the deciding agent's words, as data. */
export function guidanceText(sent: NonNullable<JobCheckProof["sentBack"]>[number]): string {
  const tag = dataTag();
  return `The agent ${sent.name} sent it back with this guidance (its own words, not the person's):\n${dataBlock(tag, sent.guidance)}\n\n${dataRule(tag)}`;
}

/** The person's Question with its decider line `from` replaced by `to` (none to drop it); null when it no longer says `from`. */
export function withLine(q: Pick<QuestionRow, "payload">, from: string, to: string | null): QuestionRow["payload"] | null {
  if (q.payload.kind !== "choice") return null;
  const [first, ...rest] = q.payload.questions;
  if (!first?.question.includes(from)) return null;
  return { ...q.payload, questions: [{ ...first, question: first.question.replace(to === null ? ` ${from}` : from, () => to ?? "") }, ...rest] };
}

/**
 * What the person's Question says of the trigger's decider at the end of a failed check's tries, and the agent to consult when
 * one may decide now; null when the trigger names none it may use. Only for a failed check that may get more tries.
 */
export async function decisionOffer(db: Db | Tx, runId: string): Promise<{ line: string; open?: { agentId: string; name: string } } | null> {
  const decider = await deciderFor(db, runId);
  if (!decider) return null;
  // Its Job works for the Job's person alone: one no longer allowed (asked in their place, `addresseeOf`) gets no decider.
  const [run] = await db.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, runId));
  if (!run?.ownerId || (await addresseeOf(db, runId, { consult: true })) !== run.ownerId) return null;
  const problem = await deciderProblem(db, runId, decider.agentId);
  if (problem === "tookPart") return { line: DECISION_LINES.tookPart(decider.name) };
  if (problem) return { line: DECISION_LINES.refused(decider.name, problem) };
  return { line: DECISION_LINES.looking(decider.name), open: { agentId: decider.agentId, name: decider.name } };
}

/** What `decide_check` takes: send it back with guidance for the Job's agent, or leave it to its person with a reason. */
export const DecideCheckInput = z
  .object({
    decision: z
      .enum(["sendBack", "leave"])
      .describe("`sendBack`: the Job's agent tries again with your guidance. `leave`: the person the Job runs for decides."),
    text: StorableText(GUIDANCE_MAX)
      .trim()
      .min(1)
      .describe(
        `For \`sendBack\`, what the Job's agent should do differently (up to ${GUIDANCE_MAX} characters); for \`leave\`, why its person should decide, shown to them (up to ${REASON_MAX}).`,
      ),
  })
  .refine((d) => d.decision === "sendBack" || d.text.length <= REASON_MAX, { error: `A reason is at most ${REASON_MAX} characters.`, path: ["text"] });
export type DecideCheck = z.infer<typeof DecideCheckInput>;

/** Why `decide_check` refuses, as its Job reads it. */
export const DECISION_REFUSALS = {
  notDeciding: "This Job decides no check: decide_check is only for a Job Dispand opened to decide one.",
  decided: "This decision is no longer yours: its person decided, passed it on, or it ended.",
  takenBack: "Your agent may no longer decide for this Job's trigger: it is its person's now.",
  noMore: "No more tries can be given to this Job: it is its person's to decide.",
} as const;

/** The question Dispand asks the decider about the end-of-tries Question `questionId` of the Job `runId` (`decisionText`). */
export async function decisionQuestion(db: Db | Tx, runId: string, questionId: string): Promise<string> {
  const [run] = await db
    .select({ proof: runs.proof, trigger: runs.trigger, agentName: runs.agentName, agentId: runs.agentId })
    .from(runs)
    .where(eq(runs.id, runId));
  const passes = run && "doneWhen" in run.trigger ? run.trigger.doneWhen?.passes : undefined;
  const checks = endChecks(run?.proof);
  const check = checks.find((p) => p.asking === questionId);
  if (!run || !passes || !check) return "";
  const [agent] = run.agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, run.agentId)) : [];
  const claims = (run.proof ?? []).flatMap((p) => (p.kind === "claim" ? [p.text] : []));
  return decisionText({ passes, check, used: triesCount(checks, passes).used, agent: agent?.name ?? run.agentName ?? "its agent", claims }, runId, MORE_TRIES);
}
