import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, conversationReads, harnesses, messages, runs, stepRuns, waits } from "../db/schema.ts";
import { ALL_TOOLS, callPlatformTool, toolsOf } from "../platform/call.ts";
import { agentRights } from "../platform/rights.ts";
import { allowed } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis, secondWorkspace, setHeld, stemOf } from "../runners/test-support.ts";
import { getReady, stopReadying } from "../workspace/readying.ts";
import { Engine } from "./engine.ts";
import { agentStep, FakeAdapter } from "./test-support.ts";
import { DAY_MS, dueWaits, MAX_OPEN_WAITS, RECHECK_MS, RECHECK_PAGE, WAITING_TEXT } from "./waits.ts";

const HOUR = 60 * 60 * 1000;

/** A Writer agent whose Jobs run on a fake CLI harness with `places` places, and a way to start them and drive their sessions. */
async function setup(places = 100) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: places }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Write a note.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  let seq = 0;
  const emit = (sessionId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const step = async (runId: string) => agentStep(context.db, runId);
  const run = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const waitsOf = (runId: string) => context.db.select().from(waits).where(eq(waits.runId, runId)).orderBy(waits.createdAt);
  /** A Job whose session runs and has told its CLI session. */
  const job = async () => {
    const runId = await engine.startJob(trigger.id, context.ownerId);
    await engine.idle();
    const s = await step(runId);
    if (s.sessionId) await emit(s.sessionId, { type: "cli-session", cliSessionId: `cli_${runId}` });
    return { runId, sessionId: s.sessionId!, identity: { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id } };
  };
  const wait = (identity: Awaited<ReturnType<typeof job>>["identity"], input: object) => callPlatformTool({ ...context, engine }, identity, "jobs_wait", input);
  return { context, runnerId, harness, agent, adapter, engine, emit, step, run, waitsOf, job, wait };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** A Job waiting `until` in an hour, its session ended as the runner reports it. */
async function waiting(s: Setup, input: object = { until: new Date(Date.now() + HOUR).toISOString() }) {
  const j = await s.job();
  expect(await s.wait(j.identity, input)).toEqual({ ok: true, output: { waiting: true, text: WAITING_TEXT } });
  await s.engine.idle();
  await s.emit(j.sessionId, { type: "session-ended" });
  await s.engine.idle();
  return j;
}

test("a time wait holds nothing until the tick meets it; then the step resumes its transcript, told why", async () => {
  const s = await setup();
  const j = await waiting(s);
  const before = s.adapter.starts.length;
  expect(s.adapter.stops).toContain(j.sessionId);
  expect(await s.step(j.runId)).toMatchObject({ status: "waiting", working: false, queuedAt: null, pendingAction: { kind: "resume" } });
  expect((await s.run(j.runId)).status).toBe("waiting");
  const [made] = await s.waitsOf(j.runId);
  expect(made).toMatchObject({ kind: "time", state: "waiting" });
  expect((await s.step(j.runId)).pendingAction?.wait?.id).toBe(made!.id);
  // Not yet: nothing changes.
  await s.engine.settleWaits(new Date());
  expect(s.adapter.starts.length).toBe(before);
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "met", metBy: null });
  const resumed = s.adapter.starts.at(-1)!.start;
  expect(s.adapter.starts.length).toBe(before + 1);
  expect(resumed.resumeCliSessionId).toBe(`cli_${j.runId}`);
  // A planned wake: no interruption to tell of, the wait's line first.
  expect(
    resumed.prompt.startsWith("[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait. The time you waited for"),
  ).toBe(true);
  expect(resumed.prompt).not.toContain("Dispand reconnected after an interruption");
  expect((await s.run(j.runId)).status).toBe("running");
  const [told] = await s.context.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, j.runId), eq(messages.role, "user")));
  expect(told?.result).toEqual({ kind: "event", event: "wait-over" });
  const rows = await s.context.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows).toContainEqual({ action: "job.waiting", details: { waitId: made!.id, waitKind: "time" } });
  expect(rows).toContainEqual({ action: "job.waitMet", details: { waitId: made!.id, waitKind: "time" } });
});

test("a linked wait past its deadline times out: the agent is told the Jobs as they are", async () => {
  const s = await setup();
  const other = await s.job();
  const j = await waiting(s, { jobs: [other.runId], deadline: new Date(Date.now() + DAY_MS).toISOString() });
  await s.engine.settleWaits(new Date(Date.now() + HOUR));
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("waiting");
  await s.engine.settleWaits(new Date(Date.now() + 2 * DAY_MS));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("timedOut");
  const prompt = s.adapter.starts.at(-1)!.start.prompt;
  expect(prompt).toContain("Its deadline passed");
  expect(prompt).toContain(`Job ${other.runId}: still going`);
  // The agent's name, which a person who may rename it writes, only inside a data block, never in Dispand's own words.
  const names = prompt.slice(prompt.indexOf("Their agents' names:\n<"));
  const tag = names.split("\n")[1]!.slice(1, -1);
  expect(names).toContain(`\n<${tag}>\nJob ${other.runId}: Writer\n</${tag}>`);
  expect(prompt.split("<")[0]).not.toContain("Writer");
});

test("a linked wait for all goes on once every Job ended, for any once the first did, told how each ended", async () => {
  const s = await setup();
  const [a, b] = [await s.job(), await s.job()];
  const all = await waiting(s, { jobs: [a.runId, b.runId] });
  const any = await waiting(s, { jobs: [a.runId, b.runId], all: false });
  await s.engine.stopRun(a.runId);
  await s.engine.idle();
  expect((await s.waitsOf(all.runId))[0]!.state).toBe("waiting");
  expect((await s.waitsOf(any.runId))[0]).toMatchObject({ state: "met", metBy: a.runId });
  // B finishes its work.
  await s.emit(b.sessionId, { type: "result", text: "Done." });
  await s.engine.idle();
  expect((await s.waitsOf(all.runId))[0]).toMatchObject({ state: "met" });
  const told = await s.context.db
    .select({ text: messages.text })
    .from(messages)
    .where(and(eq(messages.runId, all.runId), eq(messages.role, "user")));
  expect(told[0]!.text).toContain(`Job ${a.runId}: stopped; Job ${b.runId}: done`);
});

test("a wake that names a Job of another private conversation of its person records that read, in its transaction", async () => {
  const s = await setup();
  const [other, waiter] = [await s.job(), await s.job()];
  // Two private conversations of the same person with the Writer.
  for (const { runId } of [other, waiter]) await s.context.db.update(runs).set({ conversationId: runId }).where(eq(runs.id, runId));
  expect(await s.wait(waiter.identity, { jobs: [other.runId] })).toMatchObject({ ok: true, output: { waiting: true } });
  await s.engine.idle();
  await s.emit(waiter.sessionId, { type: "session-ended" });
  await s.engine.idle();
  expect(await s.context.db.select().from(conversationReads)).toEqual([]);
  await s.engine.stopRun(other.runId);
  await s.engine.idle();
  expect((await s.waitsOf(waiter.runId))[0]).toMatchObject({ state: "met" });
  expect(await s.context.db.select().from(conversationReads)).toEqual([{ conversationId: waiter.runId, source: other.runId }]);
});

test("a linked Job whose end committed with its own check lost (a stop) still meets the wait at the next tick", async () => {
  const s = await setup();
  const other = await s.job();
  const j = await waiting(s, { jobs: [other.runId] });
  // Its end commits; the check it would start after (`settleLinked`) never runs.
  await s.context.db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, other.runId));
  await s.engine.settleWaits(new Date());
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "met", metBy: other.runId });
});

test("an all-wait with one of its Jobs over isn't touched by the tick; it settles when the other ends, its check lost", async () => {
  const s = await setup();
  const [a, b] = [await s.job(), await s.job()];
  const all = await waiting(s, { jobs: [a.runId, b.runId] });
  await s.engine.stopRun(a.runId);
  await s.engine.idle();
  const before = (await s.waitsOf(all.runId))[0]!;
  // Before it comes due to be checked again (`RECHECK_MS`).
  await s.engine.settleWaits(new Date(Date.now() + RECHECK_MS / 2));
  expect((await s.waitsOf(all.runId))[0]).toMatchObject({ state: "waiting", checkedAt: before.checkedAt });
  await s.context.db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, b.runId));
  await s.engine.settleWaits(new Date(Date.now() + HOUR));
  expect((await s.waitsOf(all.runId))[0]!.state).toBe("met");
});

test("a linked Job its waiting Job may no longer read can't meet the wait: it settles unmet, told only as one not shown, without its id", async () => {
  const s = await setup();
  const other = await s.job();
  const j = await waiting(s, { jobs: [other.runId] });
  // It used a table only managers open: no other Job reads it from then on.
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, other.runId));
  await s.engine.stopRun(other.runId);
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "unmet", metBy: null });
  const prompt = s.adapter.starts.at(-1)!.start.prompt;
  expect(prompt).toContain("It can't be met.");
  expect(prompt).toContain("1 Job not shown (deleted, or you may no longer read it)");
  // Its id, which another member of a shared chat would read too, isn't told.
  expect(prompt).not.toContain(other.runId);
  expect(prompt).not.toContain("stopped");
  const rows = await s.context.db.select({ action: audit.action }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows.map((r) => r.action)).toContain("job.waitUnmet");
});

test("a replaced wait never settles, and a second settle of one changes nothing", async () => {
  const s = await setup();
  const j = await s.job();
  expect(await s.wait(j.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: true });
  const [first] = await s.waitsOf(j.runId);
  // A second wait of the same turn replaces the first in its transaction.
  expect(await s.wait(j.identity, { until: new Date(Date.now() + 2 * HOUR).toISOString() })).toMatchObject({ ok: true });
  await s.engine.idle();
  await s.emit(j.sessionId, { type: "session-ended" });
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ id: first!.id, state: "cancelled" });
  const told = () =>
    s.context.db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, j.runId), eq(messages.role, "user")));
  const before = s.adapter.starts.length;
  // The first one's time has come, the second one's not: nothing goes.
  await s.engine.settleWaits(new Date(Date.now() + 90 * 60_000));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId)).map((w) => w.state)).toEqual(["cancelled", "waiting"]);
  expect(s.adapter.starts.length).toBe(before);
  expect(await told()).toEqual([]);
  // Settled twice: told and resumed once.
  await s.engine.settleWaits(new Date(Date.now() + 3 * HOUR));
  await s.engine.settleWaits(new Date(Date.now() + 3 * HOUR));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId)).map((w) => w.state)).toEqual(["cancelled", "met"]);
  expect(await told()).toHaveLength(1);
  expect(s.adapter.starts.length).toBe(before + 1);
  // The replacement has its own Audit row, though the run waited already: ids and kinds only.
  const [, second] = await s.waitsOf(j.runId);
  const rows = await s.context.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows.filter((r) => r.action === "job.waiting").map((r) => r.details)).toEqual([
    { waitId: first!.id, waitKind: "time" },
    { waitId: second!.id, waitKind: "time", replaces: first!.id },
  ]);
});

test("a wait made while its run already waits on a Question writes its own Audit row, once", async () => {
  const s = await setup();
  const j = await s.job();
  await s.emit(j.sessionId, { type: "question", questionId: "q1", payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } });
  await s.engine.idle();
  expect((await s.run(j.runId)).status).toBe("waiting");
  expect(await s.wait(j.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: true });
  const [made] = await s.waitsOf(j.runId);
  const rows = await s.context.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows.filter((r) => r.action === "job.waiting").map((r) => r.details)).toEqual([
    { questionId: expect.any(String) },
    { waitId: made!.id, waitKind: "time" },
  ]);
});

test("a wait settled before the session it cut has ended: what that session hands back after completes nothing; the step resumes once", async () => {
  const s = await setup();
  const j = await s.job();
  expect(await s.wait(j.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: true });
  await s.engine.idle();
  const before = s.adapter.starts.length;
  // A short wait: over before the cut session drained.
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("met");
  await s.emit(j.sessionId, { type: "outputs-accepted", values: {} });
  await s.emit(j.sessionId, { type: "result", text: "Done." });
  await s.engine.idle();
  expect(await s.step(j.runId)).toMatchObject({ status: "running", error: null, finishedAt: null, outputs: null });
  expect(s.adapter.starts.length).toBe(before);
  await s.emit(j.sessionId, { type: "session-ended" });
  await s.engine.idle();
  expect(s.adapter.starts.length).toBe(before + 1);
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain(
    "[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait. The time you waited for",
  );
  expect((await s.run(j.runId)).status).toBe("running");
  // The resumed session (its id kept) completes the step with its own result.
  const resumed = s.adapter.starts.at(-1)!.start.sessionId;
  await s.emit(resumed, { type: "cli-session", cliSessionId: `cli_${j.runId}` });
  await s.emit(resumed, { type: "result", text: "Done." });
  await s.engine.idle();
  expect((await s.step(j.runId)).status).toBe("succeeded");
});

test("a rewrite of a waiting step's pending_action lifts no hold: it stays held until its wait settles", async () => {
  const s = await setup();
  const j = await waiting(s);
  const before = s.adapter.starts.length;
  // As a budget release or a lost worker's rewrite would leave it, without the wait.
  await s.context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "resume" } })
    .where(eq(stepRuns.runId, j.runId));
  for (const path of [() => s.engine.releaseBudgets(), () => s.engine.wakeWaiting(), () => s.engine.reconcile(s.runnerId, []), () => s.engine.redrain()]) {
    await path();
    await s.engine.idle();
    expect(s.adapter.starts.length).toBe(before);
  }
  expect(await s.step(j.runId)).toMatchObject({ status: "waiting", working: false });
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]!.state).toBe("met");
  expect(s.adapter.starts.length).toBe(before + 1);
  expect(s.adapter.starts.at(-1)!.start.prompt).toContain(
    "[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait. The time you waited for",
  );
});

test("stopping a waiting Job ends its wait in the stop's transaction; nothing resumes", async () => {
  const s = await setup();
  const j = await waiting(s);
  const before = s.adapter.starts.length;
  await s.engine.stopRun(j.runId);
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "ended" });
  expect(s.adapter.starts.length).toBe(before);
  const rows = await s.context.db.select({ action: audit.action }).from(audit).where(eq(audit.jobId, j.runId));
  expect(rows.map((r) => r.action)).toContain("job.waitEnded");
});

test("jobs_wait refuses alike a Job it may not read and one that doesn't exist, the cap, and a deadline out of range", async () => {
  const s = await setup();
  const j = await s.job();
  const { b } = await secondWorkspace(s.context);
  const [elsewhere] = await s.context.db
    .insert(runs)
    .values({
      id: "run_elsewhere",
      workspaceId: "ws_b",
      ownerId: b.ownerId,
      source: "agent",
      version: 1,
      status: "running",
      trigger: { type: "manual" } as never,
    })
    .returning();
  const notFound = { ok: false, error: "Not found: jobs names a Job you may not read" };
  expect(await s.wait(j.identity, { jobs: [elsewhere!.id] })).toEqual(notFound);
  expect(await s.wait(j.identity, { jobs: ["run_missing"] })).toEqual(notFound);
  const range = { ok: false, error: "Pick a time between now and 90 days from now" };
  expect(await s.wait(j.identity, { jobs: [j.runId], deadline: new Date(Date.now() + 91 * DAY_MS).toISOString() })).toEqual(range);
  expect(await s.wait(j.identity, { jobs: [j.runId], deadline: new Date(Date.now() - HOUR).toISOString() })).toEqual(range);
  expect(await s.wait(j.identity, { until: new Date(Date.now() + 91 * DAY_MS).toISOString() })).toEqual(range);
  expect(await s.wait(j.identity, { jobs: [j.runId] })).toEqual({ ok: false, error: "jobs names this Job itself: it can't end while it waits" });
  // The workspace's cap of open waits.
  const filler = await s.job();
  const steps = Array.from({ length: MAX_OPEN_WAITS }, (_, i) => ({
    id: `step_fill_${i}`,
    runId: filler.runId,
    nodeId: "fill",
    iteration: i + 1,
    status: "pending" as const,
  }));
  await s.context.db.insert(stepRuns).values(steps);
  await s.context.db.insert(waits).values(
    steps.map((st, i) => ({
      id: `wait_fill_${i}`,
      stepRunId: st.id,
      runId: filler.runId,
      workspaceId: s.context.workspaceId,
      kind: "time" as const,
      dueAt: new Date(Date.now() + DAY_MS),
    })),
  );
  expect(await s.wait(j.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toEqual({
    ok: false,
    error: "This workspace has too many waits open: go on without waiting, or check again later",
  });
  expect(await s.waitsOf(j.runId)).toEqual([]);
  expect((await s.step(j.runId)).status).toBe("running");
});

test("a condition met already makes no wait: the Job goes on as it was", async () => {
  const s = await setup();
  const j = await s.job();
  const other = await s.job();
  await s.engine.stopRun(other.runId);
  expect(await s.wait(j.identity, { until: new Date(Date.now() - HOUR).toISOString() })).toEqual({
    ok: true,
    output: { waiting: false, text: "Already happened: go on with your work." },
  });
  expect(await s.wait(j.identity, { jobs: [other.runId] })).toMatchObject({ ok: true, output: { waiting: false } });
  expect(await s.waitsOf(j.runId)).toEqual([]);
  expect(await s.step(j.runId)).toMatchObject({ status: "running", working: true });
  expect(s.adapter.stops).not.toContain(j.sessionId);
});

test("a waiting step gives its place back: the Job queued behind it starts", async () => {
  const s = await setup(1);
  const first = await s.job();
  const queued = await s.engine.startJob((await s.context.db.select().from(runs).where(eq(runs.id, first.runId)))[0]!.triggerId!, s.context.ownerId);
  await s.engine.idle();
  expect(await s.step(queued)).toMatchObject({ working: false });
  expect((await s.step(queued)).queuedAt).not.toBeNull();
  expect(await s.wait(first.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: true });
  await s.engine.idle();
  expect(await s.step(first.runId)).toMatchObject({ working: false, queuedAt: null });
  expect(await s.step(queued)).toMatchObject({ working: true, queuedAt: null });
  expect(s.adapter.starts.at(-1)!.start.sessionId).toBe((await s.step(queued)).sessionId);
});

test("no path that resumes or wakes a step lets a waiting one go; the wait still settles after them", async () => {
  const s = await setup();
  const j = await s.job();
  expect(await s.wait(j.identity, { until: new Date(Date.now() + HOUR).toISOString() })).toMatchObject({ ok: true });
  await s.engine.idle();
  const [made] = await s.waitsOf(j.runId);
  const before = s.adapter.starts.length;
  // The runner reconnects before its session ended: it is told again to end it, and nothing resumes.
  const stops = s.adapter.stops.length;
  await s.engine.reconcile(s.runnerId, [j.sessionId]);
  await s.engine.idle();
  expect(s.adapter.stops.length).toBe(stops + 1);
  expect(s.adapter.starts.length).toBe(before);
  expect((await s.step(j.runId)).pendingAction?.wait?.id).toBe(made!.id);
  await s.emit(j.sessionId, { type: "session-ended" });
  await s.engine.idle();
  const paths: [string, () => Promise<unknown>][] = [
    ["reconcile", () => s.engine.reconcile(s.runnerId, [])],
    ["releaseBudgets", () => s.engine.releaseBudgets()],
    ["wakeWaiting", () => s.engine.wakeWaiting()],
    ["redrain", () => s.engine.redrain()],
    ["recover", () => s.engine.recover()],
    ["deliver", async () => s.engine.deliver((await s.step(j.runId)).id)],
    ["continueRun", () => s.engine.continueRun(j.runId)],
  ];
  for (const [name, path] of paths) {
    await path();
    await s.engine.idle();
    expect(s.adapter.starts.length, name).toBe(before);
    expect(await s.step(j.runId), name).toMatchObject({ status: "waiting", working: false, pendingAction: { wait: { id: made!.id } } });
  }
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  expect(s.adapter.starts.length).toBe(before + 1);
});

test("a wake whose transcript is gone goes on in a fresh session told the conversation, rather than failing", async () => {
  const s = await setup();
  const j = await waiting(s);
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  await s.engine.idle();
  const resumed = s.adapter.starts.at(-1)!.start;
  await s.emit(resumed.sessionId, { type: "error", kind: "cannot-resume", message: "no transcript" });
  await s.engine.idle();
  const fresh = s.adapter.starts.at(-1)!.start;
  expect(fresh.sessionId).not.toBe(resumed.sessionId);
  expect(fresh.resumeCliSessionId).toBeUndefined();
  expect(fresh.prompt).toContain("[Dispand, not the person] You called jobs_wait, which ended your turn so the Job could wait. The time you waited for");
  expect(await s.step(j.runId)).toMatchObject({ status: "running", error: null });
  expect((await s.run(j.runId)).status).toBe("running");
});

test("a resume that isn't a wake still fails when its transcript is gone", async () => {
  const s = await setup();
  const j = await s.job();
  await s.emit(j.sessionId, { type: "error", kind: "cannot-resume", message: "no transcript" });
  await s.engine.idle();
  expect((await s.step(j.runId)).status).toBe("failed");
});

test("a Job of Stem with a session of Dispand's may wait; a connected AI app, which has none, is never offered jobs_wait", async () => {
  const s = await setup();
  const stem = await stemOf(s.context, s.harness.id);
  const run = (id: string, type: string) =>
    s.context.db.insert(runs).values({
      id,
      workspaceId: s.context.workspaceId,
      ownerId: s.context.ownerId,
      agentId: stem.agentId,
      source: "agent",
      version: 1,
      status: "running",
      trigger: { type } as never,
      def: { nodes: [] } as never,
    });
  const names = async (runId: string) =>
    (await toolsOf(s.context.db, { runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: stem.agentId })).map((t) => t.name);
  await run("run_stem_here", "manual");
  expect(await names("run_stem_here")).toContain("jobs_wait");
  await run("run_stem_host", "connector");
  expect(await names("run_stem_host")).not.toContain("jobs_wait");
  // What a connector lists of Stem.
  const listed = (await agentRights(s.context.db, stem.agentId))!;
  expect(ALL_TOOLS.filter((t) => allowed(t, listed)).map((t) => t.name)).not.toContain("jobs_wait");
});

test("a held workspace makes no wait and settles none: its due wait settles once it is released", async () => {
  const s = await setup();
  const j = await waiting(s);
  const other = await s.job();
  await setHeld(s.context, true);
  // Refused as any call of a Job in a held workspace, before the tool runs.
  const refused = await s.wait(other.identity, { until: new Date(Date.now() + HOUR).toISOString() });
  expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("not change anything") });
  expect(await s.waitsOf(other.runId)).toEqual([]);
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "waiting" });
  await setHeld(s.context, false);
  await s.engine.settleWaits(new Date(Date.now() + 2 * HOUR));
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "met" });
});

test("a workspace getting ready to move settles no wait, a linked Job's end included: each settles once that is cancelled", async () => {
  const s = await setup();
  const j = await waiting(s);
  const other = await s.job();
  const linked = await waiting(s, { jobs: [other.runId] });
  const later = new Date(Date.now() + 2 * HOUR);
  const ready = { workspaceId: s.context.workspaceId, ownerId: s.context.ownerId };
  await s.context.db.transaction((tx) => getReady(tx, { ...ready, now: new Date() }));
  await s.engine.stopRun(other.runId);
  await s.engine.idle();
  expect((await s.waitsOf(linked.runId))[0]).toMatchObject({ state: "waiting" });
  await s.context.db.transaction((tx) => getReady(tx, { ...ready, now: new Date(later.getTime() - 60_000) }));
  await s.engine.settleWaits(later);
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "waiting" });
  expect((await s.waitsOf(linked.runId))[0]).toMatchObject({ state: "waiting" });
  await s.context.db.transaction((tx) => stopReadying(tx, { ...ready, now: later }));
  await s.engine.settleWaits(later);
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "met" });
  expect((await s.waitsOf(linked.runId))[0]).toMatchObject({ state: "met", metBy: other.runId });
});

test("a linked Job its waiting Job may no longer read while it still runs ends the wait at a check, not at the deadline: told only as not shown", async () => {
  const s = await setup();
  const other = await s.job();
  const j = await waiting(s, { jobs: [other.runId] });
  // It used a table only managers open, and goes on: no other Job reads it from then on.
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, other.runId));
  await s.engine.settleWaits(new Date(Date.now() + RECHECK_MS / 2));
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "waiting" });
  await s.engine.settleWaits(new Date(Date.now() + RECHECK_MS + 60_000));
  await s.engine.idle();
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "unmet", metBy: null });
  expect((await s.step(other.runId)).status).toBe("running");
  const prompt = s.adapter.starts.at(-1)!.start.prompt;
  expect(prompt).toContain("It can't be met. The linked Jobs now: 1 Job not shown (deleted, or you may no longer read it).");
  expect(prompt).not.toContain(other.runId);
  expect(prompt).not.toContain("still going");
});

test("a wait in a held workspace isn't checked again while it is held; it is once released", async () => {
  const s = await setup();
  const other = await s.job();
  const j = await waiting(s, { jobs: [other.runId] });
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, other.runId));
  await setHeld(s.context, true);
  const later = new Date(Date.now() + RECHECK_MS + 60_000);
  expect((await dueWaits(s.context.db, later)).map((w) => w.runId)).not.toContain(j.runId);
  await s.engine.settleWaits(later);
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "waiting" });
  await setHeld(s.context, false);
  await s.engine.settleWaits(later);
  expect((await s.waitsOf(j.runId))[0]).toMatchObject({ state: "unmet" });
});

test("a tick checks again at most a page of the waits not checked lately, the oldest first; a check moves one to the back", async () => {
  const s = await setup();
  const other = await s.job();
  const filler = await s.job();
  const old = Date.now() - 2 * RECHECK_MS;
  const steps = Array.from({ length: RECHECK_PAGE + 5 }, (_, i) => ({
    id: `step_stale_${i}`,
    runId: filler.runId,
    nodeId: "stale",
    iteration: i + 1,
    status: "waiting" as const,
  }));
  await s.context.db.insert(stepRuns).values(steps);
  await s.context.db.insert(waits).values(
    steps.map((st, i) => ({
      id: `wait_stale_${String(i).padStart(3, "0")}`,
      stepRunId: st.id,
      runId: filler.runId,
      workspaceId: s.context.workspaceId,
      kind: "linked" as const,
      runIds: [other.runId],
      match: "all" as const,
      dueAt: new Date(Date.now() + DAY_MS),
      // The last one checked longest ago.
      checkedAt: new Date(old - i * 1000),
    })),
  );
  const due = (await dueWaits(s.context.db, new Date())).map((w) => w.id).filter((id) => id.startsWith("wait_stale_"));
  expect(due).toHaveLength(RECHECK_PAGE);
  expect(due[0]).toBe(`wait_stale_${RECHECK_PAGE + 4}`);
  expect(due).not.toContain("wait_stale_000");
  // Checked: each one still waits, and those left out come first at the next tick.
  await s.engine.settleWaits(new Date());
  expect((await s.context.db.select({ state: waits.state }).from(waits).where(eq(waits.runId, filler.runId))).every((w) => w.state === "waiting")).toBe(true);
  const next = (await dueWaits(s.context.db, new Date())).map((w) => w.id).filter((id) => id.startsWith("wait_stale_"));
  expect(next.slice(0, 5).sort()).toEqual(["wait_stale_000", "wait_stale_001", "wait_stale_002", "wait_stale_003", "wait_stale_004"]);
  expect(next).toHaveLength(5);
});
