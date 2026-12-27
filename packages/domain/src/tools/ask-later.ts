import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { type AnsweredBy, questions, toolSignInAgents, toolSignIns } from "../db/schema.ts";
import { recordInteraction, recordInteractions } from "../engine/interactions.ts";
import { type QuestionRow, runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { say } from "../messages/index.ts";
import { meter } from "../telemetry/index.ts";
import { serverName } from "./store.ts";
import { keepAnswer, type SignIn } from "./sign-in-for.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";

// The first use of a person's private account by an agent in a trigger's Job: they are asked once for that agent and that account, in
// their Inbox, by a question no session waits on. The Job goes on without the tool, and the trigger fires on; once they allow it, the
// calls after use it. In a chat, the call itself waits for the answer (`platform/approvals.ts`).

const subjectIs = (key: "signIn" | "agentId", values: string[]) => inArray(sql`${questions.remember} -> 'subject' ->> ${sql.raw(`'${key}'`)}`, values);
const waiting = (of: SQL | undefined) => and(eq(questions.status, "pending"), eq(questions.apart, true), of);

/**
 * Asks the person of `chosen`, whose agent they haven't allowed, unless they were already asked and haven't answered, or said no.
 * Whether it asked now.
 */
export function askLater(db: Db, chosen: Extract<SignIn, { agentId: string }>, { runId, action }: { runId: string; action: string }): Promise<boolean> {
  const { tool, mine, agentId } = chosen;
  const name = serverName(tool);
  return db.transaction(async (tx) => {
    // The sign-in held: of two Jobs that ask at once, the second finds the first's question.
    const [held] = await tx.select({ id: toolSignIns.id }).from(toolSignIns).where(eq(toolSignIns.id, mine.id)).for("no key update");
    if (!held) return false;
    const pairs = and(eq(toolSignInAgents.signInId, mine.id), eq(toolSignInAgents.agentId, agentId));
    const [pair] = await tx.select().from(toolSignInAgents).where(pairs);
    // Said no, or allowed since the call read it.
    if (pair && (pair.declined || !pair.removed)) return false;
    const [asked] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.addresseeId, mine.userId), waiting(and(subjectIs("signIn", [mine.id]), subjectIs("agentId", [agentId])))))
      .limit(1);
    if (asked) return false;
    const [row] = await tx
      .insert(questions)
      .values({
        id: newId("q"),
        ownerId: mine.userId,
        addresseeId: mine.userId,
        runId,
        placement: "notifications",
        kind: "approval",
        apart: true,
        // About the agent and the account, not this call: its arguments stay out.
        payload: { kind: "permission", toolName: `${name}: ${action}`, input: {}, canAlwaysAllow: false },
        about: { tool: name, toolId: tool.id, action, description: "", note: say("questions.ownAccountLater", { name }) },
        remember: { scopes: [], subject: { kind: "tool", agentId, toolId: tool.id, action, target: toolPermissionTarget(tool), signIn: mine.id } },
        status: "pending",
      })
      .returning();
    await recordInteraction(tx, runBound(row!), "created");
    meter("engine").counter("dispand.questions.opened").add(1, { "dispand.question.kind": "approval" });
    return true;
  });
}

/** Keeps what the person answered to a question asked apart, in its answer's transaction. Anyone else's answer keeps nothing. */
export async function keepAskedApart(tx: Tx, q: QuestionRow, by?: AnsweredBy): Promise<void> {
  const subject = q.remember?.subject;
  if (!q.apart || q.answer?.kind !== "permission" || by?.type !== "user" || subject?.kind !== "tool" || !subject.signIn) return;
  const [theirs] = await tx
    .select({ id: toolSignIns.id })
    .from(toolSignIns)
    .where(and(eq(toolSignIns.id, subject.signIn), eq(toolSignIns.userId, by.userId)));
  if (theirs) await keepAnswer(tx, theirs.id, subject.agentId, q.answer.decision !== "deny");
}

/**
 * What was asked apart about these sign-ins, or these agents, and waits: its sign-in or its agent ended, or was answered elsewhere. Called once
 * for all of them, after their sign-ins: it holds the questions by id first, as two that end some of the same at once each do.
 */
export async function endAskedApart(tx: Tx, of: { signIns?: string[]; agents?: string[] }): Promise<void> {
  if (of.signIns?.length === 0 || of.agents?.length === 0) return;
  const held = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(and(waiting(and(of.signIns && subjectIs("signIn", of.signIns), of.agents && subjectIs("agentId", of.agents))), isNull(questions.consumedAt)))
    .orderBy(sql`${questions.id} collate "C"`)
    .for("update");
  if (!held.length) return;
  const ended = await tx
    .update(questions)
    .set({ status: "expired", consumedAt: sql`now()` })
    .where(
      inArray(
        questions.id,
        held.map((q) => q.id),
      ),
    )
    .returning();
  await recordInteractions(tx, ended.map(runBound), "expired");
}
