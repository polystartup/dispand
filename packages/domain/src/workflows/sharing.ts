import { restricted } from "../access/kinds.ts";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, runs, user } from "../db/schema.ts";
import { lockRun } from "../engine/step-rows.ts";
import { closedLimit } from "../access/limit-writes.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import { notJob, signedInProcedure } from "../rpc/context.ts";
import { isChatRun } from "../runners/grants.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { inReadableRun, runNotFound } from "../workspace/access.ts";
import { hasRole } from "../workspace/authorize.ts";

// Sharing a conversation with its workspace, and stopping: its person's own act. `runs.shared_at`, on the conversation's
// own row, is all it writes about who reads: everything a run says is read through it, at use (`readableRun`).

const traces = tracer("workspace");
const changes = meter("workspace").counter("dispand.conversation.sharings", {
  description: "Requests to share a conversation or to stop, by what they asked and whether they changed anything",
});

/** Whether the conversation is shared, and the version a request to change it names (`runs.share_version`). */
type Sharing = { shared: boolean; version: number };

/**
 * Shares the person's conversation, or stops, and answers with how it is then. `version` is what their page showed: a
 * request that arrives after a later one finds another and changes nothing, so a share held back never shares again
 * what they have stopped sharing. One sent again finds it done. In the conversation's own workspace, whichever the
 * page has open: its dialog names that one (`sharingOf`).
 */
const setShared = (shared: boolean) =>
  signedInProcedure
    .use(notJob)
    .input(z.object({ runId: z.string(), version: z.number().int().min(0) }))
    .handler(({ input, context }): Promise<Sharing> => {
      const { db, ownerId } = context;
      const asked = shared ? "share" : "stop";
      return inSpan(traces, "conversation.sharing", { "dispand.run.id": input.runId, "dispand.share.asked": asked }, errorKind, (span) =>
        inReadableRun(context, input.runId, async (found) => {
          if (found.conversationId !== found.id || found.ownerId !== ownerId) throw runNotFound();
          // A private trigger's Job is no chat: it stays its owner's alone.
          if (shared && found.source === "agent" && found.def && found.def.trigger.field.type !== "chat") throw runNotFound();
          const { state, changed } = await db.transaction(async (tx) => {
            const run = await lockRun(tx, found.id);
            if (!run) throw runNotFound();
            const now = { shared: run.sharedAt !== null, version: run.shareVersion };
            if (now.shared === shared || now.version !== input.version) return { state: now, changed: false };
            // Nor is one that a private agent has a Job in, consulted too: its Jobs are its owner's alone. A consult opens under this lock.
            if (shared && (await ofPrivateAgent(tx, run.id))) throw new ORPCError("CONFLICT", message("agent.privateChat"));
            // Nor one whose runs used an item not everyone may open: named only to who may open it. A Job keeps its limit under this lock (`limitUse`).
            const held = shared ? await closedLimit(tx, run.id, ownerId) : undefined;
            if (held?.name !== undefined) throw new ORPCError("CONFLICT", message("agent.limitedChat", { name: held.name }));
            if (held) throw new ORPCError("CONFLICT", message("agent.limitedChatUnnamed"));
            // Nothing is left to read: an emptied conversation isn't shared, though one shared before can be stopped.
            if (shared && run.contentRemovedAt) throw new ORPCError("CONFLICT", message("engine.chatRemoved"));
            const version = run.shareVersion + 1;
            await tx
              .update(runs)
              .set({ sharedAt: shared ? new Date() : null, shareVersion: version })
              .where(eq(runs.id, run.id));
            await recordAudit(tx, {
              workspaceId: run.workspaceId,
              ownerId,
              actor: { type: "user", userId: ownerId },
              agentId: run.agentId,
              jobId: run.id,
              action: shared ? "conversation.shared" : "conversation.unshared",
              resource: { type: "job", id: run.id },
            });
            return { state: { shared, version }, changed: true };
          });
          const result = changed ? "changed" : "unchanged";
          span.setAttribute("dispand.result", result);
          changes.add(1, { "dispand.share.asked": asked, "dispand.result": result });
          if (changed) {
            // Each page open on it, or on what it consulted, checks again at the next event of its run: a quiet one gets this.
            const inIt = await db.select({ id: runs.id }).from(runs).where(eq(runs.conversationId, found.id));
            // Read again by each page, so none is told a status older than the engine's last.
            for (const { id } of inIt) context.engine.events.publish(id, { type: "changed", rows: [{ kind: "run", id }] });
          }
          return state;
        }),
      );
    });

/** Whether a private agent has a Job in the conversation. */
const ofPrivateAgent = async (db: Db | Tx, conversationId: string): Promise<boolean> =>
  (
    await db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(agents, eq(agents.id, runs.agentId))
      .where(and(eq(runs.conversationId, conversationId), restricted("agent")))
      .limit(1)
  ).length > 0;

export const share = setShared(true);
export const unshare = setShared(false);

/**
 * How the conversation a run is in stands, for whoever reads the run: which it is, the workspace it is shared with, whether it is shared, whether it is the
 * reader's, and its person's name, null once they may no longer open its workspace. `canShare` false: a private trigger's Job, or a conversation a private agent has a Job in or whose runs used an item not everyone may open, which nobody shares.
 * Null for a run in no conversation.
 */
export async function sharingOf(
  db: Db,
  run: typeof runs.$inferSelect,
  readerId: string,
): Promise<(Sharing & { id: string; workspaceId: string; mine: boolean; person: string | null; canShare?: false }) | null> {
  if (!run.conversationId) return null;
  const [conversation] = await db
    .select({ ownerId: runs.ownerId, sharedAt: runs.sharedAt, version: runs.shareVersion, person: user.name, chat: isChatRun(runs) })
    .from(runs)
    .leftJoin(user, and(eq(user.id, runs.ownerId), hasRole(db, runs.ownerId, runs.workspaceId)))
    .where(eq(runs.id, run.conversationId));
  if (!conversation) return null;
  const { ownerId, sharedAt, version, person } = conversation;
  return {
    id: run.conversationId,
    workspaceId: run.workspaceId,
    shared: sharedAt !== null,
    version,
    mine: ownerId === readerId,
    person,
    // A limit holds back a share, never its stop: one shared already keeps its control.
    ...(conversation.chat && !(await ofPrivateAgent(db, run.conversationId)) && (sharedAt !== null || !(await closedLimit(db, run.conversationId, readerId)))
      ? {}
      : { canShare: false as const }),
  };
}
