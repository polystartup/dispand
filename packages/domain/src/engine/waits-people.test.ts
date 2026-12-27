import { call, ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, audit, chatQueue, harnesses, messages, runs, stepRuns, triggers, waits } from "../db/schema.ts";
import { callPlatformTool, toolsOf } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { DAY_MS, WAITING_TEXT } from "./waits.ts";

// What people do to a Job's wait (`runs.goOn`, `runs.changeDeadline`), a chat that waits, and the agent's switch.

const HOUR = 60 * 60 * 1000;
const ENDED = "[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait.";

/** A Writer agent on a fake CLI harness: its Jobs (`placement` button) or its chat, started and driven. */
async function setup(placement: "button" | "chat" = "button") {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: 100 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Write a note.", config: { kind: "manual", placement } },
    { context },
  );
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const as = { ...context, engine };
  let seq = 0;
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const step = async (runId: string) => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!;
  const waitsOf = (runId: string) => context.db.select().from(waits).where(eq(waits.runId, runId)).orderBy(waits.createdAt);
  const told = (runId: string) =>
    context.db
      .select({ text: messages.text, result: messages.result, ownerId: messages.ownerId })
      .from(messages)
      .where(and(eq(messages.runId, runId), eq(messages.role, "user")))
      .orderBy(messages.position);
  /** A Job (or the chat) whose session told its CLI session, waiting an hour once its session ended. */
  const waiting = async (input: object = { until: new Date(Date.now() + HOUR).toISOString() }) => {
    const runId = await engine.startJob(trigger.id, context.ownerId);
    await engine.idle();
    const { sessionId } = await step(runId);
    await emit(sessionId!, { type: "cli-session", cliSessionId: `cli_${runId}` });
    const identity = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
    expect(await callPlatformTool(as, identity, "jobs_wait", input)).toEqual({ ok: true, output: { waiting: true, text: WAITING_TEXT } });
    await engine.idle();
    await emit(sessionId!, { type: "session-ended" });
    await engine.idle();
    const [wait] = await waitsOf(runId);
    return { runId, sessionId: sessionId!, identity, waitId: wait!.id };
  };
  return { context, as, agent, adapter, engine, emit, step, waitsOf, told, waiting };
}

const refusal = (p: Promise<unknown>) => p.then(() => null).catch((err: unknown) => (err instanceof ORPCError ? err.code : String(err)));

test("Go on now: whoever may stop the Job ends its wait at once; the agent is told a person had it go on, and the Audit names them", async () => {
  const s = await setup();
  const j = await s.waiting({ jobs: [(await s.waiting()).runId] });
  const member = await personContext(s.context, "user_bob", "member");
  // Someone who may not stop it is told it isn't there.
  expect(await refusal(call(router.runs.goOn, { runId: j.runId, waitId: j.waitId }, { context: { ...member, engine: s.engine } }))).toBe("NOT_FOUND");
  const before = s.adapter.starts.length;
  await call(router.runs.goOn, { runId: j.runId, waitId: j.waitId }, { context: s.as });
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "ended", metBy: null });
  expect(s.adapter.starts.length).toBe(before + 1);
  expect(s.adapter.starts.at(-1)!.start.prompt.startsWith(`${ENDED} A person had you go on now`)).toBe(true);
  const rows = await s.context.db.select({ action: audit.action, actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows).toContainEqual(expect.objectContaining({ action: "job.waitEnded", details: { waitId: j.waitId, waitKind: "linked" } }));
  expect(rows.find((r) => r.action === "job.waitEnded")!.actor).toMatchObject({ type: "user", userId: s.context.ownerId });
  // Again, or after a tick: it ended already, nothing changes.
  expect(await refusal(call(router.runs.goOn, { runId: j.runId, waitId: j.waitId }, { context: s.as }))).toBe("CONFLICT");
  await s.engine.settleWaits(new Date(Date.now() + 16 * DAY_MS));
  await s.engine.idle();
  expect((await s.told(j.runId)).filter((m) => m.result && "event" in m.result && m.result.event === "wait-over")).toHaveLength(1);
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("ended");
});

/** `s`'s waiting Job made `person`'s, as their trigger's firing makes it, on their subscription when `personal`; and who may continue it. */
async function theirs(s: Awaited<ReturnType<typeof setup>>, j: { runId: string; waitId: string }, personal: boolean) {
  const [ana, mia, bob] = await Promise.all([
    personContext(s.context, "user_ana", "member"),
    personContext(s.context, "user_mia", "manager"),
    personContext(s.context, "user_bob", "member"),
  ]);
  const [run] = await s.context.db.update(runs).set({ ownerId: "user_ana" }).where(eq(runs.id, j.runId)).returning({ triggerId: runs.triggerId });
  if (run?.triggerId) await s.context.db.update(triggers).set({ ownerId: "user_ana" }).where(eq(triggers.id, run.triggerId));
  if (personal)
    await s.context.db
      .update(stepRuns)
      .set({ placement: { kind: "personal", enrollmentId: "enr_ana", actorId: "user_ana" } })
      .where(eq(stepRuns.runId, j.runId));
  const later = new Date(Date.now() + 2 * HOUR).toISOString();
  const move = (who: typeof ana) => refusal(call(router.runs.changeDeadline, { ...j, dueAt: later }, { context: { ...who, engine: s.engine } }));
  const shown = async (who: typeof ana) => (await call(router.runs.access, { runId: j.runId }, { context: who }).catch(() => null))?.canContinueWait ?? false;
  return { ana, mia, bob, move, shown };
}

test("someone's Job on their subscription: only they end its wait or move its deadline; a manager and another member are told it isn't there", async () => {
  const s = await setup();
  const j = await s.waiting();
  const p = await theirs(s, j, true);
  expect([await p.move(p.mia), await p.move(p.bob), await p.move(p.ana)]).toEqual(["NOT_FOUND", "NOT_FOUND", null]);
  expect([await p.shown(p.mia), await p.shown(p.ana)]).toEqual([false, true]);
});

test("an automation's Job on the workspace key: its trigger's owner and a manager continue its wait, another member can't", async () => {
  const s = await setup();
  const j = await s.waiting();
  const p = await theirs(s, j, false);
  expect([await p.move(p.ana), await p.move(p.mia), await p.move(p.bob)]).toEqual([null, null, "NOT_FOUND"]);
  expect([await p.shown(p.ana), await p.shown(p.mia), await p.shown(p.bob)]).toEqual([true, true, false]);
});

test("a private conversation's wait is its person's alone", async () => {
  const s = await setup("chat");
  const j = await s.waiting();
  const p = await theirs(s, j, false);
  expect([await p.move(p.mia), await p.move(p.bob), await p.move(p.ana)]).toEqual(["NOT_FOUND", "NOT_FOUND", null]);
  expect([await p.shown(p.mia), await p.shown(p.ana)]).toEqual([false, true]);
});

test("a tick and Go on now on one wait at once: one settle, one message, one resume", async () => {
  const s = await setup();
  const j = await s.waiting();
  const before = s.adapter.starts.length;
  const [ended] = await Promise.all([s.engine.endWait(j.waitId, j.runId, s.context.ownerId), s.engine.settleWaits(new Date(Date.now() + 2 * HOUR))]);
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe(ended ? "ended" : "met");
  expect(await s.told(j.runId)).toHaveLength(1);
  expect(s.adapter.starts.length).toBe(before + 1);
});

test("Change deadline: within now and 90 days of the wait's start; the tick honours the new time; the Audit holds ids only", async () => {
  const s = await setup();
  const j = await s.waiting({ jobs: [(await s.waiting()).runId], deadline: new Date(Date.now() + DAY_MS).toISOString() });
  const move = (dueAt: Date) => call(router.runs.changeDeadline, { runId: j.runId, waitId: j.waitId, dueAt: dueAt.toISOString() }, { context: s.as });
  expect(await refusal(move(new Date(Date.now() - HOUR)))).toBe("BAD_REQUEST");
  expect(await refusal(move(new Date(Date.now() + 91 * DAY_MS)))).toBe("BAD_REQUEST");
  const due = new Date(Date.now() + 3 * DAY_MS);
  await move(due);
  expect((await s.waitsOf(j.runId))[0]!.dueAt).toEqual(due);
  expect((await s.step(j.runId)).pendingAction?.wait?.until).toBe(due.toISOString());
  // The old deadline passed: still waiting. The new one: timed out.
  await s.engine.settleWaits(new Date(Date.now() + 2 * DAY_MS));
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("waiting");
  await s.engine.settleWaits(new Date(Date.now() + 4 * DAY_MS));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("timedOut");
  expect((await s.step(j.runId)).pendingAction).not.toMatchObject({ over: true });
  const rows = await s.context.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows).toContainEqual({ action: "job.waitDeadline", details: { waitId: j.waitId, waitKind: "linked" } });
  expect(await refusal(move(new Date(Date.now() + DAY_MS)))).toBe("CONFLICT");
});

test("a chat waits too; its person's next message ends the wait, and the agent is told why, then reads the message", async () => {
  const s = await setup("chat");
  const j = await s.waiting();
  expect(await s.step(j.runId)).toMatchObject({ status: "waiting", working: false });
  expect((await s.context.db.select().from(runs).where(eq(runs.id, j.runId)))[0]!.status).toBe("waiting");
  // A quiet chat that waits isn't completed as idle.
  await s.context.db
    .update(stepRuns)
    .set({ idleSince: new Date(Date.now() - 2 * HOUR) })
    .where(eq(stepRuns.runId, j.runId));
  await s.engine.settleIdleChats();
  expect((await s.step(j.runId)).status).toBe("waiting");
  const before = s.adapter.starts.length;
  await s.engine.sendChat(j.runId, "Any news?");
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("ended");
  expect(s.adapter.starts.length).toBe(before + 1);
  const prompt = s.adapter.starts.at(-1)!.start.prompt;
  expect(prompt).toContain(`${ENDED} Your person sent a message`);
  expect(prompt.indexOf("Your person sent a message")).toBeLessThan(prompt.indexOf("Any news?"));
  const rows = await s.context.db.select({ action: audit.action, actor: audit.actor }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows.find((r) => r.action === "job.waitEnded")!.actor).toMatchObject({ type: "user", userId: s.context.ownerId });
});

test("a message that ends a chat's wait goes after the messages queued before it, in order, in the same wake", async () => {
  const s = await setup("chat");
  const j = await s.waiting();
  const { id: stepRunId } = await s.step(j.runId);
  const row = { ownerId: s.context.ownerId, runId: j.runId, stepRunId };
  await s.context.db.insert(chatQueue).values([
    { ...row, id: "queued_1", text: "First" },
    { ...row, id: "queued_2", text: "Second" },
  ]);
  const before = s.adapter.starts.length;
  await s.engine.sendChat(j.runId, "Third");
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("ended");
  expect(s.adapter.starts.length).toBe(before + 1);
  const prompt = s.adapter.starts.at(-1)!.start.prompt;
  const at = ["Your person sent a message", "First", "Second", "Third"].map((t) => prompt.indexOf(t));
  expect(at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!))).toBe(true);
  expect((await s.context.db.select({ state: chatQueue.state }).from(chatQueue).where(eq(chatQueue.stepRunId, stepRunId))).map((q) => q.state)).toEqual([
    "dispatched",
    "dispatched",
  ]);
});

test("a queued message that isn't sent, removed meanwhile or held by a busy chat, leaves the chat's wait open", async () => {
  const s = await setup("chat");
  const j = await s.waiting();
  const { id: stepRunId } = await s.step(j.runId);
  const row = { ownerId: s.context.ownerId, runId: j.runId, stepRunId, text: "Any news?" };
  // `drainQueue` read it pending; its person removed it before the dispatch locked it.
  await s.context.db.insert(chatQueue).values({ ...row, id: "queued_gone", state: "removed" });
  const dispatch = (queuedId: string) => s.engine["chats"]["chatInput"](j.runId, { queuedId });
  const before = s.adapter.starts.length;
  expect(await dispatch("queued_gone")).toEqual({ skipped: "gone" });
  // One sent before still unanswered: the chat is busy.
  await s.context.db.insert(chatQueue).values([
    { ...row, id: "queued_sent", state: "dispatched" },
    { ...row, id: "queued_next" },
  ]);
  expect(await dispatch("queued_next")).toEqual({ skipped: "busy" });
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("waiting");
  expect(s.adapter.starts.length).toBe(before);
  expect((await s.step(j.runId)).status).toBe("waiting");
});

test.each([
  ["its person's message", "message"],
  ["Go on now", "goOn"],
] as const)("a chat shared while it waits starts a fresh session told the conversation once %s wakes it, never resuming the old transcript", async (_, how) => {
  const s = await setup("chat");
  const j = await s.waiting();
  const [run] = await s.context.db.select({ shareVersion: runs.shareVersion }).from(runs).where(eq(runs.id, j.runId));
  await s.context.db
    .update(runs)
    .set({ shareVersion: run!.shareVersion + 1 })
    .where(eq(runs.id, j.runId));
  const before = s.adapter.starts.length;
  if (how === "message") await s.engine.sendChat(j.runId, "Any news?");
  else await call(router.runs.goOn, { runId: j.runId, waitId: j.waitId }, { context: s.as });
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("ended");
  expect(s.adapter.starts.length).toBe(before + 1);
  const { start } = s.adapter.starts.at(-1)!;
  expect(start.sessionId).not.toBe(j.sessionId);
  expect(start.resumeCliSessionId).toBeUndefined();
  const told = [start.prompt, ...s.adapter.sent.filter(([id]) => id === start.sessionId).map(([, text]) => text)].join("\n");
  expect(told).toContain(how === "message" ? "Your person sent a message" : "A person had you go on now");
  if (how === "message") expect(told).toContain("Any news?");
  expect(await s.step(j.runId)).toMatchObject({ sessionId: start.sessionId, shareVersion: run!.shareVersion + 1 });
});

test("a chat shared after its wake was handed but before its runner acknowledged the old session's end starts fresh, never reopening the old transcript", async () => {
  const s = await setup("chat");
  const j = await s.waiting();
  // Its runner hasn't acknowledged the session's end yet: the wake's resume waits for it.
  await s.context.db
    .update(stepRuns)
    .set({ resumeAfterSession: { sessionId: j.sessionId, ended: false } })
    .where(eq(stepRuns.runId, j.runId));
  const before = s.adapter.starts.length;
  await call(router.runs.goOn, { runId: j.runId, waitId: j.waitId }, { context: s.as });
  await s.engine.idle();
  expect(s.adapter.starts.length).toBe(before);
  const [run] = await s.context.db.select({ shareVersion: runs.shareVersion }).from(runs).where(eq(runs.id, j.runId));
  await s.context.db
    .update(runs)
    .set({ shareVersion: run!.shareVersion + 1 })
    .where(eq(runs.id, j.runId));
  await s.emit(j.sessionId, { type: "session-ended" });
  await s.engine.idle();
  expect(s.adapter.starts.length).toBe(before + 1);
  const { start } = s.adapter.starts.at(-1)!;
  expect(start.sessionId).not.toBe(j.sessionId);
  expect(start.resumeCliSessionId).toBeUndefined();
  expect(await s.step(j.runId)).toMatchObject({ sessionId: start.sessionId, shareVersion: run!.shareVersion + 1 });
});

test("an agent whose switch a manager turned off isn't offered jobs_wait, and a call is refused; only a manager sets it", async () => {
  const s = await setup();
  const member = await personContext(s.context, "user_bob", "member");
  expect(await refusal(call(router.agents.setCanWait, { agentId: s.agent.id, on: false }, { context: member }))).toBe("FORBIDDEN");
  await call(router.agents.setCanWait, { agentId: s.agent.id, on: false }, { context: s.context });
  expect((await s.context.db.select({ canWait: agents.canWait }).from(agents).where(eq(agents.id, s.agent.id)))[0]!.canWait).toBe(false);
  const identity = { runId: "run_x", ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.agent.id };
  // A Job of the agent, as its session reads its tools.
  await s.context.db.insert(runs).values({
    id: identity.runId,
    workspaceId: s.context.workspaceId,
    ownerId: s.context.ownerId,
    agentId: s.agent.id,
    source: "agent",
    version: 1,
    status: "running",
    trigger: { type: "manual" } as never,
    def: { nodes: [] } as never,
  });
  expect((await toolsOf(s.context.db, identity)).map((t) => t.name)).not.toContain("jobs_wait");
  expect(await callPlatformTool(s.as, identity, "jobs_wait", { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: false });
  await call(router.agents.setCanWait, { agentId: s.agent.id, on: true }, { context: s.context });
  expect((await toolsOf(s.context.db, identity)).map((t) => t.name)).toContain("jobs_wait");
  const rows = await s.context.db
    .select({ action: audit.action })
    .from(audit)
    .where(and(eq(audit.resourceId, s.agent.id), eq(audit.action, "agent.updated")));
  expect(rows.length).toBeGreaterThanOrEqual(2);
});
