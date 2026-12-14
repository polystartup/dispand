import { type Answer, TEXT } from "@dispand/runner-protocol";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agents, roots, runs, stepRuns } from "../db/schema.ts";
import { consultRights, crossesSides, pairProblem } from "../agents/consults.ts";
import { sentence, storedSentence } from "../messages/index.ts";
import { storableText } from "../text.ts";
import { stoppedByHand } from "./errors.ts";
import { JOB_STEP } from "./job-def.ts";
import { ROOT_STOPPED } from "./roots.ts";
import { takesSteering } from "./steering.ts";

// Consults: a Job asks an agent its agent may consult one question, and waits for
// the answer of a Job of that agent. The wait is a `questions` row of kind `consult`; the engine
// makes the consulted Job when the row is asked (`Consulting.openConsult`) and answers the row when
// that Job ends (`Consulting.answerConsult`). Here: who may consult whom at each of those moments,
// and what the asker is told.

import type { QuestionRow } from "./views.ts";
type RunRow = typeof runs.$inferSelect;

export const NOT_LISTED = "Your agent may not consult this agent";
export const IN_CHAIN = "This agent already waits higher in this chain of consults: consulting it would wait on itself";
/** A steered Job asks before every change, and consults nobody (`engine/steering.ts`). */
export const STEERED = "This conversation received text from outside the workspace's settings, so it consults no agent from now on";
/** Stem's person chose Don't consult for this conversation (`engine/consult-gate.ts`): every later consult in it is refused. */
export const DECLINED = "The person chose not to consult other agents in this conversation";
/** An answer that would steer a Job whose session can't run steered (a runner older than protocol 46). */
export const STEERING_ON_CLI = "This answer can't reach this Claude Code or Codex session: update its runner, or ask from a cloud harness";

/** Why a run that ended without an answer gave none, as the asker reads it. */
export const CONSULTED_STOPPED = "The consulted Job was stopped";
export const CONSULTED_STOPPED_AT_CHECKPOINT = "The consulted Job was stopped at a checkpoint";
/** A failure across the line, in Dispand's words only: its reason may be the consulted runner's. */
export const CONSULTED_FAILED = "The consulted Job failed";

/**
 * Why the asking Job may not consult `consultedId` as its rights are now: the agent must be in
 * the Job's snapshot, the pair must pass `pairProblem`, the Job's snapshot must be on the
 * consulted agent's side of `configure` too (Stem's may cross it where its session takes steering), and the
 * agent's mode must allow it now (`consultRights`). Checked at the call and again before the
 * answer reaches the asker, so a right taken back meanwhile, or a move to an older runner, turns the
 * answer into this reason.
 */
async function rightsProblem(db: Db | Tx, run: Pick<RunRow, "id" | "workspaceId" | "agentId" | "snapshot">, consultedId: string): Promise<string | null> {
  if (!run.agentId || !run.snapshot?.consults?.some((e) => e.agentId === consultedId)) return NOT_LISTED;
  const [consulted] = await db.select({ builtIn: agents.builtIn, bundles: agents.bundles }).from(agents).where(eq(agents.id, consultedId));
  // An Assistant is its person's, and a consult's answer lands in a Job the workspace reads: no Job consults one.
  if (consulted?.builtIn === "assistant") return NOT_LISTED;
  const pair = await pairProblem(db, run.workspaceId, run.agentId, consultedId);
  if (pair) return sentence(pair);
  // Only where its session takes steering (`takesSteering`): an older runner's gets no answer from the other side.
  const steerable = await takesSteering(db, run.id);
  const [asker] = await db.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, run.agentId));
  // The Job keeps the side of `configure` its snapshot took, as its inbox does (`ownInbox`): its agent crossing since doesn't move it.
  const bundles = run.snapshot?.bundles ?? [];
  const crosses = steerable && !!asker && crossesSides({ builtIn: asker.builtIn, bundles });
  if (!crosses && bundles.includes("configure") !== consulted!.bundles.includes("configure")) return NOT_LISTED;
  return (await consultRights(db, run.agentId, consultedId, !steerable)).length ? null : NOT_LISTED;
}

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
export async function consultProblem(db: Db | Tx, askingRunId: string, consultedId: string): Promise<string | null> {
  const [run] = await db.select().from(runs).where(eq(runs.id, askingRunId));
  if (!run || run.source !== "agent") return NOT_LISTED;
  // Checked here, at the ask, and never at delivery: the answer that steered it is not taken back.
  if (run.steeredAt) return STEERED;
  if (run.consultDecision === "decline") return DECLINED;
  const rights = await rightsProblem(db, run, consultedId);
  if (rights) return rights;
  if ((await chainAgents(db, askingRunId)).includes(consultedId)) return IN_CHAIN;
  const [root] = run.rootId ? await db.select({ state: roots.state }).from(roots).where(eq(roots.id, run.rootId)) : [];
  if (!root) return NOT_LISTED;
  return root.state === "stopped" ? storedSentence(ROOT_STOPPED) : null;
}

/**
 * For a consult row: why its asker may no longer get an answer (`rightsProblem`, as the rights are
 * now); null when it may. Also what ends a consult in flight when a right is taken back (`Engine.endConsults`).
 */
export async function deliveryProblem(db: Db | Tx, q: Pick<QuestionRow, "runId" | "payload">): Promise<string | null> {
  if (q.payload.kind !== "consult") return null;
  const [run] = await db
    .select({ id: runs.id, workspaceId: runs.workspaceId, agentId: runs.agentId, snapshot: runs.snapshot })
    .from(runs)
    .where(eq(runs.id, q.runId));
  return run ? rightsProblem(db, run, q.payload.agentId) : NOT_LISTED;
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
