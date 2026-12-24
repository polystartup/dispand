import { and, eq, isNull, sql } from "drizzle-orm";
import { approvalMessage } from "../cloud/builtins.ts";
import { connectorGrants, proposals, questions, runs } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { lockRun } from "../engine/step-rows.ts";
import { runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import type { Db } from "../db/client.ts";
import { applyProposal, type PlatformApp, type ToolResult } from "../platform/call.ts";
import { jobOf } from "../platform/manager-steps.ts";
import { attachProposal } from "../platform/proposals.ts";
import { logError } from "../log.ts";
import { meter } from "../telemetry/index.ts";
import type { ConnectorGrant } from "./grants.ts";

// `request_approval` for a conversation held in an AI host: no session waits on it, so the Approval goes to its person's
// Inbox, as a manager's step does (`platform/manager-steps.ts`). The host gets its id and its link; the person answers in
// Dispand. A proposal it names is the conversation's own, asked once (`attachProposal`); any other is asked in words only.

const asked = meter("connector").counter("dispand.connector.approvals", { description: "Approvals a connected app asked, with a proposal or in words" });

/** What asking needs of the app. */
export type ApprovalsApp = { db: Db; engine: Pick<Engine, "questionChanged">; appUrl: string };

/** The Approval's id, whether it waits, and where its person answers it; or the error for the host. */
export type Requested = { ok: true; output: { approval: string; status: "waiting"; link: string; proposal?: string } } | { ok: false; error: string };

/** Asks `grant`'s person to approve what `args` says, in the conversation `runId` (checked as the grant's by its caller). */
export async function requestApproval(app: ApprovalsApp, grant: ConnectorGrant, runId: string, args: unknown): Promise<Requested> {
  const words = approvalMessage(args);
  if ("error" in words) return { ok: false, error: words.error };
  const made = await app.db.transaction(async (tx) => {
    const run = await lockRun(tx, runId);
    if (!run || (run.status !== "running" && run.status !== "waiting")) return null;
    const id = newId("q");
    const [row] = await tx
      .insert(questions)
      .values({
        id,
        ownerId: grant.userId,
        addresseeId: grant.userId,
        runId,
        placement: "notifications",
        kind: "approval",
        payload: { kind: "permission", toolName: "request_approval", input: words, canAlwaysAllow: false },
        status: "pending",
      })
      .returning();
    const proposalId = await attachProposal(tx, runId, id, words);
    if (proposalId) await tx.update(questions).set({ proposalId }).where(eq(questions.id, id));
    await recordInteraction(tx, runBound({ ...row!, proposalId }), "created");
    return { id, proposalId };
  });
  if (!made) return { ok: false, error: "This conversation is over: start a new one with stem_start." };
  asked.add(1, { "dispand.result": made.proposalId ? "proposal" : "words" });
  app.engine.questionChanged(grant.workspaceId);
  const link = new URL(`/inbox?item=${made.id}&w=${grant.workspaceId}`, app.appUrl).href;
  return { ok: true, output: { approval: made.id, status: "waiting", link, ...(made.proposalId ? { proposal: made.proposalId } : {}) } };
}

const applied = meter("connector").counter("dispand.connector.applied", { description: "Approved proposals of connected apps' conversations, by outcome" });

/**
 * The proposal `questionId` asked for, its status, and the conversation it is of: null when it is no connector's, or its
 * connection has ended (the hourly pass expires its Approvals later; nothing is made for it meanwhile).
 */
async function hostProposal(db: Db, questionId: string) {
  const [found] = await db
    .select({ proposalId: proposals.id, status: proposals.status, runId: runs.id })
    .from(proposals)
    .innerJoin(runs, eq(runs.id, proposals.runId))
    .innerJoin(connectorGrants, and(eq(connectorGrants.id, sql`${runs.trigger}->>'grantId'`), isNull(connectorGrants.endedAt)))
    .where(and(eq(proposals.questionId, questionId), sql`${runs.trigger}->>'type' = 'connector'`));
  return found ?? null;
}

/** Applies it as the conversation's Job, each item once (`applyProposal`); what was made, or why it stopped. */
async function applyIn(app: PlatformApp, runId: string, proposalId: string): Promise<ToolResult> {
  const job = await jobOf(app.db, runId);
  if (!job) return { ok: false, error: "This conversation is over." };
  const done = await applyProposal(app, job, proposalId).catch((err: unknown): ToolResult => {
    logError("connector apply failed", err, { ref: proposalId });
    return { ok: false, error: "not applied" };
  });
  applied.add(1, { "dispand.result": done.ok ? "applied" : "stopped" });
  return done;
}

/**
 * Once its person approved an Approval of a conversation held in an AI host: Dispand applies its proposal there, as no
 * session waits to (`questions/answer.ts`). A stop is taken up again at the app's next `answer_status`.
 */
export async function applyApproved(app: PlatformApp, questionId: string): Promise<void> {
  const found = await hostProposal(app.db, questionId);
  if (found?.status === "approved") await applyIn(app, found.runId, found.proposalId);
}

/** What `answer_status` gives: whether the Approval waits, or its answer with the person's reason, and what was made. */
export type Status = { approval: string; status: "waiting" | "approved" | "declined" | "expired"; reason?: string; applied?: unknown; link: string };

/**
 * The state of an Approval `grant`'s app asked, by its id: only one of that grant's conversations, for its person; any
 * other id is not found. Approved, its proposal is applied (again: each item once), so a stopped apply goes on.
 */
export async function answerStatus(
  app: PlatformApp & { appUrl: string },
  grant: ConnectorGrant,
  approval: string,
): Promise<{ ok: true; output: Status } | { ok: false; error: string }> {
  const [q] = await app.db
    .select({ id: questions.id, status: questions.status, answer: questions.answer, runId: questions.runId })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(
      and(
        eq(questions.id, approval),
        eq(questions.ownerId, grant.userId),
        eq(questions.kind, "approval"),
        sql`${runs.trigger}->>'type' = 'connector'`,
        sql`${runs.trigger}->>'grantId' = ${grant.grantId}`,
      ),
    );
  if (!q) return { ok: false, error: "Not found: approval names no Approval this connection asked" };
  const link = new URL(`/inbox?item=${q.id}&w=${grant.workspaceId}`, app.appUrl).href;
  if (q.status === "pending") return { ok: true, output: { approval, status: "waiting", link } };
  const answer = q.answer?.kind === "permission" ? q.answer : null;
  if (!answer) return { ok: true, output: { approval, status: "expired", link } };
  const reason = answer.message ? { reason: answer.message } : {};
  if (answer.decision === "deny") return { ok: true, output: { approval, status: "declined", ...reason, link } };
  const found = await hostProposal(app.db, q.id);
  const made = found?.status === "approved" ? await applyIn(app, found.runId, found.proposalId) : null;
  return { ok: true, output: { approval, status: "approved", ...reason, ...(made ? { applied: made.ok ? made.output : { error: made.error } } : {}), link } };
}
