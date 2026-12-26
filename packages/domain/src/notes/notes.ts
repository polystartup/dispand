import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/record.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, notes, runs } from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { lockRun } from "../engine/step-rows.ts";
import { newId } from "../ids.ts";
import { jobAgentNameFor } from "../jobs/agent-name.ts";
import { errorKind } from "../log.ts";
import { message } from "../messages/index.ts";
import { isConversation } from "../platform/manager-items.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import { readableRun } from "../workspace/access.ts";

// An agent leaves its person a note without stopping (the Inbox's Updates): plain text from a Job outside a chat, for the
// person an Approval of that Job would go to. Nothing waits on it: the bell never counts it, and the Job goes on.

const traces = tracer("platform");
const counts = meter("platform");

/** Notes one Job may leave. */
export const MAX_NOTES = 3;
/** Characters a note may hold. */
export const MAX_NOTE = 2000;
/** Read notes the Inbox still lists, newest first. */
const READ_SHOWN = 20;

export const LeaveNoteInput = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .max(MAX_NOTE)
    .describe(
      "What your person should know, in plain text (no Markdown; links are shown as text): 3 reply drafts wait in your Gmail Drafts; 2 messages needed nothing.",
    ),
});

export const LEAVE_NOTE_DESCRIPTION = `Leaves your person a note in their Inbox, under Updates, without stopping: what you did and what waits for them elsewhere (drafts in their mail, a file you wrote). You go on at once; nobody answers it. Use it once, at the end of an unattended Job, when the person would want to know; never for a question (ask_question) or an approval. Plain text, at most ${MAX_NOTE} characters and ${MAX_NOTES} notes a Job. Refused in a conversation: say it in the chat instead.`;

/** `notes_leave`: the note, for its Job's addressee (`addresseeOf`), refused in a conversation and past `MAX_NOTES`. */
export function leaveNote(app: PlatformApp, job: JobIdentity, input: z.infer<typeof LeaveNoteInput>): Promise<ToolResult> {
  return inSpan(traces, "platform.notes_leave", { "dispand.job.id": job.runId }, errorKind, async (span): Promise<ToolResult> => {
    const made = await app.db.transaction(async (tx): Promise<{ error: string } | { id: string; addresseeId: string }> => {
      // Locked, so two calls at once never pass the cap together.
      const run = await lockRun(tx, job.runId);
      // A chat's own Job, or one it consulted (which carries its conversation): the person reads it there.
      if (run?.conversationId || (await isConversation(tx, job.runId)))
        return { error: "A conversation talks to its person in the chat: say it there instead of leaving a note" };
      const [left] = await tx.select({ n: count() }).from(notes).where(eq(notes.runId, job.runId));
      if (left!.n >= MAX_NOTES) return { error: `This Job left its ${MAX_NOTES} notes already: put what is left in the last one next time` };
      const id = newId("note");
      const addresseeId = await addresseeOf(tx, job.runId);
      await tx.insert(notes).values({ id, runId: job.runId, addresseeId, text: input.text });
      return { id, addresseeId };
    });
    const outcome = "error" in made ? "refused" : "ok";
    span.setAttribute("dispand.result", outcome);
    counts.counter("dispand.notes.left").add(1, { "dispand.result": outcome });
    if ("error" in made) return { ok: false, error: made.error };
    // Their Updates read again, and the push sender woken: it tells them only if they turned notes on.
    app.engine.attentionChanged(job.workspaceId, made.addresseeId);
    return { ok: true, output: { noteId: made.id, next: "Left. Go on with your work, or end it." } };
  });
}

/** Its Audit row's details: the note's id, never its words. */
export const leaveNoteDetails = (_input: unknown, output: unknown) => {
  const noteId = (output as { noteId?: unknown } | undefined)?.noteId;
  return typeof noteId === "string" ? { noteId } : {};
};

/** The person's notes in the workspace, of Jobs they may still read: one that used a table only managers open, while they manage it. */
const mine = (db: Db | Tx, userId: string, workspaceId: string) =>
  and(eq(notes.addresseeId, userId), eq(runs.workspaceId, workspaceId), readableRun({ db, ownerId: userId }));

/**
 * The caller's notes in this workspace: every unread one, then the `READ_SHOWN` latest read, each newest first, with the
 * agent (by its name then, `jobAgentNameFor`) and the trigger of the Job that left it.
 */
const list = memberProcedure.use(notJob).handler(async ({ context }) => {
  // One statement, so a note marked read meanwhile is never listed twice.
  const readShown = context.db
    .select({ id: notes.id })
    .from(notes)
    .innerJoin(runs, eq(runs.id, notes.runId))
    .where(and(mine(context.db, context.actorId, context.access.workspaceId), isNotNull(notes.readAt)))
    .orderBy(desc(notes.createdAt), desc(notes.id))
    .limit(READ_SHOWN);
  return context.db
    .select({
      id: notes.id,
      text: notes.text,
      createdAt: notes.createdAt,
      readAt: notes.readAt,
      runId: notes.runId,
      agentName: jobAgentNameFor({ db: context.db, ownerId: context.actorId }),
      triggerName: runs.jobTriggerName,
    })
    .from(notes)
    .innerJoin(runs, eq(runs.id, notes.runId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(mine(context.db, context.actorId, context.access.workspaceId), or(isNull(notes.readAt), inArray(notes.id, readShown))))
    .orderBy(sql`${notes.readAt} is not null`, desc(notes.createdAt), desc(notes.id));
});

/** Marks one of the caller's notes read, with its Audit row; NOT_FOUND for anyone else's. Marking it again changes nothing. */
const markRead = memberProcedure
  .use(notJob)
  .input(z.object({ noteId: z.string().min(1).max(100) }))
  .handler(async ({ context, input }) => {
    const workspaceId = context.access.workspaceId;
    const marked = await context.db.transaction(async (tx) => {
      const [note] = await tx
        .select({ id: notes.id, readAt: notes.readAt, runId: notes.runId, agentId: runs.agentId, ownerId: runs.ownerId })
        .from(notes)
        .innerJoin(runs, eq(runs.id, notes.runId))
        .where(and(eq(notes.id, input.noteId), mine(tx, context.actorId, workspaceId)))
        .for("update", { of: notes });
      if (!note) return null;
      if (note.readAt) return note;
      await tx.update(notes).set({ readAt: new Date() }).where(eq(notes.id, note.id));
      await recordAudit(tx, {
        workspaceId,
        ownerId: note.ownerId,
        actor: { type: "user", userId: context.actorId },
        agentId: note.agentId,
        jobId: note.runId,
        action: "note.read",
        resource: { type: "job", id: note.runId },
        details: { noteId: note.id },
      });
      return note;
    });
    if (!marked) throw new ORPCError("NOT_FOUND", message("notes.notFound"));
    context.engine.attentionChanged(workspaceId, context.actorId);
    return { id: marked.id };
  });

export const notesProcedures = { list, markRead };
