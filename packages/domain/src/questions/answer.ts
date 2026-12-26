import { ORPCError } from "@orpc/server";
import { type Answer, type QuestionPayload, storable, TEXT } from "@dispand/runner-protocol";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type ProposalItem, proposals, questions, runs } from "../db/schema.ts";
import type { PlatformApp } from "../platform/call.ts";
import { answerText } from "../engine/answers.ts";
import { EngineError, passOn } from "../engine/errors.ts";
import type { QuestionRow } from "../engine/views.ts";
import { isRunBound } from "../engine/views.ts";
import { qualifies } from "../engine/routing.ts";
import { message } from "../messages/index.ts";
import { managerNames } from "../platform/proposals.ts";
import { newId } from "../ids.ts";
import { errorKind, logError } from "../log.ts";
import { isFor, itemsOf } from "../spending/items.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { manages } from "../workspace/authorize.ts";

// The one way a person answers an item of their Inbox (an Approval, a question), from the Inbox or a chat alike: every
// check is read at use, in the transaction that records the answer. The answerer is the item's addressee, it still waits
// (the first answer settles it; a later one is a CONFLICT), and an Approval of a proposal holding an item only a manager
// may make (`PlatformTool.manager`) is approved only by someone who manages the workspace now, or refused naming who does.
// Several answered in one go (`answerTogether`) are several answers, each through it.

const traces = tracer("questions");
const counts = meter("questions");

/** Questions of the workspace's runs, and its notices, which hang on its spending rows or its plugins instead (`spending/items.ts`). */
export const ofWorkspace = (db: Db | Tx, workspaceId: string) =>
  or(inArray(questions.runId, db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId))), itemsOf(db, workspaceId));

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

/**
 * What a proposal's card named of its items, each by its index: the kinds one drops of a trigger (`triggers/drops.ts`), and the
 * private accounts one opens a trigger to.
 */
export type CardRead = {
  dropKinds?: { item: number; kinds: NonNullable<ProposalItem["dropKinds"]> }[];
  accounts?: { item: number; shown: NonNullable<ProposalItem["accounts"]> }[];
};

/** Who answers, and where: their Inbox in that workspace. */
export type Answerer = { userId: string; workspaceId: string };

/**
 * `answer`, given by `answerer` to the item `questionId` of their Inbox. Throws an ORPCError for a refusal. An approved
 * manager's step is then made (`applyManagerStep`), whatever that gives: the answer stands. `read`: what the
 * proposal's card named of its items. `batch`: the id its Audit row shares with the others answered in the same go (`answerTogether`).
 */
export async function answerItem(
  app: PlatformApp,
  { userId, workspaceId }: Answerer,
  questionId: string,
  answer: Answer,
  { batch, ...read }: CardRead & { batch?: string } = {},
): Promise<void> {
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
    .answer(
      q.id,
      delivered,
      { type: "user", userId },
      async (tx, locked) => {
        await managingAnswerer(tx, locked, delivered, userId, workspaceId);
        await keepRead(tx, locked, delivered, read);
      },
      batch,
    )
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
    // A fix Stem drafted from a plugin's release notes is made as its approver.
    const { applyNotesFix } = await import("../plugins/release-notes-job.ts");
    await applyNotesFix(app, q.id);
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

/** Keeps with each item of an approved proposal what its card named (`read`), and nothing else, which its change checks with the trigger locked (`triggers.update`). */
async function keepRead(tx: Tx, q: QuestionRow, answer: Answer, { dropKinds = [], accounts = [] }: CardRead): Promise<void> {
  if (!q.proposalId || answer.kind !== "permission" || answer.decision === "deny") return;
  const [asked] = await tx.select({ items: proposals.items }).from(proposals).where(eq(proposals.id, q.proposalId)).for("update");
  if (!asked) return;
  const items = asked.items.map(({ dropKinds: _dropKinds, accounts: _accounts, ...item }, index) => {
    const kinds = dropKinds.find((d) => d.item === index)?.kinds;
    const shown = accounts.find((a) => a.item === index)?.shown;
    return { ...item, ...(kinds ? { dropKinds: kinds } : {}), ...(shown ? { accounts: shown } : {}) };
  });
  await tx.update(proposals).set({ items }).where(eq(proposals.id, q.proposalId));
}

/** The most Approvals one answer may be given to at once: as many as a person can read together. */
export const MAX_TOGETHER = 10;

/** What came of one item of `answerTogether`: answered, or why not (`notFound`: not addressed to them, or no such item). */
type Together = "answered" | "alreadyAnswered" | "expired" | "managerOnly" | "notFound" | "failed";

/**
 * One answer to several waiting Approvals of the same agent for the same action of an installed tool: each is its own
 * answer, given by `answerItem`, and one refused leaves the others as they are. Refused whole when those of the
 * answerer's are of two agents or two actions, or one is anything else (a proposal, a checkpoint, an agent's request in
 * its words, a CLI's own tool, an agent's first use of a private account). An item that isn't theirs is `notFound` by itself, whatever it is about; a go with none of
 * theirs is NOT_FOUND.
 */
export async function answerTogether(app: PlatformApp, answerer: Answerer, questionIds: string[], decision: "allow" | "deny") {
  const { db } = app;
  const ids = [...new Set(questionIds)];
  const batch = newId("batch");
  const attributes = { "dispand.batch.id": batch, "dispand.count": ids.length, "dispand.answer.decision": decision };
  return inSpan(traces, "questions.together", attributes, errorKind, async () => {
    const asked = await db
      .select({
        id: questions.id,
        kind: questions.kind,
        about: questions.about,
        proposalId: questions.proposalId,
        rootId: questions.rootId,
        agentId: runs.agentId,
        // A trial's Approval says that what is approved happens for real: it is answered alone.
        trial: sql<boolean>`(${runs.trigger}->>'trial') is not null`,
      })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(inArray(questions.id, ids), inbox(db, answerer.userId, answerer.workspaceId)));
    if (!asked.length) throw new ORPCError("NOT_FOUND", message("questions.notFound"));
    // `about.toolId`: only a call of an installed tool has one. With a `note`, a yes allows more than the call (a person's private account): answered alone.
    const of = asked.map((q) =>
      q.kind === "approval" && q.agentId && q.about?.toolId && !q.about.note && !q.proposalId && !q.rootId && !q.trial
        ? JSON.stringify([q.agentId, q.about.toolId, q.about.action])
        : null,
    );
    if (of.includes(null) || new Set(of).size > 1) throw new ORPCError("BAD_REQUEST", message("questions.answer.notTogether"));
    // Only those checked here as one group are answered: one that became theirs since is `notFound`, whatever it is about.
    const checked = new Set(asked.map((q) => q.id));
    const results: { questionId: string; result: Together }[] = [];
    for (const questionId of ids) {
      const result = !checked.has(questionId)
        ? ("notFound" as const)
        : await answerItem(app, answerer, questionId, { kind: "permission", decision }, { batch }).then(
            () => "answered" as const,
            (err: unknown) => whyNot(db, questionId, err, answerer.userId, decision),
          );
      counts.counter("dispand.questions.together").add(1, { "dispand.answer.decision": decision, "dispand.result": result });
      results.push({ questionId, result });
    }
    return results;
  });
}

/**
 * Why `answerItem` refused an item of a batch. Any other error is logged, and told by what was recorded: it may come after
 * the answer was. Never throws: the items before it are answered and must still be told, and those after it still answered.
 */
async function whyNot(db: Db, questionId: string, err: unknown, userId: string, decision: "allow" | "deny"): Promise<Together> {
  const code = err instanceof ORPCError ? (err.code as string) : null;
  if (code === "NOT_FOUND") return "notFound";
  if (code === "FORBIDDEN") return "managerOnly";
  if (code !== "CONFLICT") logError("questions.together failed", err, { ref: questionId });
  try {
    const [now] = await db
      .select({ status: questions.status, answer: questions.answer, by: questions.answeredBy })
      .from(questions)
      .where(eq(questions.id, questionId));
    if (code === "CONFLICT") return now?.status === "expired" ? "expired" : "alreadyAnswered";
    const recorded = now?.answer?.kind === "permission" && now.answer.decision === decision && now.by?.type === "user" && now.by.userId === userId;
    return recorded ? "answered" : "failed";
  } catch (unread) {
    logError("questions.together unread", unread, { ref: questionId });
    return code === "CONFLICT" ? "alreadyAnswered" : "failed";
  }
}
