import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, harnesses, runners, runs, stepRuns, subscriptionEnrollments } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { reportedSubscriptions } from "../runners/subscriptions.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import type { ModelRule } from "./match.ts";

// A "Match tags" step waiting while every connection it matches is taken (`SessionStarts.wait`, `slots.ts`): Mia enrolled
// her Codex subscription on two runners, Codex A on the first and Codex B on the second, each taking one session at a
// time. The agent's rule takes only her subscription.

const IDENTITY = `sha256:${"a".repeat(64)}`;

async function setup(rule: (ids: { a: string; b: string }) => Partial<ModelRule> = () => ({})) {
  const context = await ownerContext();
  await personContext(context, "mia", "member");
  const codex = async (name: string, enrollmentId: string) => {
    const { runnerId } = await runnerWithClis(context, `Runner ${name}`);
    await context.db
      .update(runners)
      .set({ clis: { codex: { version: "0.169.0", signedIn: true } } })
      .where(eq(runners.id, runnerId));
    const h = asCli(await call(router.harnesses.create, { name: `Codex ${name}`, runnerId, kind: "codex", permissionMode: "default" }, { context }));
    await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, h.id));
    await context.db
      .insert(subscriptionEnrollments)
      .values({ id: enrollmentId, workspaceId: context.workspaceId, runnerId, userId: "mia", harness: "codex", identity: IDENTITY });
    return { ...h, runnerId };
  };
  const a = await codex("A", "enr_a");
  const b = await codex("B", "enr_b");
  let agentsMade = 0;
  const trigger = async (harnessId: string, modelRule: ModelRule | null) => {
    const agent = await call(
      router.agents.create,
      { name: `Clerk ${modelRule ? "rule" : "fixed"} ${++agentsMade}`, harnessId, systemPrompt: "Be brief." },
      { context },
    );
    await context.db.update(agents).set({ modelRule }).where(eq(agents.id, agent.id));
    return call(
      router.triggers.create,
      { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
      { context },
    );
  };
  const tagged = await trigger(a.id, { v: 1, class: [], provider: ["openai"], billing: ["user"], harness: [], effort: null, ...rule({ a: a.id, b: b.id }) });
  const adapter = new FakeAdapter(["runnerOnline"]);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const stepOf = async (runId: string) =>
    (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)))
    )[0]!;
  /** A Job of the rule's agent (or of `of`), as far as it went. */
  const job = async (of: { id: string; agentId: string } = tagged, scheduledFor?: string) => {
    const [cause, firing] = scheduledFor
      ? ([
          { kind: "schedule", scheduledFor, depth: 0 },
          { type: "schedule", scheduledFor },
        ] as const)
      : ([{ kind: "user", depth: 0 }, { type: "manual" }] as const);
    const runId = await context.db.transaction((tx) => engine.createJob(tx, { ownerId: "mia", agentId: of.agentId, triggerId: of.id, cause, firing }));
    await engine.continueRun(runId);
    await engine.idle();
    return runId;
  };
  let seq = 0;
  /** Ends the Job's session with a result: its slot frees. */
  const finish = async (runId: string) => {
    const started = adapter.starts.find((s) => s.start.runKey.startsWith(`${runId}-`))!;
    const step = await stepOf(runId);
    // A cloud session has no runner: its events come in with none.
    await engine.onHarnessEvent(started.start.sessionId, { type: "result", text: "Done." }, { runnerId: step.runnerId ?? "", seq: ++seq });
    await engine.idle();
  };
  const startsOf = (runId: string) => adapter.starts.filter((s) => s.start.runKey.startsWith(`${runId}-`)).length;
  return { context, a, b, tagged, trigger, adapter, engine, job, finish, stepOf, startsOf };
}

test("with both its harnesses busy, the rule step waits on both and the first to free a slot serves it", async () => {
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const { a, b, job, finish, stepOf } = await setup();
  const first = await job();
  const second = await job();
  expect((await stepOf(first)).harnessId).toBe(a.id);
  expect((await stepOf(second)).harnessId).toBe(b.id);
  const third = await job();
  const waiting = await stepOf(third);
  expect(waiting.queuedAt).not.toBeNull();
  expect(waiting.matched).toBeNull();
  expect(new Set(waiting.candidates!.map((c) => c.harnessId))).toEqual(new Set([a.id, b.id]));
  await finish(second);
  const served = await stepOf(third);
  expect(served).toMatchObject({ status: "running", harnessId: b.id, candidates: null, queuedAt: null });
  expect(served.matched).toEqual({ harnessId: b.id, model: null, effort: null, billing: "user" });
  expect(served.placement).toMatchObject({ kind: "personal", enrollmentId: "enr_b" });
  const waits = (await telemetry.metrics()).filter((m) => m.name === "dispand.harness.queue_wait").map((m) => m.attributes);
  expect(waits).toContainEqual({ "dispand.queue.class": "person", "dispand.queue.rule": true });
});

test("on one harness, a rule step and a Fixed step are served in the order they queued", async () => {
  const { a, trigger, job, finish, stepOf, startsOf } = await setup();
  const fixed = await trigger(a.id, null);
  const first = await job();
  const second = await job();
  const rule = await job();
  const plain = await job(fixed);
  expect((await stepOf(plain)).queuedAt).not.toBeNull();
  await finish(first);
  expect(startsOf(rule)).toBe(1);
  expect(startsOf(plain)).toBe(0);
  await finish(rule);
  expect(startsOf(plain)).toBe(1);
  await finish(second);
  expect((await stepOf(plain)).harnessId).toBe(a.id);
});

test("a waiting step passes over a harness whose connection stopped being available, and takes the next one to free", async () => {
  const { context, a, b, job, finish, stepOf, startsOf } = await setup();
  const first = await job();
  const second = await job();
  const third = await job();
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true }).where(eq(subscriptionEnrollments.id, "enr_a"));
  await finish(first);
  expect(startsOf(third)).toBe(0);
  expect((await stepOf(third)).queuedAt).not.toBeNull();
  await finish(second);
  expect(await stepOf(third)).toMatchObject({ status: "running", harnessId: b.id });
  expect((await stepOf(third)).harnessId).not.toBe(a.id);
});

test("two slots freed at once hand the waiting step one of them, once", async () => {
  const { context, a, b, job, finish, stepOf, startsOf } = await setup();
  const first = await job();
  const second = await job();
  const third = await job();
  await Promise.all([finish(first), finish(second)]);
  expect(startsOf(third)).toBe(1);
  expect([a.id, b.id]).toContain((await stepOf(third)).harnessId);
  const working = await context.db.select().from(stepRuns).where(eq(stepRuns.working, true));
  expect(working.map((s) => s.runId)).toEqual([third]);
});

test("a step whose only harness is offline starts when its runner says hello, with no slot freed", async () => {
  const { a, adapter, engine, job, stepOf, startsOf } = await setup(({ a }) => ({ harness: [a] }));
  adapter.online = false;
  const runId = await job();
  expect(startsOf(runId)).toBe(0);
  expect((await stepOf(runId)).queuedAt).not.toBeNull();
  // Woken by another runner's hello: still waiting.
  await engine.wakeWaiting({ runnerId: "run_other" });
  adapter.online = true;
  await engine.reconcile(a.runnerId, []);
  await engine.idle();
  expect(startsOf(runId)).toBe(1);
  expect(await stepOf(runId)).toMatchObject({ status: "running", harnessId: a.id });
});

test("a step waiting on a subscription to sign in again starts once its runner reports it signed in", async () => {
  const { context, a, engine, job, stepOf, startsOf } = await setup(({ a }) => ({ harness: [a] }));
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true }).where(eq(subscriptionEnrollments.id, "enr_a"));
  const runId = await job();
  expect(startsOf(runId)).toBe(0);
  expect((await stepOf(runId)).queuedAt).not.toBeNull();
  expect(await reportedSubscriptions(context.db, a.runnerId, [{ harness: "codex", identity: IDENTITY, signInNeeded: false }])).toBe(true);
  await engine.wakeWaiting({ runnerId: a.runnerId });
  await engine.idle();
  expect(startsOf(runId)).toBe(1);
  expect((await stepOf(runId)).placement).toMatchObject({ kind: "personal", enrollmentId: "enr_a" });
});

test("a harness switched to skip approvals while the step waits is passed over: the rule never named it", async () => {
  const { context, a, b, job, finish, stepOf, startsOf } = await setup();
  const first = await job();
  const second = await job();
  const third = await job();
  await context.db.update(harnesses).set({ permissionMode: "bypassPermissions" }).where(eq(harnesses.id, a.id));
  await finish(first);
  expect(startsOf(third)).toBe(0);
  await finish(second);
  expect(await stepOf(third)).toMatchObject({ status: "running", harnessId: b.id });
});

test("a restart leaves a waiting rule step to its runner's hello, never to a harness whose runner isn't back", async () => {
  const { context, a, adapter, job, stepOf } = await setup(({ a }) => ({ harness: [a] }));
  const first = await job();
  const second = await job();
  expect((await stepOf(second)).queuedAt).not.toBeNull();
  // The first ended while the process was down: its place is free at boot.
  await context.db.update(stepRuns).set({ working: false, status: "succeeded", finishedAt: new Date() }).where(eq(stepRuns.runId, first));
  const offline = new FakeAdapter(["runnerOnline"]);
  offline.online = false;
  const restarted = new Engine(context.db, offline, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => restarted.stop());
  await restarted.recover();
  await restarted.idle();
  expect((await stepOf(second)).queuedAt).not.toBeNull();
  offline.online = true;
  await restarted.reconcile(a.runnerId, []);
  await restarted.idle();
  expect(await stepOf(second)).toMatchObject({ status: "running", harnessId: a.id });
  expect(adapter.starts.length + offline.starts.length).toBe(2);
});

test("a slot freed on a runner this process doesn't see connected leaves the step waiting for another harness", async () => {
  const { a, b, adapter, job, finish, stepOf, startsOf } = await setup();
  const first = await job();
  const second = await job();
  const third = await job();
  adapter.runnerOnline = (runnerId) => runnerId !== a.runnerId;
  await finish(first);
  expect(startsOf(third)).toBe(0);
  await finish(second);
  expect(await stepOf(third)).toMatchObject({ status: "running", harnessId: b.id });
});

test("a rule on the workspace's API waits for its slot and takes it on the workspace budget", async () => {
  const { context, trigger, job, finish, stepOf, startsOf } = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context },
  );
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, api.id));
  const metered = await trigger(api.id, { v: 1, class: [], provider: ["openai"], billing: ["workspace"], harness: [api.id], effort: null });
  const first = await job(metered);
  const second = await job(metered);
  expect(startsOf(second)).toBe(0);
  // One candidate per model the API offers, all on its one slot.
  expect(new Set((await stepOf(second)).candidates!.map((c) => `${c.harnessId} ${c.runnerId} ${c.billing}`))).toEqual(new Set([`${api.id} null workspace`]));
  await finish(first);
  expect(startsOf(second)).toBe(1);
  expect(await stepOf(second)).toMatchObject({ status: "running", harnessId: api.id, placement: { kind: "workspace" }, candidates: null });
});

test("a rule on the workspace's API whose harness becomes someone's own key while it waits matches again, never on their key", async () => {
  const { context, trigger, job, finish, stepOf, startsOf } = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context },
  );
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, api.id));
  const metered = await trigger(api.id, { v: 1, class: [], provider: ["openai"], billing: ["workspace"], harness: [api.id], effort: null });
  const first = await job(metered);
  const second = await job(metered);
  expect((await stepOf(second)).candidates!.map((c) => c.billing)).toContain("workspace");
  // Made Mia's own Private key while the step waits: who pays is no longer who its rule chose.
  await context.db.update(harnesses).set({ access: "private", ownerId: "mia" }).where(eq(harnesses.id, api.id));
  await finish(first);
  // Its connection went, and it matched its rule again: the workspace's API only, so not her key.
  expect(startsOf(second)).toBe(0);
  expect(await stepOf(second)).toMatchObject({ candidates: null, matched: null, queuedAt: null });
});

test("a rule on a runner's own Codex login, billed to the workspace, waits for its slot and takes it there", async () => {
  const { context, trigger, job, finish, stepOf, startsOf } = await setup();
  const { runnerId } = await runnerWithClis(context, "Runner C");
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "0.169.0", signedIn: true } } })
    .where(eq(runners.id, runnerId));
  const c = asCli(await call(router.harnesses.create, { name: "Codex C", runnerId, kind: "codex", permissionMode: "default" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, c.id));
  const metered = await trigger(c.id, { v: 1, class: [], provider: [], billing: ["workspace"], harness: [c.id], effort: null });
  const first = await job(metered);
  const second = await job(metered);
  expect(startsOf(second)).toBe(0);
  expect(new Set((await stepOf(second)).candidates!.map((m) => `${m.harnessId} ${m.runnerId} ${m.billing}`))).toEqual(
    new Set([`${c.id} ${runnerId} workspace`]),
  );
  await finish(first);
  expect(startsOf(second)).toBe(1);
  expect(await stepOf(second)).toMatchObject({ status: "running", harnessId: c.id, placement: { kind: "workspace" }, candidates: null });
});

test("a chat that failed before it got a slot, continued while every connection it matches is busy, waits on them all again", async () => {
  const { context, a, b, tagged, engine, job, finish, startsOf } = await setup();
  const talk = await call(
    router.triggers.create,
    { agentId: tagged.agentId, name: "Talk", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const first = await job();
  await job();
  const third = await job(talk);
  const chat = async () => (await context.db.select().from(stepRuns).where(eq(stepRuns.runId, third)))[0]!;
  // It never started: no connection was pinned.
  await context.db
    .update(stepRuns)
    .set({ status: "failed", queuedAt: null, queueClass: null, pendingAction: null, candidates: null })
    .where(eq(stepRuns.id, (await chat()).id));
  await context.db.update(runs).set({ status: "failed" }).where(eq(runs.id, third));
  await engine.sendChat(third, "Go on.", undefined, [], true);
  await engine.idle();
  const again = await chat();
  expect(again).toMatchObject({ status: "pending", matched: null });
  expect(new Set(again.candidates!.map((c) => c.harnessId))).toEqual(new Set([a.id, b.id]));
  await finish(first);
  expect(startsOf(third)).toBe(1);
  expect(await chat()).toMatchObject({ status: "running", harnessId: a.id, candidates: null });
});

test("a scheduled step waiting on the rule's harness lets a person's step queued after it go first", async () => {
  const { context, trigger, job, finish, stepOf, startsOf } = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context },
  );
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, api.id));
  const metered = await trigger(api.id, { v: 1, class: [], provider: ["openai"], billing: ["workspace"], harness: [api.id], effort: null });
  const first = await job(metered);
  // No one asked for it: it waits behind the work of the people who did.
  const scheduled = await job(metered, "2026-12-22T09:00:00.000Z");
  const person = await job(metered);
  expect((await stepOf(scheduled)).queueClass).toBe("new");
  expect((await stepOf(person)).queueClass).toBe("person");
  await finish(first);
  expect(startsOf(person)).toBe(1);
  expect(startsOf(scheduled)).toBe(0);
  await finish(person);
  expect(startsOf(scheduled)).toBe(1);
});
