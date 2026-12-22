import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { deliverables, deliverableVersions, questions } from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { lockRun } from "../engine/step-rows.ts";
import { type Out, questionView, type QuestionRow, runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { message } from "../messages/index.ts";

// A review request is a Question about one version of a deliverable (`questions.deliverable_version_id`), asked of the
// run's person (`engine/addressee.ts`, as that run's Approvals are) by the server: no session waits on it, and the Job
// reads its outcome with its deliverable. Its payload is an outputs confirmation, whose answer is a yes, or a no with
// feedback, and which the engine only acts on for a session's own question (`cloud/runner.ts`): the agent's message is
// its one value, removed with the run's other words (`retention/words.ts`). It is answered only from the draft
// (`answerReview`), on the deliverable's latest version, checked in the transaction that records the answer; the
// generic answer path refuses it (`questions/answer.ts`). It closes unanswered, expired, when the draft is sent or gone.

type Version = typeof deliverableVersions.$inferSelect;

/** A deliverable's latest version. */
export const latestOf = async (tx: Tx | Db, deliverableId: string) =>
  (
    await tx.select().from(deliverableVersions).where(eq(deliverableVersions.deliverableId, deliverableId)).orderBy(desc(deliverableVersions.number)).limit(1)
  )[0]!;

/** Every review request of a deliverable, oldest first, with the number of the version it is tied to. */
export async function reviewsOf(db: Db | Tx, deliverableId: string) {
  return db
    .select({ question: questions, version: deliverableVersions.number })
    .from(questions)
    .innerJoin(deliverableVersions, eq(deliverableVersions.id, questions.deliverableVersionId))
    .where(eq(deliverableVersions.deliverableId, deliverableId))
    .orderBy(asc(questions.createdAt));
}

/** Where a request stands: open, answered (reviewed, or changes asked with feedback), or closed with no answer. */
export function reviewState(q: Pick<typeof questions.$inferSelect, "status" | "answer">): {
  state: "open" | "reviewed" | "changes" | "closed";
  feedback?: string;
} {
  if (q.status === "pending") return { state: "open" };
  if (q.status !== "answered" || q.answer?.kind !== "confirm-outputs") return { state: "closed" };
  return q.answer.confirmed ? { state: "reviewed" } : { state: "changes", ...(q.answer.feedback ? { feedback: q.answer.feedback } : {}) };
}

/** The versions of a deliverable, by id. */
const versionsOf = (db: Db | Tx, deliverableId: string) =>
  db.select({ id: deliverableVersions.id }).from(deliverableVersions).where(eq(deliverableVersions.deliverableId, deliverableId));

/**
 * Closes the deliverable's open review request with no answer, in `tx`, which found it sent or gone: expired, as a
 * stopped Job's questions are, with its Audit row. Its change goes to `out`.
 */
export async function closeReview(tx: Tx, deliverableId: string, out?: Out[]): Promise<void> {
  const closed = await tx
    .update(questions)
    .set({ status: "expired" })
    .where(and(eq(questions.status, "pending"), inArray(questions.deliverableVersionId, versionsOf(tx, deliverableId))))
    .returning();
  for (const q of closed) {
    await recordInteraction(tx, runBound(q), "expired");
    out?.push({ type: "question", question: questionView(runBound(q)) });
  }
}

export type Requested = { ok: true; questionId: string } | { ok: false; refusal: "notDraft" | "open" | "changed"; latest?: Version; open?: number };

/**
 * Asks the run's person to review `version` of its deliverable, which must be its latest (read from the mailbox just
 * before, `readDeliverable`) and still a draft. One open request per deliverable: a second one is refused, naming the
 * version the open one is about. Under the run's lock, then the deliverable's: two requests at once make one.
 */
export function requestReview(db: Db, runId: string, deliverableId: string, { version, message }: { version: number; message?: string }, out: Out[]) {
  return db.transaction(async (tx): Promise<Requested> => {
    await lockRun(tx, runId);
    const [deliverable] = await tx
      .select()
      .from(deliverables)
      .where(and(eq(deliverables.id, deliverableId), eq(deliverables.runId, runId)))
      .for("update");
    if (!deliverable || deliverable.state !== "draft") return { ok: false, refusal: "notDraft" };
    const open = (await reviewsOf(tx, deliverableId)).find((r) => r.question.status === "pending");
    if (open) return { ok: false, refusal: "open", open: open.version };
    const latest = await latestOf(tx, deliverableId);
    if (latest.number !== version) return { ok: false, refusal: "changed", latest };
    const addressee = await addresseeOf(tx, runId);
    const [row] = await tx
      .insert(questions)
      .values({
        id: newId("q"),
        ownerId: addressee,
        addresseeId: addressee,
        runId,
        placement: "notifications",
        kind: "question",
        payload: { kind: "confirm-outputs", values: message ? { message } : {} },
        status: "pending",
        deliverableVersionId: latest.id,
      })
      .returning();
    await recordInteraction(tx, runBound(row!), "created");
    out.push({ type: "question", question: questionView(runBound(row!)) });
    return { ok: true, questionId: row!.id };
  });
}

/**
 * The answer's check at use (`answerItem`), in the transaction that records it: the version the person read must still
 * be the deliverable's latest, a draft with no write under way. The request is then tied to that version, which the
 * answer is the record of: a request asked on an earlier one stays open while newer ones are saved.
 */
export const onLatest =
  (version: number) =>
  async (tx: Tx, q: Pick<QuestionRow, "id" | "deliverableVersionId">): Promise<void> => {
    const [asked] = await tx
      .select({ deliverable: deliverables })
      .from(deliverableVersions)
      .innerJoin(deliverables, eq(deliverables.id, deliverableVersions.deliverableId))
      .where(eq(deliverableVersions.id, q.deliverableVersionId!));
    if (!asked) throw new ORPCError("NOT_FOUND", message("deliverables.notFound"));
    if (asked.deliverable.state !== "draft") throw new ORPCError("CONFLICT", message("deliverables.notDraft"));
    if (asked.deliverable.hold) throw new ORPCError("CONFLICT", message("deliverables.held"));
    const latest = await latestOf(tx, asked.deliverable.id);
    if (latest.number !== version) throw new ORPCError("CONFLICT", message("deliverables.changed", { version: latest.number }));
    if (latest.id !== q.deliverableVersionId) await tx.update(questions).set({ deliverableVersionId: latest.id }).where(eq(questions.id, q.id));
  };
