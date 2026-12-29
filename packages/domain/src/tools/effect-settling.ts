import type { Answer } from "@dispand/runner-protocol";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { type AnsweredBy, questions, runs, toolEffects, tools, user } from "../db/schema.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { answerBy, firstHop } from "../engine/routing.ts";
import { lockRun } from "../engine/step-rows.ts";
import { runBound, type QuestionRow } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { meter } from "../telemetry/index.ts";
import { mayKnow, OWNER_AWAY, uncertainCalls } from "./effects.ts";

// Settling a call whose outcome is unknown (`tool_effects`, `uncertain`): the agent checks the service and says what came of it
// (`settle_call`), or a person is asked: in a Question apart from the run for an agent's call (no session waits on it, the agent
// goes on and the same call is refused meanwhile), on its step for a Tool step's (the step waits for it). Either frees the same call:
// `happened` and `notHappened` let it go out again (it is the agent's choice then), `declined` keeps refusing it. Nothing
// settles a call twice: the first answer stands, and the other side is told.

const counts = meter("tools");

type EffectRow = typeof toolEffects.$inferSelect;
/** What can come of a call nobody knows the outcome of. */
export type Settled = "happened" | "notHappened" | "declined";

/** The Question's options, as its answer names them. */
export const OPTIONS = {
  happened: "It happened",
  notHappened: "It didn't happen: do it again",
  declined: "Don't do it again",
} as const satisfies Record<Settled, string>;

/** Why a Tool step's call made again on a person's word was refused (`startEffect`): its tool goes elsewhere, or as another account. */
export const CHANGED = "The tool's address or account changed since: check again before repeating it.";

const when = (row: Pick<EffectRow, "startedAt">) => row.startedAt.toISOString().slice(0, 16).replace("T", " ") + " UTC";

/**
 * What the agent reads after a call whose answer was lost: its id, and how to settle it, or who settles it for an agent that
 * has no `settle_call` (`askedFor`). Fixed words, Dispand's own.
 */
export function uncertainNotice(id: string, askedFor?: "person" | "nobody"): string {
  const unknown = `[Dispand] The outcome of this call is unknown (id ${id}): it may or may not have happened.`;
  if (askedFor === "person")
    return `${unknown} A person was asked whether it happened; until they answer, this same call is refused. Go on with other work, or end.`;
  if (askedFor === "nobody") return `${unknown} Nobody can be asked whether it happened, so this same call isn't made again. Go on without it, or end.`;
  return `${unknown} Read the service to check (for mail, its Sent Items or Drafts), then call settle_call with id "${id}" and outcome happened, didNotHappen or cannotTell. Until then, this same call is refused.`;
}

/**
 * A call whose answer was lost, of a Job whose agent has no `settle_call` (a workflow run's session, a Job with no person: no tools of
 * Dispand's, `platform/cloud.ts`): its person is asked at once (`askAboutEffect`). Gives who settles it, and the workspace whose Inbox
 * changed; null for an agent that settles it itself, or a call settled meanwhile.
 */
export async function askForAgent(db: Db, effectId: string): Promise<{ askedFor: "person" | "nobody"; workspaceId: string } | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ e: toolEffects, source: runs.source, ownerId: runs.ownerId, agentId: runs.agentId })
      .from(toolEffects)
      .innerJoin(runs, eq(runs.id, toolEffects.runId))
      .where(and(eq(toolEffects.id, effectId), eq(toolEffects.state, "uncertain")))
      .for("update", { of: toolEffects });
    if (!row || (row.source === "agent" && row.ownerId && row.agentId)) return null;
    // Asked already, or a Tool step's call: its step asks its person itself (`ToolCalls.waitFor`), waiting on the answer.
    if (row.e.questionId || row.e.stepRunId) return { askedFor: "person", workspaceId: row.e.workspaceId };
    const asked = await askAboutEffect(tx, row.e);
    if (!asked) return null;
    return { askedFor: "question" in asked ? "person" : "nobody", workspaceId: row.e.workspaceId };
  });
}

/**
 * Why the same call isn't made again (`startEffect`'s `blocked`): what the agent can do about it, or who settles it for an agent
 * that has no `settle_call` (`askedFor`). `reader`: whom the call now stands for (`mayKnow`): of one they may not know of, only
 * that it is refused.
 */
export function refusalText(row: EffectRow, askedFor?: "person" | "nobody", reader: string | null = null): string {
  if (!mayKnow(row, reader)) return "Not called: this same call may already have been made, and it isn't settled yet. Go on without it, or end.";
  if (row.state === "calling") return `Not called: this same call is under way (id ${row.id}); its answer comes back to the call that made it.`;
  if (row.state === "declined" || askedFor === "nobody")
    return `Not called: a person chose not to make this same call again, or nobody could be asked (id ${row.id}). Go on without it, or end.`;
  if (askedFor === "person")
    return `Not called: this same call (id ${row.id}, made at ${when(row)}) may already have happened. A person was asked whether it happened; until they answer, it is refused. Go on with other work, or end.`;
  const asked = row.questionId ? " A person was asked whether it happened; their answer settles it." : "";
  return `Not called: this same call (id ${row.id}, made at ${when(row)}) may already have happened, and it isn't settled yet.${asked} Read the service to check, then call settle_call with id "${row.id}" and outcome happened, didNotHappen or cannotTell.`;
}

/** One `tool.settled` row: the Job, the tool, the action, what came of it and who said so. Never the input. */
async function recordSettled(tx: Tx, row: EffectRow, state: Settled, by: { kind: "agent" | "user" | "nobody"; id?: string }) {
  const [run] = await tx.select({ ownerId: runs.ownerId, agentId: runs.agentId }).from(runs).where(eq(runs.id, row.runId));
  const [tool] = await tx.select({ name: tools.name }).from(tools).where(eq(tools.id, row.toolId));
  // One with a person's private account is theirs alone, as its `tool.uncertain` row (`recordUncertain`).
  const [own] = row.ownUserId ? await tx.select({ id: user.id }).from(user).where(eq(user.id, row.ownUserId)) : [];
  await recordAudit(tx, {
    workspaceId: row.workspaceId,
    ownerId: own?.id ?? run?.ownerId ?? null,
    // A person's answer is theirs: "do it again" lets an outside action go once more on their word.
    actor: by.kind === "user" && by.id ? { type: "user", userId: by.id } : { type: "job", runId: row.runId },
    agentId: run?.agentId ?? null,
    jobId: row.runId,
    action: "tool.settled",
    resource: { type: "tool", id: row.toolId },
    details: {
      toolId: row.toolId,
      ...(tool ? { toolName: tool.name } : {}),
      action: row.action,
      // Audit kinds are lower case.
      outcome: state === "notHappened" ? "not_happened" : state,
      answeredBy: by.kind,
      ...(row.ownUserId ? { scope: "person" } : {}),
    },
  });
  counts.counter("dispand.tool.settled").add(1, { "dispand.tool.effect": state, "dispand.answer.by": by.kind });
}

/** Sets an `uncertain` call's outcome (or `row.state`'s), with its Audit row. False when it isn't in that state any more (settled meanwhile). */
async function settle(tx: Tx, row: EffectRow, state: Settled, by: { kind: "agent" | "user" | "nobody"; id?: string }): Promise<boolean> {
  const [done] = await tx
    .update(toolEffects)
    .set({ state, settledAt: new Date(), settledBy: by.kind === "user" ? by.id! : by.kind })
    .where(and(eq(toolEffects.id, row.id), eq(toolEffects.state, row.state === "declined" ? "declined" : "uncertain")))
    .returning({ id: toolEffects.id });
  if (!done) return false;
  await recordSettled(tx, row, state, by);
  return true;
}

/**
 * Asks whoever the Job's questions go to whether the call happened (`firstHop`: its person, else as an escalation), in a
 * Question that moves on as any routed one if nobody answers. One made with a person's private account is asked of them
 * alone, unrouted: it never moves on nor to anyone else, as only they are told of it (`uncertainOf`). With nobody to ask,
 * the call isn't made again (`declined`, by nobody): the Job goes on without it. A Tool step's is the step's: its caller has
 * the step wait (`syncWaiting`). `changed`: a Tool step's call made again was refused, as its tool goes elsewhere or as another
 * account now (`startEffect`): they are told so, and offered only to take it as done or to fail it.
 */
export async function askAboutEffect(tx: Tx, row: EffectRow, changed = false): Promise<{ question: QuestionRow } | { declined: true } | null> {
  if (row.questionId) return null;
  // Asked only of one who may know of it (`mayKnow`): a private account's person alone, else the Job's first hop.
  const hop = row.ownUserId ? await ownerHop(tx, row.ownUserId) : await firstHop(tx, row.runId, undefined);
  if (!hop) {
    await settle(tx, row, "declined", { kind: "nobody" });
    return { declined: true };
  }
  const [run] = await tx.select({ ownerId: runs.ownerId }).from(runs).where(eq(runs.id, row.runId));
  const [tool] = await tx.select({ name: tools.name }).from(tools).where(eq(tools.id, row.toolId));
  const name = tool?.name ?? "a deleted tool";
  // A Tool step acts on the answer itself; an agent's call is only let out again, should the agent make it.
  const options = row.stepRunId
    ? [
        { label: OPTIONS.happened, description: "Its step fails, as its result can't be read back." },
        ...(changed ? [] : [{ label: OPTIONS.notHappened, description: "Its step makes the call once more, asked as usual." }]),
        { label: OPTIONS.declined, description: "Its step fails, and the workflow with it." },
      ]
    : [
        { label: OPTIONS.happened, description: "Nothing is done again." },
        { label: OPTIONS.notHappened, description: "The agent may make this call once more, asked as usual: nothing runs by itself." },
        { label: OPTIONS.declined, description: "The agent goes on without it." },
      ];
  const question = changed
    ? `${CHANGED} ${row.action} on ${name}, at ${when(row)} (call ${row.id}). Did it happen?`
    : `Did this happen? ${row.action} on ${name}, at ${when(row)} (call ${row.id}). Its answer was lost, so Dispand can't tell.`;
  const [q] = await tx
    .insert(questions)
    .values({
      id: newId("q"),
      ownerId: hop.addresseeId ?? run?.ownerId ?? null,
      addresseeId: hop.addresseeId,
      runId: row.runId,
      placement: "notifications",
      kind: "question",
      ...(row.stepRunId ? { stepRunId: row.stepRunId } : { apart: true }),
      route: hop.route,
      answerBy: hop.route ? answerBy(hop.route.hop) : null,
      payload: { kind: "choice", questions: [{ question, header: "Outcome unknown", options, multiSelect: false }] },
      about: { tool: name, toolId: row.toolId, action: row.action, description: "" },
      status: "pending",
    })
    .returning();
  await tx.update(toolEffects).set({ questionId: q!.id }).where(eq(toolEffects.id, row.id));
  const asked = runBound(q!);
  await recordInteraction(tx, asked, "created");
  meter("engine").counter("dispand.questions.opened").add(1, { "dispand.question.kind": "question" });
  return { question: asked };
}

/** A private account's person, while they are still a person of the install: the only one asked about its calls. */
async function ownerHop(tx: Tx, userId: string): Promise<{ addresseeId: string; route: null } | null> {
  const [own] = await tx
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.id, userId), isNull(user.archivedAt)));
  return own ? { addresseeId: own.id, route: null } : null;
}

/** Whether `q` asks about a call made with a person's private account (`askAboutEffect`): never given to anyone else. */
export async function privateCallAsked(tx: Tx, q: Pick<QuestionRow, "id" | "kind" | "about">): Promise<boolean> {
  if (q.kind !== "question" || !q.about?.toolId) return false;
  const [row] = await tx
    .select({ id: toolEffects.id })
    .from(toolEffects)
    .where(and(eq(toolEffects.questionId, q.id), isNotNull(toolEffects.ownUserId)));
  return !!row;
}

/** The option an answer to an effect's Question picked; undefined for anything else (nobody answered, or words of their own). */
function outcomeOf(q: QuestionRow, answer: Answer): Settled | undefined {
  if (answer.kind !== "choice" || q.payload.kind !== "choice") return undefined;
  const said = answer.answers[q.payload.questions[0]!.question];
  const label = Array.isArray(said) ? said[0] : said;
  return (Object.keys(OPTIONS) as Settled[]).find((k) => OPTIONS[k] === label);
}

/**
 * The answer to an effect's Question, in its transaction (`QuestionFlow.grantFromAnswer`, and `moveOn` when nobody is left):
 * the call's outcome. Gives the call when this settled it, for its Tool step to go on (`Engine.toolSettled`), or the Question
 * asked again after words of a person's own, for its page.
 */
export async function settleFromAnswer(tx: Tx, q: QuestionRow, answer: Answer, by?: AnsweredBy): Promise<EffectRow | { again: QuestionRow } | null> {
  if (q.kind !== "question" || !q.about?.toolId) return null;
  const [row] = await tx.select().from(toolEffects).where(eq(toolEffects.questionId, q.id)).for("update");
  // Only one who may know of the call settles it (`mayKnow`): anyone else's answer changes nothing (the agent can still settle it).
  if (!row || (by?.type === "user" && !mayKnow(row, by.userId))) return null;
  const picked = outcomeOf(q, answer);
  // A person's words of their own (the form's Other) say none of the three: nothing is settled on a guess, they are asked again.
  if (!picked && by?.type === "user") {
    const [open] = await tx.update(toolEffects).set({ questionId: null }).where(eq(toolEffects.id, row.id)).returning();
    const asked = open ? await askAboutEffect(tx, open) : null;
    if (asked && "question" in asked) return { again: asked.question };
    // Nobody left to ask them again: not made again, as when nobody answers.
    return asked ? { ...row, state: "declined", settledBy: "nobody" } : null;
  }
  // Nobody left to answer: the call isn't made again.
  const state = picked ?? "declined";
  const who = by?.type === "user" ? { kind: "user" as const, id: by.userId } : { kind: "nobody" as const };
  return (await settle(tx, row, state, who)) ? { ...row, state, settledBy: who.kind === "user" ? who.id : who.kind } : null;
}

/**
 * What `settle_call` tells the agent: the call's outcome as it now stands, or why it changed nothing. `asked`: the workspace whose
 * Inbox changed (a Question opened or ended). `changed`: the Job page's line changed.
 */
export type SettleResult = { text: string; asked?: string; changed: boolean };

/**
 * The agent says what came of a call of its own Job whose outcome is unknown, once it read the service: it `happened`, it
 * `didNotHappen`, or it `cannotTell` (a person is asked). A Question still waiting for a person ends, as nobody needs to
 * answer it now. Works whatever became of the tool since: only the record is read.
 */
/** Whether the Job's conversation is shared: a call made with a person's private account is then neither told of nor settled there. */
async function sharedSince(tx: Tx, runId: string): Promise<boolean> {
  const conversation = alias(runs, "conversation");
  const [found] = await tx
    .select({ sharedAt: conversation.sharedAt })
    .from(runs)
    .innerJoin(conversation, eq(conversation.id, runs.conversationId))
    .where(eq(runs.id, runId));
  return !!found?.sharedAt;
}

/**
 * Settles an uncertain call as happened on what its tool's host shows (`git/look.ts` `lookedBack`): by nobody, with its Audit
 * row; its Question, if a person was asked, needs no answer now. False when it isn't uncertain any more.
 */
export async function settleLooked(db: Db, runId: string, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await lockRun(tx, runId))) return false;
    const [row] = await tx
      .select()
      .from(toolEffects)
      .where(and(eq(toolEffects.id, id), eq(toolEffects.runId, runId)))
      .for("update");
    if (row?.state !== "uncertain" || !(await settle(tx, row, "happened", { kind: "nobody" }))) return false;
    if (row.questionId) {
      const [ended] = await tx
        .update(questions)
        .set({ status: "expired", answerBy: null })
        .where(and(eq(questions.id, row.questionId), eq(questions.status, "pending")))
        .returning();
      if (ended) await recordInteraction(tx, runBound(ended), "expired");
    }
    return true;
  });
}

export async function settleCall(db: Db, runId: string, id: string, outcome: "happened" | "didNotHappen" | "cannotTell"): Promise<SettleResult> {
  return db.transaction(async (tx) => {
    // Its run first, then the call, then its Question: the order an answer takes them in (`QuestionFlow.answer`).
    if (!(await lockRun(tx, runId))) return { text: `No call of this Job has the id "${id}".`, changed: false };
    const [row] = await tx
      .select()
      .from(toolEffects)
      .where(and(eq(toolEffects.id, id), eq(toolEffects.runId, runId)))
      .for("update");
    // The agent stands for a private account's person while they are here and its Job isn't shared, else for nobody (`mayKnow`).
    const agent = row?.ownUserId && row.ownUserId !== OWNER_AWAY && !(await sharedSince(tx, runId)) ? row.ownUserId : null;
    if (!row || !mayKnow(row, agent)) return { text: `No call of this Job has the id "${id}".`, changed: false };
    if (row.state === "calling") return { text: "That call is still under way: its result comes back to you.", changed: false };
    // A Tool step's waits for its person's answer, which alone moves that step on.
    if (row.stepRunId) return { text: "That call is a Tool step's: a person says what came of it.", changed: false };
    // Not made again only because nobody could be asked: what the agent found out since frees it.
    const unasked = row.state === "declined" && row.settledBy === "nobody" && outcome !== "cannotTell";
    if (row.state !== "uncertain" && !unasked) return { text: `Already settled: ${settledWords(row.state)}`, changed: false };
    if (outcome === "cannotTell") {
      if (row.questionId) return { text: "A person was already asked whether it happened. Until they answer, this same call is refused.", changed: false };
      const asked = await askAboutEffect(tx, row);
      if (asked && "declined" in asked)
        return { text: "Nobody can be asked whether it happened, so this same call isn't made again. Go on without it, or end.", changed: true };
      return {
        text: "A person was asked whether it happened. Until they answer, this same call is refused: go on with other work, or end.",
        changed: true,
        asked: row.workspaceId,
      };
    }
    const state: Settled = outcome === "happened" ? "happened" : "notHappened";
    await settle(tx, row, state, { kind: "agent" });
    // Its Question, if a person was asked: nobody needs to answer it now.
    if (row.questionId) {
      const [ended] = await tx
        .update(questions)
        .set({ status: "expired", answerBy: null })
        .where(and(eq(questions.id, row.questionId), eq(questions.status, "pending")))
        .returning();
      if (ended) await recordInteraction(tx, runBound(ended), "expired");
    }
    return {
      text:
        state === "happened"
          ? "Settled: it happened. Don't make it again unless you mean to do it twice."
          : "Settled: it didn't happen. You may make the call again.",
      changed: true,
      ...(row.questionId ? { asked: row.workspaceId } : {}),
    };
  });
}

const settledWords = (state: EffectRow["state"]) =>
  ({
    happened: "it happened.",
    notHappened: "it didn't happen; the call may be made again.",
    declined: "a person chose not to make it again.",
    done: "it was carried out.",
    failed: "it failed.",
    uncertain: "unknown.",
    calling: "under way.",
  })[state];

/** What a cloud agent's call is recorded under (`tool_effects.call_id`): its session's, and the id of that one invocation. */
export const cutCallId = (sessionId: string, ref: string) => `${sessionId}:${ref}`;

/**
 * The answer to a cloud agent's call cut by a restart (`CloudRunner.answerCut`), from its record: carried out, refused, or unknown,
 * with the id to settle it by (one still `calling` is the gone process's: unknown now). Null when it has none: it changed nothing,
 * or never went out.
 */
export async function cutCallText(db: Db, callId: string): Promise<string | null> {
  const [row] = await db.select().from(toolEffects).where(eq(toolEffects.callId, callId)).orderBy(desc(toolEffects.startedAt)).limit(1);
  if (!row) return null;
  if (row.state === "calling") await uncertainCalls(db, eq(toolEffects.id, row.id));
  // Told to the agent as to nobody (`mayKnow`): a person's private account's outcome isn't told where the conversation may have been
  // shared since. A same call is still refused, with its id (`refusalText`).
  if (!mayKnow(row, null)) return null;
  if (row.state === "done")
    return "This call was cut, by a restart or a move of the workspace, once it was carried out, and its answer was lost: it happened. Don't make it again unless you mean to do it twice; read the service for its result.";
  // An error answer doesn't say nothing changed: a service may act, then fail.
  if (row.state === "failed")
    return "This call was cut, by a restart or a move of the workspace, once its service answered with an error. An error doesn't always mean nothing changed: read the service before making it again.";
  if (row.state === "calling" || row.state === "uncertain")
    return `This call was cut while it was running, by a restart or a move of the workspace. ${uncertainNotice(row.id, (await askForAgent(db, row.id))?.askedFor)}`;
  return `This call was cut while it was running, by a restart or a move of the workspace, and settled since: ${settledWords(row.state)}`;
}
