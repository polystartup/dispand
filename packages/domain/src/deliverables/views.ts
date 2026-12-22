import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import { type Out, runView } from "../engine/views.ts";
import { logError } from "../log.ts";
import type { MessageKey, MessageValues } from "../messages/index.ts";
import { editable } from "./model.ts";
import type { Read, Refusal } from "./drafts.ts";
import { reviewState, reviewsOf } from "./reviews.ts";

// What the agent's tools and the person's procedures both give of a deliverable, and how both name a refusal.

/** A refusal's code and message: the error a procedure throws (its key, for the page), and the words a tool answers (`sentence`). */
export function refusalOf(r: Refusal): { code: "CONFLICT" | "FORBIDDEN" | "BAD_REQUEST"; key: MessageKey; values?: MessageValues } {
  const code =
    r.refusal === "notSender" ? "FORBIDDEN" : r.refusal === "notEditable" || r.refusal === "unchanged" || r.refusal === "refused" ? "BAD_REQUEST" : "CONFLICT";
  return { code, key: `deliverables.${r.refusal}`, ...(r.refusal === "changed" ? { values: { version: r.latest.number } } : {}) };
}

/**
 * Publishes what a deliverable's act changed, once it committed: the review requests it asked or closed (`out`), and the
 * run's row, by which a page watching the run (`runs.stream`) reads its deliverables again.
 */
export async function told(engine: Pick<Engine, "settled">, db: Db | Tx, runId: string, out: Out[]): Promise<void> {
  try {
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    engine.settled(run ? [...out, { type: "run", run: runView(run) }] : out);
  } catch (err) {
    logError("deliverable change not published", err, { ref: runId });
  }
}

/** A deliverable as it was read: its versions newest first, each with its content and the decision on it, and its open review request. */
export async function deliverableView(db: Db | Tx, { deliverable, versions, stale }: Read) {
  const reviews = await reviewsOf(db, deliverable.id);
  // The last request on a version is its decision: an earlier one closed with no answer says nothing more.
  const onVersion = new Map(reviews.map((r) => [r.version, r]));
  const open = reviews.find((r) => r.question.status === "pending");
  const latest = versions[0];
  return {
    id: deliverable.id,
    runId: deliverable.runId,
    state: deliverable.state,
    sentAt: deliverable.sentAt,
    account: deliverable.account,
    ...(stale ? { stale } : {}),
    editable: deliverable.state === "draft" && !!latest?.content && editable(latest.content),
    versions: versions.map((v) => {
      const review = onVersion.get(v.number);
      return {
        version: v.number,
        madeBy: v.madeBy,
        userId: v.userId,
        createdAt: v.createdAt,
        content: v.content,
        ...(review
          ? {
              review: {
                questionId: review.question.id,
                ...reviewState(review.question),
                at: review.question.answeredAt ?? review.question.createdAt,
                by: review.question.answeredBy,
              },
            }
          : {}),
      };
    }),
    review: open
      ? {
          questionId: open.question.id,
          version: open.version,
          askedAt: open.question.createdAt,
          addresseeId: open.question.addresseeId,
          message: open.question.payload.kind === "confirm-outputs" ? (open.question.payload.values.message ?? null) : null,
        }
      : null,
  };
}
