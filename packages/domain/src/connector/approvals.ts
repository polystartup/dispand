import { eq } from "drizzle-orm";
import { approvalMessage } from "../cloud/builtins.ts";
import { questions } from "../db/schema.ts";
import type { Engine } from "../engine/engine.ts";
import { recordInteraction } from "../engine/interactions.ts";
import { lockRun } from "../engine/step-rows.ts";
import { runBound } from "../engine/views.ts";
import { newId } from "../ids.ts";
import type { Db } from "../db/client.ts";
import { attachProposal } from "../platform/proposals.ts";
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
