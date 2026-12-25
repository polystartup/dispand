import { ORPCError } from "@orpc/server";
import { type Answer, type QuestionPayload, storable, TEXT } from "@dispand/runner-protocol";
import { and, eq, inArray, ne, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { proposals, questions, runs, spending } from "../db/schema.ts";
import type { PlatformApp } from "../platform/call.ts";
import { answerText } from "../engine/answers.ts";
import { EngineError, passOn } from "../engine/errors.ts";
import type { QuestionRow } from "../engine/views.ts";
import { isRunBound } from "../engine/views.ts";
import { qualifies } from "../engine/routing.ts";
import { message } from "../messages/index.ts";
import { managerNames } from "../platform/proposals.ts";
import { isFor } from "../spending/items.ts";
import { type Drops, dropsMore, itemDrops } from "../triggers/drops.ts";
import { manages } from "../workspace/authorize.ts";

// The one way a person answers an item of their Inbox (an Approval, a question), from the Inbox or a chat alike: every
// check is read at use, in the transaction that records the answer. The answerer is the item's addressee, it still waits
// (the first answer settles it; a later one is a CONFLICT), and an Approval of a proposal holding an item only a manager
// may make (`PlatformTool.manager`) is approved only by someone who manages the workspace now, or refused naming who does.

/** Questions of the workspace's runs, and its items about spending, which hang on its spending rows instead (`spending/items.ts`). */
export const ofWorkspace = (db: Db | Tx, workspaceId: string) =>
  or(
    inArray(questions.runId, db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId))),
    inArray(questions.spendingId, db.select({ id: spending.id }).from(spending).where(eq(spending.workspaceId, workspaceId))),
  );

/**
 * A person's Inbox items in a workspace: every Question and Approval addressed to them, and, while they manage it, every
 * notice about its spending (`isFor`); never a consult, which an agent's Job answers (`engine/consults.ts`).
 */
export const inbox = (db: Db | Tx, userId: string, workspaceId: string) =>
  and(isFor(db, userId, workspaceId), ne(questions.kind, "consult"), ofWorkspace(db, workspaceId));

/**
 * Throws BAD_REQUEST when the answer doesn't fit the question; returns what to deliver (a listed
 * label exactly as listed, free text trimmed). Free-text "Other" is any string, so a label the question doesn't list can't be told
 * from it: it reaches the agent as the owner's own words.
 */
export function check(payload: QuestionPayload, answer: Answer): Answer {
  if (payload.kind !== answer.kind) throw new ORPCError("BAD_REQUEST", message("questions.answer.mismatch"));
  let delivered = answer;
  if (payload.kind === "choice" && answer.kind === "choice") {
    const answers: Record<string, string | string[]> = {};
    const asked = payload.questions.map((q) => q.question);
    if (Object.keys(answer.answers).some((k) => !asked.includes(k))) throw new ORPCError("BAD_REQUEST", message("questions.answer.notAsked"));
    for (const q of payload.questions) {
      const given = answer.answers[q.question];
      const labels = new Set(q.options.map((o) => o.label));
      // A listed label stays exactly as listed (the runner matches labels exactly); only free text is trimmed.
      const picks = (Array.isArray(given) ? given : given === undefined ? [] : [given]).map((p) => (labels.has(p) ? p : p.trim()));
      if (picks.length === 0 || picks.some((p) => p === "")) throw new ORPCError("BAD_REQUEST", message("questions.answer.missing", { question: q.question }));
      if (!q.multiSelect && picks.length > 1) throw new ORPCError("BAD_REQUEST", message("questions.answer.oneOnly", { question: q.question }));
      if (new Set(picks).size !== picks.length) throw new ORPCError("BAD_REQUEST", message("questions.answer.duplicate", { question: q.question }));
      answers[q.question] = Array.isArray(given) ? picks : picks[0]!;
    }
    delivered = { kind: "choice", answers };
  }
  if (payload.kind === "permission" && answer.kind === "permission" && answer.decision === "allow-always" && !payload.canAlwaysAllow) {
    throw new ORPCError("BAD_REQUEST", message("questions.answer.notForGood"));
  }
  return delivered;
}

/** What a proposal's card said an item of it, by its index, drops of a trigger (`triggers/drops.ts`). */
export type DropsRead = ({ item: number } & Drops)[];

/** Who answers, and where: their Inbox in that workspace. */
export type Answerer = { userId: string; workspaceId: string };

/**
 * `answer`, given by `answerer` to the item `questionId` of their Inbox. Throws an ORPCError for a refusal. An approved
 * manager's step is then made (`applyManagerStep`), whatever that gives: the answer stands. `read`: what the proposal's
 * card said its items drop.
 */
export async function answerItem(app: PlatformApp, { userId, workspaceId }: Answerer, questionId: string, answer: Answer, read: DropsRead = []): Promise<void> {
  const { db, engine } = app;
  const [q] = await db
    .select()
    .from(questions)
    .where(and(eq(questions.id, questionId), inbox(db, userId, workspaceId)));
  // A notice is acknowledged (`acknowledge`), never answered: it has no run to deliver to.
  if (!q || !isRunBound(q)) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
  // Before anything reads its payload: a closed question takes no answer, and an escalation answers only to whom it
  // goes now, checked at use (`Engine.checkEscalation`), as listing it is.
  if (!q.route && q.status !== "pending") throw new ORPCError("CONFLICT", message("questions.answer.notPending"));
  if (q.route && (q.status !== "pending" || (await engine.checkEscalation(q.id, { type: "user", userId })) !== userId)) {
    // Answered (here, or by a request just before) only for an addressee who still holds its hop, as the history lists it.
    const [now] = await db.select().from(questions).where(eq(questions.id, q.id));
    const answered = now?.status !== "pending" && now?.addresseeId === userId && isRunBound(now) && (await db.transaction((tx) => qualifies(tx, now)));
    throw answered ? new ORPCError("CONFLICT", message("questions.answer.notPending")) : new ORPCError("NOT_FOUND", message("questions.notFound"));
  }
  const delivered = check(q.payload, answer);
  // An orphaned question's answer goes as a message (its words, with a prefix), and any question
  // can become orphaned before delivery: the message must fit the protocol too, or it would be lost.
  const asMessage = answerText({ payload: q.payload, answer: delivered });
  if (asMessage.length > TEXT || !storable(asMessage)) {
    throw new ORPCError("BAD_REQUEST", message("questions.answer.tooLong", { max: TEXT - 100 }));
  }
  // The engine's pending → answered update is the atomic step: a second answer finds nothing pending.
  await engine
    .answer(q.id, delivered, { type: "user", userId }, async (tx, locked) => {
      await managingAnswerer(tx, locked, delivered, userId, workspaceId);
      await droppingAsRead(tx, locked, delivered, { userId, workspaceId }, read);
    })
    .catch((err: unknown) => {
      // The engine's errors on this path all carry their message's key (`data`).
      if (err instanceof EngineError && err.code === "INVALID") throw new ORPCError("BAD_REQUEST", passOn(err));
      if (err instanceof EngineError && err.code === "NOT_PENDING") throw new ORPCError("CONFLICT", passOn(err));
      if (err instanceof EngineError && err.code === "FORBIDDEN") throw new ORPCError("FORBIDDEN", passOn(err));
      // A question that is no longer the caller's: re-addressed, or an escalation moved on (checked at use by the engine, as it records the answer).
      if (err instanceof EngineError && err.code === "NOT_FOUND") throw new ORPCError("NOT_FOUND", passOn(err));
      throw err;
    });
  if (q.proposalId && delivered.kind === "permission" && delivered.decision !== "deny") {
    // Loaded here, not imported: the tools import the router, which imports this module's procedure.
    const { applyManagerStep } = await import("../platform/manager-steps.ts");
    await applyManagerStep(app, q.id);
    // An Approval a connected app asked: no session waits to apply it, so Dispand does (`connector/approvals.ts`).
    const { applyApproved } = await import("../connector/approvals.ts");
    await applyApproved(app, q.id);
  }
}

/**
 * Refuses `userId`'s answer, read in its transaction: approving a proposal that holds an item only a
 * manager may make, while they don't manage the workspace. A decline makes nothing: anyone it is addressed to may give it.
 */
async function managingAnswerer(tx: Tx, q: QuestionRow, answer: Answer, userId: string, workspaceId: string): Promise<void> {
  if (!q.proposalId || answer.kind !== "permission" || answer.decision === "deny") return;
  const [asked] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, q.proposalId));
  // Loaded here, not imported: the tools import the router, which imports this module's procedure.
  const { ALL_TOOLS } = await import("../platform/call.ts");
  const managerOnly = new Set(ALL_TOOLS.filter((t) => t.manager).map((t) => t.name));
  if (!asked?.items.some((item) => managerOnly.has(item.tool)) || (await manages(tx, workspaceId, userId))) return;
  throw new EngineError("FORBIDDEN", message("questions.answer.managerOnly", { managers: (await managerNames(tx, q.runId)).join(", ") }));
}

/**
 * Refuses `userId`'s approval of a proposal, read in its transaction, when an item of it would now drop more of a trigger than the card
 * said (`read`); else keeps with each item what it said, which its change checks again with the trigger locked (`triggers.update`).
 */
async function droppingAsRead(tx: Tx, q: QuestionRow, answer: Answer, { userId, workspaceId }: Answerer, read: DropsRead): Promise<void> {
  if (!q.proposalId || answer.kind !== "permission" || answer.decision === "deny") return;
  const [asked] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, q.proposalId)).for("update");
  if (!asked) return;
  const said = new Map(read.map(({ item, waiting, polls }) => [item, { waiting, polls }]));
  const now = await itemDrops({ db: tx, ownerId: userId }, workspaceId, asked.items);
  if ([...now].some(([index, drops]) => dropsMore(drops, said.get(index)))) throw new EngineError("INVALID", message("questions.answer.dropsMore"));
  if (!said.size) return;
  const items = asked.items.map((item, index) => (said.has(index) ? { ...item, drops: said.get(index)! } : item));
  await tx.update(proposals).set({ items }).where(eq(proposals.id, q.proposalId));
}
