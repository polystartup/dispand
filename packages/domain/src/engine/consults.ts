import { type Answer, TEXT } from "@dispand/runner-protocol";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, roots, runs, stepRuns } from "../db/schema.ts";
import { consultRights, pairProblem } from "../agents/consults.ts";
import { sentence, storedSentence } from "../messages/index.ts";
import { openAgent, runReader } from "../triggers/access.ts";
import { storableText } from "../text.ts";
import { stoppedByHand } from "./errors.ts";
import { JOB_STEP } from "./job-def.ts";
import { ROOT_STOPPED } from "./roots.ts";
import { takesSteering, toolsAskAlways } from "./steering.ts";
import { isManagersOnly } from "./managers-mark.ts";
import { manages } from "../workspace/authorize.ts";

// Consults: a Job asks an agent its agent may consult one question, and waits for
// the answer of a Job of that agent. The wait is a `questions` row of kind `consult`; the engine
// makes the consulted Job when the row is asked (`Consulting.openConsult`) and answers the row when
// that Job ends (`Consulting.answerConsult`). Here: who may consult whom at each of those moments,
// and what the asker is told.

import type { QuestionRow } from "./views.ts";
type RunRow = typeof runs.$inferSelect;

export const NOT_LISTED = "Your agent may not consult this agent";
export const IN_CHAIN = "This agent already waits higher in this chain of consults: consulting it would wait on itself";
/** A steered Job asks before every change, and consults nobody, unless only consults steered it and its agent keeps its own settings (`toolsAskAlways`). */
export const STEERED = "This conversation received text from outside the workspace's settings, so it consults no agent from now on";
/** An answer of a Job that used a table only managers open, for a Job whose person doesn't manage the workspace any more. */
export const MANAGERS_ONLY = "This answer uses a table only managers can open, and the person this Job works for doesn't manage the workspace";
/** An answer that would steer a Job whose session can't run steered (a runner older than protocol 46). */
export const STEERING_ON_CLI = "This answer can't reach this Claude Code or Codex session: update its runner, or ask from a cloud harness";

/** Why a run that ended without an answer gave none, as the asker reads it. */
export const CONSULTED_STOPPED = "The consulted Job was stopped";
export const CONSULTED_STOPPED_AT_CHECKPOINT = "The consulted Job was stopped at a checkpoint";
/** A failure across the line, in Dispand's words only: its reason may be the consulted runner's. */
export const CONSULTED_FAILED = "The consulted Job failed";

/**
 * Why the asking Job may not consult `consultedId` as its rights are now: the agent must be in
 * the Job's snapshot, the pair must pass `pairProblem`, the Job's snapshot must have
 * `configure` too if the consulted agent has it (and crosses to one without only where its session takes steering), and the
 * agent's mode must allow it now (`consultRights`). Checked at the call and again before the
 * answer reaches the asker, so a right taken back meanwhile, or a move to an older runner, turns the
 * answer into this reason.
 */
async function rightsProblem(
  db: Db | Tx,
  run: Pick<RunRow, "id" | "ownerId" | "workspaceId" | "agentId" | "snapshot">,
  consultedId: string,
): Promise<string | null> {
  if (!run.agentId || !run.snapshot?.consults?.some((e) => e.agentId === consultedId)) return NOT_LISTED;
  // Before anything that names it: someone else's private agent isn't there.
  const open = openAgent(runReader(db, run));
  if (await closedNow(db, consultedId, open)) return NOT_LISTED;
  const [consulted] = await db.select({ bundles: agents.bundles }).from(agents).where(eq(agents.id, consultedId));
  const pair = await pairProblem(db, run.workspaceId, run.agentId, consultedId);
  if (pair) return sentence(pair);
  // Only where its session takes steering (`takesSteering`): an older runner's gets no answer from the other side.
  const steerable = await takesSteering(db, run.id);
  // The Job keeps the side of `configure` its snapshot took, as its inbox does (`ownInbox`): its agent crossing since doesn't move it.
  const configures = (run.snapshot.bundles ?? []).includes("configure");
  if (configures !== consulted!.bundles.includes("configure") && !(configures && steerable)) return NOT_LISTED;
  return (await consultRights(db, run.agentId, consultedId, !steerable, open)).length ? null : NOT_LISTED;
}

/** Whether the agent is there, and not `open`. */
const closedNow = async (db: Db | Tx, agentId: string, open: SQL) =>
  (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), sql`(${open}) is not true`))
  ).length > 0;

/**
 * Takes the workspace's consult lock for the rest of `tx`: a consult is opened (rights read, Job made)
 * and a right is taken back (`Engine.endConsults`) one after the other, so a revocation always
 * sees the Job a consult made, and a consult opened after it sees the rights it left. Taken first
 * in its transaction, before any row lock, so no one waits on it while holding one.
 */
export async function lockConsults(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dispand:consults:${workspaceId}`}))`);
}

/** The agents of the chain of consults `runId` belongs to: its own, then each asking Job's above it. */
export async function chainAgents(db: Db | Tx, runId: string): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  let id: string | undefined = runId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const [run] = await db.select({ agentId: runs.agentId, cause: runs.cause }).from(runs).where(eq(runs.id, id));
    if (!run) break;
    if (run.agentId) found.push(run.agentId);
    id = run.cause?.kind === "consult" ? run.cause.jobId : undefined;
  }
  return found;
}

/**
 * Why the Job `askingRunId` may not consult `consultedId` now, in the asker's words; null when it
 * may: its rights (`rightsProblem`), an agent not already in its chain of consults (itself
 * included), and a root that isn't stopped.
 */
export async function consultProblem(db: Db | Tx, askingRunId: string, consultedId: string, { decision = false } = {}): Promise<string | null> {
  const [run] = await db.select().from(runs).where(eq(runs.id, askingRunId));
  if (!run || run.source !== "agent") return NOT_LISTED;
  // Checked here, at the ask (and as a held one opens), never at delivery: the answer that steered it is not taken back. One
  // steered by consults alone whose agent keeps its own settings may ask: the Job made for it starts steered (`openConsult`).
  // A decision Dispand asks, in its own words, is no question of the steered Job's (`check-decider.ts`): its Job starts steered.
  if (!decision && run.steeredAt && (!run.agentId || (await toolsAskAlways(db, run, run.agentId)))) return STEERED;
  const rights = await rightsProblem(db, run, consultedId);
  if (rights) return rights;
  if ((await chainAgents(db, askingRunId)).includes(consultedId)) return IN_CHAIN;
  const [root] = run.rootId ? await db.select({ state: roots.state }).from(roots).where(eq(roots.id, run.rootId)) : [];
  if (!root) return NOT_LISTED;
  return root.state === "stopped" ? storedSentence(ROOT_STOPPED) : null;
}

/**
 * For a consult row: why its asker may no longer get an answer (`rightsProblem`, as the rights are
 * now), or, for one a managers' record answers, why its person may not; null when it may. Also what ends a consult in flight when a right is taken back (`Engine.endConsults`).
 */
export async function deliveryProblem(
  db: Db | Tx,
  q: Pick<QuestionRow, "runId" | "payload"> & Partial<Pick<QuestionRow, "answeredBy">>,
): Promise<string | null> {
  if (q.payload.kind !== "consult") return null;
  const [run] = await db
    .select({ id: runs.id, ownerId: runs.ownerId, workspaceId: runs.workspaceId, agentId: runs.agentId, snapshot: runs.snapshot })
    .from(runs)
    .where(eq(runs.id, q.runId));
  if (!run) return NOT_LISTED;
  if (q.answeredBy?.type === "agent" && (await isManagersOnly(db, q.answeredBy.runId)) && !(await manages(db, run.workspaceId, run.ownerId)))
    return MANAGERS_ONLY;
  return rightsProblem(db, run, q.payload.agentId);
}

export const failed = (text: string): Extract<Answer, { kind: "consult" }> => ({ kind: "consult", outcome: "failed", text: storableText(text.slice(0, TEXT)) });

/** What a consulted run that ended gives its asker: its result, or why it has none. */
export async function consultEnd(db: Db | Tx, run: Pick<RunRow, "id" | "status" | "error" | "rootId">): Promise<Extract<Answer, { kind: "consult" }>> {
  if (run.status === "succeeded") {
    const [step] = await db
      .select({ outputs: stepRuns.outputs })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, run.id), eq(stepRuns.nodeId, JOB_STEP), eq(stepRuns.status, "succeeded")));
    return { kind: "consult", outcome: "answered", text: storableText((step?.outputs?.result ?? "").slice(0, TEXT)) };
  }
  if (stoppedByHand(run)) {
    const [root] = run.rootId ? await db.select({ state: roots.state }).from(roots).where(eq(roots.id, run.rootId)) : [];
    return failed(root?.state === "stopped" ? CONSULTED_STOPPED_AT_CHECKPOINT : CONSULTED_STOPPED);
  }
  return failed(`The consulted Job failed: ${run.error ? storedSentence(run.error) : "no reason given"}`);
}

/** The consulted agent's name now, for the asker's prompt and the answer's attribution. */
export async function agentName(db: Db | Tx, agentId: string): Promise<string> {
  const [row] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId));
  return row?.name ?? "an agent";
}
