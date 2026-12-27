import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { spanEvent } from "../telemetry/index.ts";
import { MAY_HAVE_RUN } from "./answers.ts";
import { messageView, type Out, type QuestionRow, type StepRow } from "./views.ts";

/**
 * One Dispand line, once per answer, for each answer to an approval or a question in `written`: answers written to a
 * session found lost since. Received or not, its worker may have acted on one before it was lost, so the person and
 * the next session are told rather than asked again as if nothing ran. The line is the transcript's, never sent as
 * itself: the session reads its words with the answer, wherever that goes (`answerWords`, `warnedAnswers`).
 */
export async function noteMayHaveRun(db: Db | Tx, step: Pick<StepRow, "id" | "runId">, written: QuestionRow[], out: Out[]): Promise<void> {
  written = written.filter((q) => q.answer?.kind === "permission" || q.answer?.kind === "choice");
  if (!written.length) return;
  const seen = await warnedAnswers(
    db,
    step.id,
    written.map((q) => q.id),
  );
  const fresh = written.filter((q) => !seen.has(q.id));
  if (!fresh.length) return;
  const rows = await db
    .insert(messages)
    .values(
      fresh.map((q) => ({
        id: newId("msg"),
        ownerId: null,
        runId: step.runId,
        stepRunId: step.id,
        role: "user" as const,
        text: MAY_HAVE_RUN,
        deliveredAt: new Date(),
        result: { kind: "event" as const, event: "answer-may-have-run" as const, questionId: q.id },
      })),
    )
    .returning();
  for (const row of rows) out.push({ type: "message", message: messageView(row) });
  spanEvent("engine.answer.may_have_run", { "dispand.step.id": step.id, "dispand.count": rows.length });
}

/** Which of `ids`, answers of the step `stepId`, have their line (`noteMayHaveRun`): their words carry `MAY_HAVE_RUN`. */
export async function warnedAnswers(db: Db | Tx, stepId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db
    .select({ id: sql<string>`${messages.result}->>'questionId'` })
    .from(messages)
    .where(
      and(eq(messages.stepRunId, stepId), sql`${messages.result}->>'event' = 'answer-may-have-run'`, inArray(sql`${messages.result}->>'questionId'`, ids)),
    );
  return new Set(rows.map((r) => r.id));
}

/** `answers` as a resume carries them: those with their line marked `warned` (`resumePrompt`). */
export async function withWarnings(db: Db | Tx, stepId: string, answers: QuestionRow[]): Promise<(QuestionRow & { warned?: boolean })[]> {
  const warned = await warnedAnswers(
    db,
    stepId,
    answers.map((q) => q.id),
  );
  return answers.map((q) => (warned.has(q.id) ? { ...q, warned: true } : q));
}
