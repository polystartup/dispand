import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { spanEvent } from "../telemetry/index.ts";
import { questionText } from "./answers.ts";
import { messageView, type Out, type QuestionRow, type StepRow } from "./views.ts";

/**
 * What the next session reads before an answer its lost one may have acted on: Dispand's, never the person's.
 * The answer itself goes again with it, so the session knows which.
 */
export function mayHaveRunText(q: QuestionRow): string {
  return `[Dispand, not the person] Your previous session was lost after it was given the answer to ${questionText(q)}: what that answer allowed or asked for may already have been done. Check before doing it again.`;
}

/**
 * One Dispand line, once per answer, for each answer to an approval or a question in `written`: answers written to a
 * session found lost since. Received or not, its worker may have acted on one before it was lost, so the person and
 * the next session are told rather than asked again as if nothing ran. The line is an owed chat message, carried by
 * the resume with the answer (`toCarry`); the transcript shows it as Dispand's.
 */
export async function noteMayHaveRun(db: Db | Tx, step: Pick<StepRow, "id" | "runId">, written: QuestionRow[], out: Out[]): Promise<void> {
  written = written.filter((q) => q.answer?.kind === "permission" || q.answer?.kind === "choice");
  if (!written.length) return;
  const noted = await db
    .select({ id: sql<string>`${messages.result}->>'questionId'` })
    .from(messages)
    .where(
      and(
        eq(messages.stepRunId, step.id),
        sql`${messages.result}->>'event' = 'answer-may-have-run'`,
        inArray(
          sql`${messages.result}->>'questionId'`,
          written.map((q) => q.id),
        ),
      ),
    );
  const seen = new Set(noted.map((n) => n.id));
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
        text: mayHaveRunText(q),
        result: { kind: "event" as const, event: "answer-may-have-run" as const, questionId: q.id },
      })),
    )
    .returning();
  for (const row of rows) out.push({ type: "message", message: messageView(row) });
  spanEvent("engine.answer.may_have_run", { "dispand.step.id": step.id, "dispand.count": rows.length });
}
