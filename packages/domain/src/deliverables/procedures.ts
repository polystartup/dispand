import { ID } from "@dispand/runner-protocol";
import { ORPCError } from "@orpc/server";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { deliverables as table, deliverableVersions, questions, user } from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import type { Out } from "../engine/views.ts";
import { logError } from "../log.ts";
import { message } from "../messages/index.ts";
import { answerItem } from "../questions/answer.ts";
import { type InitialContext, notJob, signedInProcedure } from "../rpc/context.ts";
import { inReadableRun } from "../workspace/access.ts";
import { act, type Outcome, readDeliverable, saveDeliverable, sendDeliverable } from "./drafts.ts";
import { mailboxOf } from "./mailbox.ts";
import { DraftEdit, editable } from "./model.ts";
import { onLatest, reviewState, reviewsOf } from "./reviews.ts";
import { deliverableView, refusalOf, told } from "./views.ts";

// A person's side of a run's mail drafts (`deliverables/drafts.ts`): the run's list for its widget, one draft as Gmail
// has it now, a save, a send and the answer to its review request. Each reads at use that the caller may read the run
// (`inReadableRun`, the same answer for anything else); saves and sends go only as the person who signed the draft's
// Gmail tool in (`toolMailbox`), checked on the deliverable's turn. A person's own acts: never a Job's.

type Context = InitialContext & { ownerId: string };
const notFound = () => new ORPCError("NOT_FOUND", message("deliverables.notFound"));
const Id = z.string().min(1).max(ID);
const Version = z.number().int().positive();

/** `read` of the deliverable `id`, once the caller may read its run, with its row, its run and its workspace. */
async function inReadableDeliverable<T>(
  context: Context,
  id: string,
  read: (deliverable: typeof table.$inferSelect, run: { id: string; conversationId: string | null }, workspaceId: string) => Promise<T>,
): Promise<T> {
  // Its run, under SYSTEM: the caller then enters that run as any other.
  const [found] = await inScope(SYSTEM, () => context.db.select({ runId: table.runId }).from(table).where(eq(table.id, id)));
  return inReadableRun(
    context,
    found?.runId,
    async (run, place) => {
      const [row] = await context.db.select().from(table).where(eq(table.id, id));
      if (!row) throw notFound();
      return read(row, run, place.workspaceId);
    },
    notFound,
  );
}

/** The error a refusal is, for the page. */
function unless<T>(outcome: Outcome<T>): asserts outcome is { ok: true } & T {
  if (!outcome.ok) {
    const { code, key, values } = refusalOf(outcome);
    throw new ORPCError(code, message(key, values));
  }
}

/** Display names of these people, by id. */
async function namesOf(context: Context, ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return {};
  const rows = await context.db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, wanted));
  return Object.fromEntries(rows.map((r) => [r.id, r.name]));
}

/** The run's drafts, for its widget: each one's latest version as last read (subject, first lines), state and review. No mailbox is read. */
const ofRun = signedInProcedure
  .use(notJob)
  .input(z.object({ runId: Id }))
  .handler(({ input, context }) =>
    inReadableRun(context, input.runId, async () => {
      const rows = await context.db.select().from(table).where(eq(table.runId, input.runId)).orderBy(table.createdAt);
      return Promise.all(
        rows.map(async (d) => {
          const [latest] = await context.db
            .select()
            .from(deliverableVersions)
            .where(eq(deliverableVersions.deliverableId, d.id))
            .orderBy(desc(deliverableVersions.number))
            .limit(1);
          const last = (await reviewsOf(context.db, d.id)).at(-1);
          const review = last && { questionId: last.question.id, version: last.version, ...reviewState(last.question), answeredBy: last.question.answeredBy };
          return {
            id: d.id,
            state: d.state,
            sentAt: d.sentAt,
            version: latest!.number,
            subject: latest!.content?.subject ?? null,
            firstLines: latest!.content ? latest!.content.body.split("\n").slice(0, 3).join("\n").slice(0, 300) : null,
            review: review ?? null,
            // Formatted, or with attachments: read here, sent from Gmail.
            editable: d.state === "draft" && !!latest!.content && editable(latest!.content),
          };
        }),
      );
    }),
  );

/** One draft as Gmail has it now (a change found there recorded first), with what the caller may do with it. */
const get = signedInProcedure
  .use(notJob)
  .input(z.object({ id: Id }))
  .handler(({ input, context }) =>
    inReadableDeliverable(context, input.id, async (row) => {
      const box = await mailboxOf(context, row.toolId);
      const out: Out[] = [];
      const read = await readDeliverable({ db: context.db, mailbox: box?.mailbox ?? null, out }, input.id);
      await told(context.engine, context.db, row.runId, out);
      if (!read) throw notFound();
      const view = await deliverableView(context.db, read);
      // Read, not stored: who signed the tool in now is the only one who saves and sends (`toolMailbox`).
      const signer = box ? await box.signer().catch(() => null) : null;
      const names = await namesOf(context, [
        signer,
        view.review?.addresseeId,
        ...view.versions.flatMap((v) => [v.userId, v.review?.by?.type === "user" ? v.review.by.userId : null]),
      ]);
      return {
        ...view,
        signer: signer ? { name: names[signer] ?? null } : null,
        isSigner: signer === context.ownerId,
        // Only the person asked answers: anyone else who reads the run sees whom it waits for.
        isAddressee: view.review?.addresseeId === context.ownerId,
        names,
      };
    }),
  );

/** Saves the caller's edit as the version after `base`, as the tool's signer, refused when the draft moved past `base`. */
const save = signedInProcedure
  .use(notJob)
  .input(z.object({ id: Id, base: Version, edit: DraftEdit }))
  .handler(({ input, context }) =>
    inReadableDeliverable(context, input.id, async (row) => {
      const box = await mailboxOf(context, row.toolId);
      const out: Out[] = [];
      const saved = await saveDeliverable(
        { db: context.db, mailbox: box?.mailbox ?? null, ...(box ? { signer: box.signer } : {}), out },
        input.id,
        { type: "user", userId: context.ownerId },
        { base: input.base, edit: input.edit },
      );
      await told(context.engine, context.db, row.runId, out);
      unless(saved);
      return { version: saved.version.number };
    }),
  );

/** Sends `version`, exactly, as the tool's signer: only while it is the draft's latest. Its review request closes as sent. */
const send = signedInProcedure
  .use(notJob)
  .input(z.object({ id: Id, version: Version }))
  .handler(({ input, context }) =>
    inReadableDeliverable(context, input.id, async (row) => {
      const box = await mailboxOf(context, row.toolId);
      const out: Out[] = [];
      const sent = await sendDeliverable(
        { db: context.db, mailbox: box?.mailbox ?? null, ...(box ? { signer: box.signer } : {}), out },
        input.id,
        { type: "user", userId: context.ownerId },
        input.version,
      );
      await told(context.engine, context.db, row.runId, out);
      unless(sent);
      return { sentAt: sent.sentAt };
    }),
  );

const Decision = z.discriminatedUnion("decision", [
  z.object({ questionId: Id, version: Version, decision: z.literal("reviewed") }),
  z.object({ questionId: Id, version: Version, decision: z.literal("changes"), feedback: z.string().trim().min(1).max(10_000) }),
]);

/**
 * Its addressee's answer to a draft's review request, on the version they read: Gmail read first, then, in the
 * transaction that records the answer, that version must still be the latest (`onLatest`). A draft Gmail couldn't be
 * read for waits. A conversation whose agent asked is woken to read it.
 */
const answerReview = signedInProcedure
  .use(notJob)
  .input(Decision)
  .handler(async ({ input, context }) => {
    const [asked] = await inScope(SYSTEM, () =>
      context.db
        .select({ deliverableId: deliverableVersions.deliverableId })
        .from(questions)
        .innerJoin(deliverableVersions, eq(deliverableVersions.id, questions.deliverableVersionId))
        .where(eq(questions.id, input.questionId)),
    );
    if (!asked) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    return inReadableDeliverable(context, asked.deliverableId, async (row, run, workspaceId) => {
      const box = await mailboxOf(context, row.toolId);
      const out: Out[] = [];
      const read = await readDeliverable({ db: context.db, mailbox: box?.mailbox ?? null, out }, row.id);
      await told(context.engine, context.db, row.runId, out);
      if (read?.stale) unless({ ok: false, refusal: read.stale });
      const answered = await act("answer", row.id, async () => {
        try {
          await answerItem(
            context,
            { userId: context.ownerId, workspaceId },
            input.questionId,
            { kind: "confirm-outputs", confirmed: input.decision === "reviewed", ...(input.decision === "changes" ? { feedback: input.feedback } : {}) },
            onLatest(input.version),
          );
          return { ok: true as const };
        } catch (error) {
          if (!(error instanceof ORPCError)) throw error;
          return { ok: false as const, refusal: (error.code as string).toLowerCase(), error };
        }
      });
      if (!answered.ok) throw answered.error;
      // Its agent reads the decision with the draft; a conversation's is woken to.
      if (run.conversationId === run.id)
        await context.engine
          .wakeChat(run.id, { kind: "event", event: "review-answered", deliverableId: row.id }, context.ownerId)
          .catch((err: unknown) => logError("review wake failed", err, { ref: run.id }));
    });
  });

export const deliverables = { ofRun, get, save, send, answerReview };
