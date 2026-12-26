import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, notes, runs, stepRuns } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { waitingTotal } from "../questions/waiting.ts";
import { removeRunContent } from "../retention/runs.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { MAX_NOTE, MAX_NOTES } from "./notes.ts";

/** A Job of an agent with no bundle, started from a button (no chat) or a chat. */
async function world(placement: "chat" | "button" = "button") {
  const base = await ownerContext();
  const { db, ownerId, workspaceId } = base;
  const { runnerId } = await runnerWithClis(base, "Runner");
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: base });
  const agent = await call(router.agents.create, { name: "Mail desk", harnessId: harness.id, systemPrompt: "" }, { context: base });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Nightly", instructions: "Draft replies.", config: { kind: "manual", placement } },
    { context: base },
  );
  const engine = new Engine(db, new FakeAdapter(), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const runId = await engine.startJob(trigger.id, ownerId);
  await vi.waitFor(async () => {
    const [step] = await db
      .select({ at: stepRuns.startDeliveredAt })
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)));
    expect(step?.at).toBeTruthy();
  });
  const job: JobIdentity = { runId, ownerId, workspaceId, agentId: agent.id };
  const leave = (text: string) => callPlatformTool(context, job, "notes_leave", { text });
  return { context, runId, leave };
}

test("a Job outside a chat leaves its person notes, at most three, listed and marked read, never counted as waiting", async () => {
  const { context, runId, leave } = await world();
  const left = await leave("3 reply drafts wait in your Gmail Drafts.\nSee https://example.com");
  expect(left.ok).toBe(true);
  const noteId = (left as { output: { noteId: string } }).output.noteId;
  // Kept as plain text, the agent's and its trigger's names with it.
  const listed = await call(router.notes.list, undefined, { context });
  expect(listed).toMatchObject([
    {
      id: noteId,
      text: "3 reply drafts wait in your Gmail Drafts.\nSee https://example.com",
      readAt: null,
      runId,
      agentName: "Mail desk",
      triggerName: "Nightly",
    },
  ]);
  // Nothing waits on a note: the bell's count leaves it out.
  expect(await waitingTotal(context.db, context.ownerId, context.workspaceId)).toBe(0);
  // Its Audit row holds its id, never its words.
  const [row] = await context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.jobId, runId)));
  expect(row!.details).toEqual({ tool: "notes_leave", noteId });

  for (let i = 1; i < MAX_NOTES; i++) expect((await leave(`note ${i}`)).ok).toBe(true);
  const over = await leave("one more");
  expect(over).toMatchObject({ ok: false, error: expect.stringContaining("notes already") });
  expect(await leave("x".repeat(MAX_NOTE + 1))).toMatchObject({ ok: false });

  await call(router.notes.markRead, { noteId }, { context });
  await call(router.notes.markRead, { noteId }, { context });
  const read = await context.db.select().from(audit).where(eq(audit.action, "note.read"));
  expect(read).toHaveLength(1);
  expect(read[0]!.details).toEqual({ noteId });
  // Unread first, then read.
  expect((await call(router.notes.list, undefined, { context })).at(-1)).toMatchObject({ id: noteId, readAt: expect.any(Date) });
});

test("another person neither lists nor marks a note that isn't theirs", async () => {
  const { context, leave } = await world();
  const left = await leave("Done.");
  const noteId = (left as { output: { noteId: string } }).output.noteId;
  const pat = await personContext(context, "pat", "manager");
  expect(await call(router.notes.list, undefined, { context: pat })).toEqual([]);
  await expect(call(router.notes.markRead, { noteId }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a note of a Job that used a table only managers open is listed to a manager only, as its run is read", async () => {
  const { context, runId, leave } = await world();
  await leave("Done.");
  // Their person is a member now: a manager when it ran.
  const ana = await personContext(context, "ana", "member");
  await context.db.update(notes).set({ addresseeId: "ana" }).where(eq(notes.runId, runId));
  expect(await call(router.notes.list, undefined, { context: ana })).toHaveLength(1);
  await context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, runId));
  expect(await call(router.notes.list, undefined, { context: ana })).toEqual([]);
});

test("in a conversation a note is refused: the chat is where it talks to its person", async () => {
  const { context, leave } = await world("chat");
  expect(await leave("Done.")).toMatchObject({ ok: false, error: expect.stringContaining("say it there") });
  expect(await context.db.select().from(notes)).toEqual([]);
});

test("a Job a chat consulted, which carries its conversation, leaves no note either", async () => {
  const { context, runId, leave } = await world();
  await context.db.update(runs).set({ conversationId: runId }).where(eq(runs.id, runId));
  expect(await leave("Done.")).toMatchObject({ ok: false, error: expect.stringContaining("say it there") });
});

test("a note goes with its Job's content", async () => {
  const { context, runId, leave } = await world();
  await leave("Done.");
  await context.engine.stopRun(runId);
  await removeRunContent(context.db, runId, new Date(Date.now() + 400 * 86_400_000));
  expect(await context.db.select().from(notes)).toEqual([]);
});
