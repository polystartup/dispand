import type { Answer } from "@dispand/runner-protocol";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { crossesSides } from "../agents/consults.ts";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agents, type AnsweredBy, type ConsultDecision, questions, runs } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { addresseeOf } from "./addressee.ts";
import { recordInteraction } from "./interactions.ts";
import { CONSULT_CONFIRM, type Out, type QuestionRow, questionView, runBound, type RunRow } from "./views.ts";

// Stem's consults ask its person first: before the first one a Stem Job makes, the question isn't
// sent. Its person gets an Approval, in the conversation or in their Inbox, and the consult waits
// with no Job made and in no agent's inbox (`Consulting.openConsult`). The decision is the Job's
// (`runs.consult_decision`), read at each consult: Continue lets the next ones go, unless one would
// steer the conversation and the first didn't; Don't consult refuses them all (`consultProblem`).

const counts = meter("engine");

/** What the Approval shows, written by the server: the consult it holds, whom, what, and whether the answer would steer. */
export type ConfirmInput = { consultId: string; agentId: string; agent: string; question: string; steers: boolean };

// The server's own rows only (no session): a session's permission of that name is an ordinary one.
const pendingConfirm = and(eq(questions.status, "pending"), isNull(questions.sessionId), sql`${questions.payload}->>'toolName' = ${CONSULT_CONFIRM}`);

/** The pending Approvals that hold these consults. */
export const confirmsOf = (consultIds: string[]) => and(pendingConfirm, inArray(sql`${questions.payload}->'input'->>'consultId'`, consultIds))!;

const configures = (bundles: string[] | undefined) => (bundles ?? []).includes("configure");

/**
 * Whether the asking Job must ask its person before this consult goes: only Stem's, while its
 * person hasn't let this kind of consult go. `steers`: the consulted agent lacks `configure` and
 * the Job has it, so its answer would steer the conversation (`Consulting.deliverConsult`).
 */
export async function mustConfirm(
  tx: Tx,
  run: Pick<RunRow, "agentId" | "snapshot" | "consultDecision">,
  consultedId: string,
): Promise<{ steers: boolean } | null> {
  // Both agents exist: `consultProblem` checked the pair just before.
  const [asker] = await tx.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, run.agentId!));
  if (!crossesSides(asker!)) return null;
  const [consulted] = await tx.select({ bundles: agents.bundles }).from(agents).where(eq(agents.id, consultedId));
  const steers = configures(run.snapshot?.bundles) && !configures(consulted!.bundles);
  if (run.consultDecision === "continue-steering" || (run.consultDecision === "continue" && !steers)) return null;
  return { steers };
}

/**
 * Asks the Job's person about the consult `q`, in the transaction that holds it: one Approval at a
 * time for a Job (another consult waits on the one already asked, and is checked again once it is
 * answered). Audited with ids and kinds only, never the question.
 */
export async function askConfirm(tx: Tx, q: QuestionRow, steers: boolean, out: Out[]): Promise<void> {
  const consult = q.payload as Extract<QuestionRow["payload"], { kind: "consult" }>;
  const [waiting] = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(and(eq(questions.runId, q.runId), pendingConfirm));
  if (waiting) return;
  const [consulted] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, consult.agentId));
  const to = await addresseeOf(tx, q.runId);
  const input: ConfirmInput = { consultId: q.id, agentId: consult.agentId, agent: consulted!.name, question: consult.question, steers };
  const [made] = await tx
    .insert(questions)
    .values({
      id: newId("q"),
      ownerId: to,
      addresseeId: to,
      runId: q.runId,
      // The consult's step, so the Approval ends with it; no session: none waits on it, the consult does.
      stepRunId: q.stepRunId,
      placement: q.placement,
      kind: "approval",
      payload: { kind: "permission", toolName: CONSULT_CONFIRM, input, canAlwaysAllow: false },
      status: "pending",
    })
    .returning();
  const row = runBound(made!);
  await recordInteraction(tx, row, "created");
  counts.counter("dispand.questions.opened").add(1, { "dispand.question.kind": row.kind });
  await audited(tx, row, "asked", { type: "job", runId: q.runId });
  out.push({ type: "question", question: questionView(row) });
}

/** The Approval's input, as the server wrote it (`askConfirm`). */
const inputOf = (q: QuestionRow) => (q.payload as Extract<QuestionRow["payload"], { kind: "permission" }>).input as ConfirmInput;

/**
 * The person answered the Approval `q`, in the transaction that records it: their decision is the
 * Job's from now on. Only a person's yes lets consults go; it never narrows what an earlier yes allowed.
 */
export async function decideConfirm(tx: Tx, q: QuestionRow, answer: Answer, by?: AnsweredBy): Promise<void> {
  const yes = by?.type === "user" && answer.kind === "permission" && answer.decision !== "deny";
  const [run] = await tx.select({ decision: runs.consultDecision }).from(runs).where(eq(runs.id, q.runId));
  const steering = inputOf(q).steers || run!.decision === "continue-steering";
  const decision: ConsultDecision = yes ? (steering ? "continue-steering" : "continue") : "decline";
  await tx.update(runs).set({ consultDecision: decision }).where(eq(runs.id, q.runId));
  await audited(tx, q, yes ? "continued" : "declined", by?.type === "user" ? { type: "user", userId: by.userId } : { type: "job", runId: q.runId });
}

const ACTIONS = { asked: "consult.confirmAsked", continued: "consult.continued", declined: "consult.declined" } as const;

async function audited(tx: Tx, q: QuestionRow, confirm: keyof typeof ACTIONS, actor: { type: "job"; runId: string } | { type: "user"; userId: string }) {
  const input = inputOf(q);
  await recordAudit(tx, {
    ownerId: q.ownerId,
    actor,
    jobId: q.runId,
    action: ACTIONS[confirm],
    resource: { type: "consult", id: input.consultId },
    details: { questionId: q.id, agentId: input.agentId, ...(input.steers ? { reason: "steers" } : {}) },
  });
  counts.counter("dispand.consults.confirmed").add(1, { "dispand.consult.confirm": confirm });
  spanEvent("engine.consult.confirm", { "dispand.job.id": q.runId, "dispand.consult.confirm": confirm });
  emitLog("engine", "info", "consult confirm", { "dispand.job.id": q.runId, "dispand.consult.confirm": confirm });
}
