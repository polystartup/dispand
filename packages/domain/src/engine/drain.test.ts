import type { HarnessEvent, ServerToRunner } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, chatQueue, messages, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import type { Drain, RunnerHub } from "../runners/hub.ts";
import { ownerContext, recordingHub, runnerWithClis } from "../runners/test-support.ts";
import type { CliHarness } from "./harness.ts";
import { DRAINED_PROMPT, RESUME_PROMPT } from "./answers.ts";
import { CliHarnessAdapter } from "./cli-harness.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { stepView } from "./views.ts";

// A runner that stops (protocol 63): it takes no new session, and pauses its turns at a safe point; they go on on its next process.

/** A workspace with a runner's CLI harness of `kind` and an agent on it, its engine on `adapter`. */
async function workspace(
  kind: "claude-code" | "codex",
  adapter: (context: Awaited<ReturnType<typeof ownerContext>>) => ConstructorParameters<typeof Engine>[1],
) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context, `Runner ${kind}`);
  const harness = await call(router.harnesses.create, { name: kind, runnerId, kind, permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: `Writer ${kind}`, harnessId: harness.id, systemPrompt: "" }, { context });
  const engine = new Engine(context.db, adapter(context), undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const start = async (placement: "button" | "chat") => {
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement } },
      { context },
    );
    const runId = await engine.startJob(trigger.id, context.ownerId);
    const step = async () =>
      (
        await context.db
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
      )[0]!;
    return { runId, step };
  };
  return { context, runnerId, harness, engine, start };
}

test("a start for a stopping runner isn't sent, and goes to its next process at its hello", async () => {
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  let drain: Drain | null = { until: new Date(Date.now() + 60_000), sessions: [] };
  (hub as { draining: RunnerHub["draining"] }).draining = async () => drain;
  const w = await workspace("claude-code", (context) => new CliHarnessAdapter(context.db, hub, context.secrets));
  const { step } = await w.start("button");
  await w.engine.idle();
  expect(sent.filter((m) => m.type === "session.start")).toEqual([]);
  // Never numbered: no start of it went.
  expect((await step()).startInput).toBeNull();
  // Its next process: no drain, and its hello's reconcile sends the start.
  drain = null;
  await w.engine.reconcile(w.runnerId, []);
  await vi.waitFor(() => expect(sent.filter((m) => m.type === "session.start")).toHaveLength(1));
  expect((await step()).startInput).toBe(1);
});

/** A Job of the workspace's agent on a fake runner, its session reported and its first turn started. */
async function running(kind: "claude-code" | "codex") {
  const fake = new FakeAdapter(["holdSession", "runnerDraining"]);
  const w = await workspace(kind, () => fake);
  const { runId, step } = await w.start("chat");
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  const { id: stepId, sessionId } = await step();
  let seq = 0;
  const emit = (event: HarnessEvent) => w.engine.onHarnessEvent(sessionId!, event, { runnerId: w.runnerId, seq: ++seq });
  await emit({ type: "cli-session", cliSessionId: `cli_${stepId}` });
  return { ...w, fake, runId, stepId, sessionId: sessionId!, step, emit };
}

test("a turn its runner paused as it stops resumes its CLI session once that session has ended, told why", async () => {
  const j = await running("claude-code");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  // Held by the runner, not by any limit of the server's.
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  expect(await j.step()).toMatchObject({ status: "running", resumeAfterSession: { sessionId: j.sessionId, ended: false, drained: true } });
  expect(j.fake.holds).toEqual([]);
  // The Job page says so until its resume is written.
  expect(stepView(await j.step()).paused).toBe("runner");
  // Its Audit says what paused it, naming the runner: once.
  const paused = await j.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.paused"), eq(audit.jobId, j.runId)));
  expect(paused.map((r) => r.details)).toEqual([{ reason: "runner", runnerId: j.runnerId }]);
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  const resumed = j.fake.starts[1]!.start;
  expect(resumed).toMatchObject({ sessionId: j.sessionId, resumeCliSessionId: `cli_${j.stepId}` });
  expect(resumed.prompt.startsWith(DRAINED_PROMPT)).toBe(true);
  expect(resumed.prompt).not.toContain(RESUME_PROMPT);
  await vi.waitFor(async () => expect((await j.step()).resumeAfterSession).toBeNull());
  expect(stepView(await j.step()).paused).toBeUndefined();
});

test("a Codex turn that had started when its runner paused it keeps its input: the resume doesn't carry it again", async () => {
  const j = await running("codex");
  const input = async (id: string, text: string) => {
    await j.context.db
      .insert(messages)
      .values({ id, ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, role: "user", text, deliveredAt: new Date() });
    await j.context.db.update(stepRuns).set({ codexInputId: id }).where(eq(stepRuns.id, j.stepId));
  };
  await input("msg_taken", "And then the summary.");
  // Sent from the chat's queue, acknowledged only at its turn's end: still kept.
  await j.context.db
    .insert(chatQueue)
    .values({ id: "msg_taken", ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, text: "And then the summary.", state: "dispatched" });
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  expect((await j.context.db.select().from(messages).where(eq(messages.id, "msg_taken")))[0]?.deliveredAt).toBeTruthy();
  expect((await j.step()).codexInputId).toBeNull();
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).not.toContain("And then the summary.");
  expect(j.fake.starts[1]!.start.prompt.startsWith(DRAINED_PROMPT)).toBe(true);
});

test("a Codex input its runner paused before its turn started goes again in the resume", async () => {
  const j = await running("codex");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  await j.emit({ type: "turn-end", turnId: "first" });
  await j.context.db
    .insert(messages)
    .values({ id: "msg_next", ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, role: "user", text: "Now the table.", deliveredAt: new Date() });
  await j.context.db.update(stepRuns).set({ codexInputId: "msg_next" }).where(eq(stepRuns.id, j.stepId));
  // Cut before its turn started: Codex never took it.
  await j.emit({ type: "turn-end", held: true });
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toContain("Now the table.");
});

test("a paused turn whose session ends while its runner still stops resumes once, on its next process", async () => {
  const j = await running("claude-code");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  j.fake.draining.add(j.runnerId);
  await j.emit({ type: "session-ended" });
  await j.engine.idle();
  expect(j.fake.starts).toHaveLength(1);
  j.fake.draining.clear();
  await j.engine.reconcile(j.runnerId, []);
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  const resumed = await j.context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.started"), eq(audit.jobId, j.runId)));
  expect(resumed.filter((r) => (r.details as { status?: string }).status === "resumed")).toHaveLength(1);
});

test("a native command owed to a paused turn still goes first, as itself", async () => {
  const j = await running("claude-code");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  await j.context.db
    .insert(messages)
    .values({ id: "msg_cmd", ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, role: "user", text: "/compact" });
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toBe("/compact");
});

test("a paused chat whose harness moved off its stopping runner starts fresh on the new one at once", async () => {
  const j = await running("claude-code");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: false });
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  j.fake.draining.add(j.runnerId);
  const { runnerId: elsewhere } = await runnerWithClis(j.context, "Elsewhere");
  await call(
    router.harnesses.update,
    { id: j.harness.id, name: j.harness.name, kind: "claude-code", permissionMode: "default", runnerId: elsewhere },
    { context: j.context },
  );
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect((j.fake.starts[1]!.harness as CliHarness).runnerId).toBe(elsewhere);
});

test("a Codex steer still on its way when its runner paused the turn goes again in the resume", async () => {
  const j = await running("codex");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: true });
  await j.context.db.insert(messages).values({
    id: "msg_steer",
    ownerId: j.context.ownerId,
    runId: j.runId,
    stepRunId: j.stepId,
    role: "user",
    text: "Shorter, please.",
    deliveredAt: new Date(),
  });
  await j.context.db
    .insert(chatQueue)
    .values({ id: "msg_steer", ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, text: "Shorter, please.", state: "steering" });
  await j.context.db.update(stepRuns).set({ codexInputId: "msg_steer" }).where(eq(stepRuns.id, j.stepId));
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  expect((await j.context.db.select().from(messages).where(eq(messages.id, "msg_steer")))[0]?.deliveredAt).toBeNull();
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toContain("Shorter, please.");
});

test("a Codex steer that went as the next message, its turn not started when its runner paused the one running, goes again", async () => {
  const j = await running("codex");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: true });
  await j.context.db.insert(messages).values({
    id: "msg_next",
    ownerId: j.context.ownerId,
    runId: j.runId,
    stepRunId: j.stepId,
    role: "user",
    text: "Then the chart.",
    deliveredAt: new Date(),
  });
  await j.context.db.insert(chatQueue).values({
    id: "msg_next",
    ownerId: j.context.ownerId,
    runId: j.runId,
    stepRunId: j.stepId,
    text: "Then the chart.",
    state: "dispatched",
    steerTurn: "first",
  });
  await j.context.db.update(stepRuns).set({ codexInputId: "msg_next" }).where(eq(stepRuns.id, j.stepId));
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toContain("Then the chart.");
});

test("a Codex turn's own input stays taken when steers then went as its next messages: only the steers go again", async () => {
  const j = await running("codex");
  const queued = async (id: string, text: string, steerTurn: string | null) => {
    await j.context.db
      .insert(messages)
      .values({ id, ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, role: "user", text, deliveredAt: new Date() });
    await j.context.db.insert(chatQueue).values({ id, ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, text, state: "dispatched", steerTurn });
    await j.context.db.update(stepRuns).set({ codexInputId: id }).where(eq(stepRuns.id, j.stepId));
  };
  await queued("msg_first", "Write the summary.", null);
  await j.emit({ type: "turn-start", turnId: "first", interruptible: true });
  // A steer refused by the running turn goes as its next message: Codex's input is now the steer's.
  await queued("msg_steer", "Then the chart.", "first");
  // A second one too: Codex's input names only this one.
  await queued("msg_steer2", "And the legend.", "first");
  await j.emit({ type: "turn-end", turnId: "first", held: true });
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toContain("Then the chart.");
  expect(j.fake.starts[1]!.start.prompt).toContain("And the legend.");
  expect(j.fake.starts[1]!.start.prompt).not.toContain("Write the summary.");
});

test("Codex steers that went as next messages all go again when the turn one of them started is paused: none is lost", async () => {
  const j = await running("codex");
  await j.emit({ type: "turn-start", turnId: "first", interruptible: true });
  for (const [id, text] of [
    ["msg_one", "Then the chart."],
    ["msg_two", "And the legend."],
  ] as const) {
    await j.context.db
      .insert(messages)
      .values({ id, ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, role: "user", text, deliveredAt: new Date() });
    await j.context.db
      .insert(chatQueue)
      .values({ id, ownerId: j.context.ownerId, runId: j.runId, stepRunId: j.stepId, text, state: "dispatched", steerTurn: "first" });
  }
  // The first steer's own turn started; the second still waits behind it on the runner.
  await j.emit({ type: "turn-start", turnId: "second", interruptible: true });
  await j.emit({ type: "turn-end", turnId: "second", held: true });
  await j.emit({ type: "session-ended" });
  await vi.waitFor(() => expect(j.fake.starts).toHaveLength(2));
  expect(j.fake.starts[1]!.start.prompt).toContain("And the legend.");
});
