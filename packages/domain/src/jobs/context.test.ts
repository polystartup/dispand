import { call, ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, harnesses, messages, runs, waits } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { agentStep, FakeAdapter } from "../engine/test-support.ts";
import { WAITING_TEXT } from "../engine/waits.ts";
import { callPlatformTool } from "../platform/call.ts";
import { MAX_UNREAD_CONTEXT_BYTES, MIN_UNREAD_BYTES } from "./context.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, refusing, runnerWithClis } from "../runners/test-support.ts";

// A person adds context to a running or waiting Job that runs for them (`runs.addContext`).

async function setup(kind: "claude-code" | "codex" = "claude-code") {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(
    await call(
      router.harnesses.create,
      kind === "codex" ? { name: "Agent", runnerId, kind, permissionMode: "default" } : { name: "Agent", runnerId, kind, permissionMode: "acceptEdits" },
      { context },
    ),
  );
  await context.db.update(harnesses).set({ maxWorking: 100 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = (placement: "button" | "chat") =>
    call(router.triggers.create, { agentId: agent.id, name: placement, instructions: "Write a note.", config: { kind: "manual", placement } }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const as = { ...context, engine };
  let seq = 0;
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const job = async () => {
    const runId = await engine.startJob((await trigger("button")).id, context.ownerId);
    await engine.idle();
    const { sessionId } = await agentStep(context.db, runId);
    await emit(sessionId!, { type: "cli-session", cliSessionId: `cli_${runId}` });
    return { runId, sessionId: sessionId! };
  };
  const said = (runId: string) =>
    context.db
      .select({ text: messages.text, ownerId: messages.ownerId })
      .from(messages)
      .where(and(eq(messages.runId, runId), eq(messages.role, "user")))
      .orderBy(messages.position);
  return { context, as, agent, adapter, engine, emit, trigger, job, said };
}

const refusal = (p: Promise<unknown>) => p.then(() => null).catch((err: unknown) => (err instanceof ORPCError ? err.code : String(err)));

test("the person a running Job runs for adds context: kept as theirs and sent to its session; anyone else is refused and told why not", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.job();
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ canAddContext: true, onSubscription: false });
  await call(router.runs.addContext, { runId, text: "The customer called: refund, not replacement." }, { context: s.as });
  await s.engine.idle();
  expect(s.adapter.sent).toContainEqual([sessionId, "The customer called: refund, not replacement."]);
  expect(await s.said(runId)).toContainEqual({ text: "The customer called: refund, not replacement.", ownerId: s.context.ownerId });
  // Its Audit row says who added to it and which message, never the words.
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "job.contextAdded")));
  expect(rows).toEqual([expect.objectContaining({ actor: { type: "user", userId: s.context.ownerId }, details: { messageId: expect.any(String) } })]);
  expect(JSON.stringify(rows)).not.toContain("refund");
  // A teammate reads the Job, and can't add to it.
  const member = { ...(await personContext(s.context, "user_bob", "member")), engine: s.engine };
  expect(await call(router.runs.access, { runId }, { context: member })).toMatchObject({ canAddContext: false });
  expect(await refusal(call(router.runs.addContext, { runId, text: "Mine too." }, { context: member }))).toBe("NOT_FOUND");
  // Once it ended, nothing more goes into it.
  await s.emit(sessionId, { type: "result", text: "Done." });
  await s.engine.idle();
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ canAddContext: false });
  expect(await refusal(call(router.runs.addContext, { runId, text: "Late." }, { context: s.as }))).toBe("CONFLICT");
});

test("a conversation takes its messages in its own composer, not as context", async () => {
  const s = await setup();
  const runId = await s.engine.startJob((await s.trigger("chat")).id, s.context.ownerId);
  await s.engine.idle();
  const [run] = await s.context.db.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, runId));
  expect(run!.conversationId).toBe(runId);
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ canAddContext: false });
  expect(await refusal(call(router.runs.addContext, { runId, text: "Hello." }, { context: s.as }))).toBe("CONFLICT");
});

test("context for a waiting Job doesn't end its wait: its session takes it once the wait is over", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.job();
  const identity = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.agent.id };
  expect(await callPlatformTool(s.as, identity, "jobs_wait", { until: new Date(Date.now() + 3_600_000).toISOString() })).toEqual({
    ok: true,
    output: { waiting: true, text: WAITING_TEXT },
  });
  await s.engine.idle();
  await s.emit(sessionId, { type: "session-ended" });
  await s.engine.idle();
  await call(router.runs.addContext, { runId, text: "Use the March figures." }, { context: s.as });
  await s.engine.idle();
  const [wait] = await s.context.db.select().from(waits).where(eq(waits.runId, runId));
  expect(wait).toMatchObject({ state: "waiting" });
  expect(s.adapter.sent.map(([, text]) => text)).not.toContain("Use the March figures.");
  const starts = s.adapter.starts.length;
  await call(router.runs.goOn, { runId, waitId: wait!.id }, { context: s.as });
  await s.engine.idle();
  expect(s.adapter.starts.length).toBe(starts + 1);
  const resumed = JSON.stringify(s.adapter.starts.at(-1)!.start) + JSON.stringify(s.adapter.sent);
  expect(resumed).toContain("Use the March figures.");
});

test("a Job takes any number of its person's messages, some while its turn runs: each reaches its agent once, in order", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.job();
  const notes = Array.from({ length: 45 }, (_, i) => `Note ${i}`);
  for (const [i, note] of notes.entries()) {
    expect(await refusal(call(router.runs.addContext, { runId, text: note }, { context: s.as }))).toBeNull();
    // Its agent writes as its turn runs: what it has read never counts against what comes next.
    if (i % 5 === 0) await s.emit(sessionId, { type: "text", delta: `Read ${i}.` });
  }
  await s.engine.idle();
  expect(s.adapter.sent.filter(([to]) => to === sessionId).map(([, text]) => text)).toEqual(notes);
  expect((await s.said(runId)).map((m) => m.text)).toEqual(notes);
});

test("what its agent hasn't read yet is bounded in bytes: past it, a new message waits until it has read them, and the session goes on", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.job();
  // 300,000 bytes each: three fit under the bound, a fourth doesn't.
  const long = (n: number) => `${n}${"€".repeat(99_999)}`;
  const add = (text: string) => call(router.runs.addContext, { runId, text }, { context: s.as });
  for (let i = 0; i < 3; i++) await add(long(i));
  await s.engine.idle();
  expect(4 * Buffer.byteLength(long(0))).toBeGreaterThan(MAX_UNREAD_CONTEXT_BYTES);
  const refused = await add(long(3)).catch((err: unknown) => err as ORPCError<string, unknown>);
  expect(refused).toMatchObject({ code: "BAD_REQUEST", message: "Wait until the agent has read your last messages, then send this one." });
  expect(s.adapter.stops).toEqual([]);
  // Its agent writing as its turn runs reads nothing yet: its runner may still hold them.
  await s.emit(sessionId, { type: "text", delta: "Working." });
  await s.engine.idle();
  expect(await refusal(add(long(3)))).toBe("BAD_REQUEST");
  // Once a finished turn answered them, as its runner reports (`Delivery.reported`, which sets `transcriptInput`), it takes more.
  await s.context.db
    .update(messages)
    .set({ deliveredAt: new Date(), transcriptInput: 1 })
    .where(and(eq(messages.runId, runId), eq(messages.role, "user")));
  expect(await refusal(add(long(3)))).toBeNull();
});

test("on a session that doesn't say what a turn answered, what reached it counts as read once a turn ended after it", async () => {
  const s = await setup("codex");
  const { runId, sessionId } = await s.job();
  const long = (n: number) => `${n}${"€".repeat(99_999)}`;
  const add = (text: string) => call(router.runs.addContext, { runId, text }, { context: s.as });
  for (let i = 0; i < 3; i++) await add(long(i));
  await s.engine.idle();
  await s.emit(sessionId, { type: "text", delta: "Working." });
  await s.engine.idle();
  expect(await refusal(add(long(3)))).toBe("BAD_REQUEST");
  await s.emit(sessionId, { type: "turn-end" });
  await s.engine.idle();
  expect(await refusal(add(long(3)))).toBeNull();
});

test("on a session that doesn't say what a turn answered, what reached it before its result is read: the Job gives none of it back", async () => {
  const s = await setup("codex");
  const { runId, sessionId } = await s.job();
  await call(router.runs.addContext, { runId, text: "Use the March figures." }, { context: s.as });
  await s.engine.idle();
  await s.emit(sessionId, { type: "text", delta: "Used them." });
  await s.emit(sessionId, { type: "result", text: "Done." });
  await s.engine.idle();
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ unreadContext: [] });
});

test("each unread message counts for 1 KB at least: a flood of tiny ones fills the bound too, never the session's end", async () => {
  const s = await setup();
  const { runId } = await s.job();
  const add = (text: string) => call(router.runs.addContext, { runId, text }, { context: s.as });
  const fits = MAX_UNREAD_CONTEXT_BYTES / MIN_UNREAD_BYTES;
  await s.context.db
    .insert(messages)
    .values(Array.from({ length: fits - 1 }, (_, i) => ({ id: `msg_tiny_${i}`, ownerId: s.context.ownerId, runId, role: "user" as const, text: "k" })));
  expect(await refusal(add("one more"))).toBeNull();
  expect(await refusal(add("and another"))).toBe("BAD_REQUEST");
  expect(s.adapter.stops).toEqual([]);
});

test("a Job that ended before its agent took a message of its person's: its page gives them back, to them alone", async () => {
  const s = await setup();
  const { runId, sessionId } = await s.job();
  const identity = { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.agent.id };
  await callPlatformTool(s.as, identity, "jobs_wait", { until: new Date(Date.now() + 3_600_000).toISOString() });
  await s.engine.idle();
  await s.emit(sessionId, { type: "session-ended" });
  await s.engine.idle();
  await call(router.runs.addContext, { runId, text: "Use the March figures." }, { context: s.as });
  // Not while it may still take it.
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ unreadContext: [] });
  await call(router.runs.stop, { runId }, { context: s.as });
  await s.engine.idle();
  expect(await call(router.runs.access, { runId }, { context: s.as })).toMatchObject({ unreadContext: ["Use the March figures."] });
  const member = { ...(await personContext(s.context, "user_bob", "member")), engine: s.engine };
  expect(await call(router.runs.access, { runId }, { context: member })).toMatchObject({ unreadContext: [] });
  // Passed to its session, but nothing its agent wrote after it: not taken either.
  const second = await s.job();
  await call(router.runs.addContext, { runId: second.runId, text: "Refund it." }, { context: s.as });
  await s.engine.idle();
  expect(s.adapter.sent).toContainEqual([second.sessionId, "Refund it."]);
  await call(router.runs.stop, { runId: second.runId }, { context: s.as });
  await s.engine.idle();
  expect(await call(router.runs.access, { runId: second.runId }, { context: s.as })).toMatchObject({ unreadContext: ["Refund it."] });
});

test("a Job in an organization its install refuses takes no context, whatever workspace the request names", async () => {
  const s = await setup();
  const { runId } = await s.job();
  refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "https://example.com/paused" });
  expect(await refusal(call(router.runs.addContext, { runId, text: "Still here." }, { context: s.as }))).toBe("FORBIDDEN");
  expect(await s.said(runId)).not.toContainEqual(expect.objectContaining({ text: "Still here." }));
});

test("a Job takes so many bytes of its person's messages in all, well within what a runner holds for a session", async () => {
  const s = await setup();
  const { runId } = await s.job();
  // Each the longest a message may be, in three-byte characters: 300,000 bytes.
  const long = "€".repeat(100_000);
  const add = () => refusal(call(router.runs.addContext, { runId, text: long }, { context: s.as }));
  expect([await add(), await add(), await add(), await add()]).toEqual([null, null, null, "BAD_REQUEST"]);
});
