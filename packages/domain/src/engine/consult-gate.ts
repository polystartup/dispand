import type { Answer, QuestionPayload } from "@dispand/runner-protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import { crossesSides } from "../agents/consults.ts";
import { recordAudit } from "../audit/record.ts";
import type { Tx } from "../db/client.ts";
import { agents, type AnsweredBy, type ConsultDecision, questions, runs } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { emitLog, meter, spanEvent } from "../telemetry/index.ts";
import { addresseeOf } from "./addressee.ts";
import { recordInteraction } from "./interactions.ts";
import { type Out, type QuestionRow, questionView, runBound, type RunRow } from "./views.ts";

// Stem's consults ask its person first: before the first one a Stem Job makes, the question isn't
// sent. Its person gets an Approval, in the conversation or in their Inbox, and the consult waits
// with no Job made and in no agent's inbox (`Consulting.openConsult`). The decision is the Job's
// (`runs.consult_decision`), read at each consult: Continue lets the next ones go, unless one would
// steer the conversation and the first didn't; Don't consult refuses them all (`consultProblem`).

const counts = meter("engine");

/** The tool name of the Approval that holds Stem's consult: made by the server only. */
export const CONSULT_CONFIRM = "consult_confirm";

/** What the Approval shows, written by the server: the consult it holds, whom, what, and whether the answer would steer. */
export type ConfirmInput = { consultId: string; agentId: string; agent: string; question: string; steers: boolean };

export const isConfirm = (payload: QuestionPayload | { kind: string }): payload is Extract<QuestionPayload, { kind: "permission" }> =>
  payload.kind === "permission" && (payload as { toolName?: string }).toolName === CONSULT_CONFIRM;

const pendingConfirm = and(eq(questions.status, "pending"), sql`${questions.payload}->>'toolName' = ${CONSULT_CONFIRM}`);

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
  if (!run.agentId) return null;
  const [asker] = await tx.select({ builtIn: agents.builtIn }).from(agents).where(eq(agents.id, run.agentId));
  if (!asker || !crossesSides(asker)) return null;
  const [consulted] = await tx.select({ bundles: agents.bundles }).from(agents).where(eq(agents.id, consultedId));
  const steers = configures(run.snapshot?.bundles) && !configures(consulted?.bundles);
  if (run.consultDecision === "continue-steering" || (run.consultDecision === "continue" && !steers)) return null;
  return { steers };
}

/**
 * Asks the Job's person about the consult `q`, in the transaction that holds it: one Approval at a
 * time for a Job (another consult waits on the one already asked, and is checked again once it is
 * answered). Audited with ids and kinds only, never the question.
 */
export async function askConfirm(tx: Tx, q: QuestionRow, steers: boolean, out: Out[]): Promise<void> {
  if (q.payload.kind !== "consult") return;
  const [waiting] = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(and(eq(questions.runId, q.runId), pendingConfirm));
  if (waiting) return;
  const [consulted] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, q.payload.agentId));
  const to = await addresseeOf(tx, q.runId);
  const input: ConfirmInput = { consultId: q.id, agentId: q.payload.agentId, agent: consulted?.name ?? "", question: q.payload.question, steers };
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
  await audited(tx, row, "consult.confirmAsked", { type: "job", runId: q.runId });
  out.push({ type: "question", question: questionView(row) });
}

/**
 * The person answered the Approval `q`, in the transaction that records it: their decision is the
 * Job's from now on. Only a person's yes lets consults go; it never narrows what an earlier yes allowed.
 */
export async function decideConfirm(tx: Tx, q: QuestionRow, answer: Answer, by?: AnsweredBy): Promise<void> {
  const input = (q.payload.kind === "permission" ? q.payload.input : {}) as Partial<ConfirmInput>;
  const yes = answer.kind === "permission" && answer.decision !== "deny" && by?.type === "user";
  const [run] = await tx.select({ decision: runs.consultDecision }).from(runs).where(eq(runs.id, q.runId));
  const decision: ConsultDecision = !yes ? "decline" : input.steers || run?.decision === "continue-steering" ? "continue-steering" : "continue";
  await tx.update(runs).set({ consultDecision: decision }).where(eq(runs.id, q.runId));
  await audited(
    tx,
    q,
    yes ? "consult.continued" : "consult.declined",
    by?.type === "user" ? { type: "user", userId: by.userId } : { type: "job", runId: q.runId },
  );
}

async function audited(
  tx: Tx,
  q: QuestionRow,
  action: "consult.confirmAsked" | "consult.continued" | "consult.declined",
  actor: { type: "job"; runId: string } | { type: "user"; userId: string },
) {
  const input = (q.payload.kind === "permission" ? q.payload.input : {}) as Partial<ConfirmInput>;
  await recordAudit(tx, {
    ownerId: q.ownerId,
    actor,
    jobId: q.runId,
    action,
    resource: { type: "consult", id: input.consultId ?? q.id },
    details: { questionId: q.id, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.steers ? { reason: "steers" } : {}) },
  });
  const confirm = action === "consult.confirmAsked" ? "asked" : action === "consult.continued" ? "continued" : "declined";
  counts.counter("dispand.consults.confirmed").add(1, { "dispand.consult.confirm": confirm });
  spanEvent("engine.consult.confirm", { "dispand.job.id": q.runId, "dispand.consult.confirm": confirm });
  emitLog("engine", "info", "consult confirm", { "dispand.job.id": q.runId, "dispand.consult.confirm": confirm });
}
