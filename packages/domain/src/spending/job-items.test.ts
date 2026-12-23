import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ToolCaller } from "../cloud/runner.ts";
import { fakeModel, say, type Script } from "../cloud/test-model.ts";
import { audit, modelPrices, pushSubscriptions, questions, runs, spendingCalls, stepRuns, triggers, workspaceMembers } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { type PushPayload, PushSender, pushTargets, type Send } from "../push/sender.ts";
import * as stepRows from "../engine/step-rows.ts";
import { router } from "../rpc/router.ts";
import { jobStepOf, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { readableRun } from "../workspace/access.ts";
import { defaultWorkflowDef } from "../workflows/model.ts";
import { alreadyAnswered } from "./items.ts";
import { reconcileHeldJobLimits, reconcileJobLimits } from "./job-items.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

const tools: ToolCaller = {
  specs: async () => [{ key: "tool", label: "Tool", ask: false, spec: { name: "", description: "", inputSchema: { type: "object" } } }],
  call: async () => ({ text: "ok", isError: false }),
};
/** A model call of 100,000 input tokens that asks for one more tool call. */
let calls = 0;
const paid: Script = () => ({ toolCalls: [{ id: `c_${++calls}`, name: "Tool", args: {} }], usage: { input: 100_000, output: 0 } });

/** An agent "Invoice clerk" on a priced cloud harness, and a way to add its Jobs. */
async function clerk(context: Owner) {
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const agent = await call(router.agents.create, { name: "Invoice clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = (id: string, name: string) =>
    context.db.insert(triggers).values({
      id,
      ownerId: context.ownerId,
      agentId: agent.id,
      kind: "poll",
      name,
      config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
    } as never);
  /** A running Job that spent `dollars`, held at its limit per Job unless `running`. */
  const job = async (
    id: string,
    dollars: number,
    { triggerId, running = false, ownerId = context.ownerId }: { triggerId?: string; running?: boolean; ownerId?: string } = {},
  ) => {
    await context.db.insert(runs).values({
      id,
      workspaceId: context.workspaceId,
      ownerId,
      source: "agent",
      version: 1,
      agentId: agent.id,
      status: "running",
      ...(triggerId ? { jobTriggerId: triggerId, jobTriggerName: "New invoice" } : {}),
    });
    await context.db.insert(stepRuns).values({
      id: `step_${id}`,
      runId: id,
      nodeId: "job",
      status: "running",
      harnessId: harness.id,
      ...(running ? {} : { pendingAction: { kind: "deliver", paused: "jobLimit", need: 100_000 } as never }),
    });
    await context.db.insert(spendingCalls).values({
      id: `call_${id}`,
      workspaceId: context.workspaceId,
      at: new Date(),
      runId: id,
      stepRunId: `step_${id}`,
      harnessId: harness.id,
      model: "m",
      agentId: agent.id,
      agentName: "Invoice clerk",
      ...(triggerId ? { triggerId, triggerName: "New invoice" } : {}),
      inputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 1,
      costMicros: dollars * 1e6,
    });
  };
  return { agent, trigger, job };
}

const items = async (context: Owner) => (await call(router.questions.notices, { status: "all" }, { context })).filter((n) => n.notice.notice === "jobLimit");

test("job limit item › one Approval per source, and later Jobs join it while it is open", async () => {
  const context = await ownerContext();
  const { trigger, job } = await clerk(context);
  await trigger("trg_invoice", "New invoice");
  await job("run_a", 5, { triggerId: "trg_invoice" });
  await job("run_b", 5, { triggerId: "trg_invoice" });
  expect(await reconcileJobLimits(context.db, context.workspaceId)).toBe(1);
  await job("run_c", 6, { triggerId: "trg_invoice" });
  const [item] = await items(context);
  expect(item).toMatchObject({ status: "pending", notice: { source: { kind: "trigger", triggerId: "trg_invoice" }, agentName: "Invoice clerk" } });
  expect(item!.jobLimit!.jobs.map((j) => j.runId).sort()).toEqual(["run_a", "run_b", "run_c"]);
  expect(item!.jobLimit!.jobs[0]).toMatchObject({ limitCents: 500 });
  // A Job with no trigger is its own source.
  await job("run_alone", 5);
  expect((await items(context)).map((i) => (i.notice as { source: { kind: string } }).source.kind).sort()).toEqual(["job", "trigger"]);
});

test("job limit item › lowering the workspace default opens it for running Jobs past the new amount; a raise lets them leave and closes it", async () => {
  const context = await ownerContext();
  const { job } = await clerk(context);
  await job("run_a", 3, { running: true });
  expect(await reconcileJobLimits(context.db, context.workspaceId)).toBe(0);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 200 }, { context });
  const [item] = await items(context);
  expect(item).toMatchObject({ status: "pending", jobLimit: { jobs: [{ runId: "run_a", limitCents: 200 }] } });
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 1000 }, { context });
  expect((await items(context))[0]).toMatchObject({ status: "answered", answer: { kind: "notice", action: "released" }, answeredBy: null });
});

test("job limit item › a Job held before this slice gets its Approval at the next tick, with no settings write", async () => {
  const context = await ownerContext();
  const { job } = await clerk(context);
  await job("run_a", 5);
  expect(await reconcileHeldJobLimits(context.db)).toEqual([context.workspaceId]);
  expect(await context.db.select({ action: audit.action }).from(audit).where(eq(audit.action, "question.asked"))).toHaveLength(1);
});

test("job limit item › an answer acts only on the Jobs it showed, and nothing answers it for the owner", async () => {
  const context = await ownerContext();
  // $10 per million tokens: each call costs $1, so each Job is held at the $5 default after its fifth.
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db
    .insert(modelPrices)
    .values({ harnessId: harness.id, model: "m", inputMicros: 1e7, outputMicros: 1e7, cacheReadMicros: 1e7, cacheWriteMicros: 1e7 });
  const agent = await call(router.agents.create, { name: "Invoice clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const model = fakeModel(...Array.from({ length: 10 }, () => paid), say("Done."));
  const engine = createEngine(context.db, context.hub, context.secrets, context.dataEvents, { client: model.client, tools });
  onTestFinished(() => engine.stop());
  const withEngine = { ...context, engine };
  const trigger = await call(
    router.triggers.create,
    { name: "New invoice", agentId: agent.id, instructions: "Go", config: { kind: "manual", placement: "button" } },
    { context: withEngine },
  );
  const a = (await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine })).runId;
  const b = (await call(router.jobs.start, { triggerId: trigger.id }, { context: withEngine })).runId;
  await vi.waitFor(async () => {
    for (const id of [a, b]) expect((await jobStepOf(engine.db, id)).pendingAction?.paused).toBe("jobLimit");
  });
  await engine.idle();
  await reconcileJobLimits(engine.db, context.workspaceId);
  const [item] = await items(withEngine);
  expect(item!.jobLimit!.jobs.map((j) => j.runId).sort()).toEqual([a, b].sort());
  await expect(call(router.questions.acknowledge, { questionId: item!.id }, { context: withEngine })).rejects.toMatchObject({ code: "CONFLICT" });

  // Shown Job A only: B stays held, and the item stays open for it. A run that isn't the item's, a colleague's chat or
  // workflow run, isn't even locked.
  await engine.db
    .insert(runs)
    .values({ id: "run_other", workspaceId: context.workspaceId, ownerId: context.ownerId, source: "workflow", version: 1, status: "running" });
  const { lockRuns } = stepRows;
  let locked: { id: string }[] = [];
  const locks = vi.spyOn(stepRows, "lockRuns").mockImplementationOnce(async (tx, runIds, where) => {
    locked = await tx.select({ id: runs.id }).from(runs).where(where);
    return lockRuns(tx, runIds, where);
  });
  onTestFinished(() => {
    locks.mockRestore();
  });
  expect(await call(router.questions.letGoOn, { questionId: item!.id, runIds: [a, "run_gone", "run_other"], cents: 1000 }, { context: withEngine })).toEqual({
    jobs: 1,
  });
  expect(locked).toEqual([{ id: a }]);
  await vi.waitFor(async () => expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, a)))[0]!.status).toBe("succeeded"));
  expect((await engine.db.select({ limit: runs.jobLimitCents }).from(runs).where(eq(runs.id, b)))[0]).toEqual({ limit: null });
  const [still] = await items(withEngine);
  expect(still).toMatchObject({ status: "pending", jobLimit: { jobs: [{ runId: b }] } });
  expect(await engine.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "budget.jobLimitAnswered"))).toEqual([
    { details: { scope: "job", answer: "let-go-on", limit: 1000, jobs: 1 } },
  ]);
  // Its own limit raised to $50 since it was shown: "up to $10" never lowers it.
  await engine.db.update(runs).set({ jobLimitCents: 5000 }).where(eq(runs.id, b));
  await expect(call(router.questions.letGoOn, { questionId: item!.id, runIds: [b], cents: 1000 }, { context: withEngine })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await engine.db.select({ limit: runs.jobLimitCents }).from(runs).where(eq(runs.id, b)))[0]).toEqual({ limit: 5000 });

  // Stop acts on the named Job: the last one, so the item closes as stopped by the person. (Held again: raised, it was nobody's to stop.)
  await engine.db.update(runs).set({ jobLimitCents: null }).where(eq(runs.id, b));
  expect(await call(router.questions.stopJobLimit, { questionId: item!.id, runIds: [b] }, { context: withEngine })).toEqual({ jobs: 1 });
  // Stopped by hand, as `stopRuns` ends a run: failed, with its stop recorded.
  expect((await engine.db.select({ status: runs.status }).from(runs).where(eq(runs.id, b)))[0]!.status).toBe("failed");
  expect((await items(withEngine))[0]).toMatchObject({
    status: "answered",
    answer: { kind: "notice", action: "stopped" },
    answeredBy: { you: true },
  });
});

test("job limit item › after its trigger is deleted, the item stays and its limit doesn't move to the agent's", async () => {
  const context = await ownerContext();
  const { agent, trigger, job } = await clerk(context);
  await trigger("trg_invoice", "New invoice");
  await call(router.spending.setJobLimit, { scope: "trigger", triggerId: "trg_invoice", cents: 300 }, { context });
  await call(router.spending.setJobLimit, { scope: "agent", agentId: agent.id, cents: 2000 }, { context });
  await job("run_a", 3, { triggerId: "trg_invoice" });
  await reconcileJobLimits(context.db, context.workspaceId);
  await call(router.triggers.delete, { id: "trg_invoice" }, { context });
  await reconcileJobLimits(context.db, context.workspaceId);
  const [item] = await items(context);
  expect(item).toMatchObject({ status: "pending", jobLimit: { jobs: [{ runId: "run_a", limitCents: 300 }] } });
});

test("job limit item › a workflow's agent step at its limit opens an Approval whose source is its workflow run: its starter's and the managers', its starter's alone to stop", async () => {
  const context = await ownerContext();
  const mia = await personContext(context, "mia", "member");
  const { job } = await clerk(context);
  await job("run_flow", 5, { ownerId: "mia" });
  await context.db
    .update(runs)
    .set({ source: "workflow", def: defaultWorkflowDef("start") })
    .where(eq(runs.id, "run_flow"));
  // A second agent step of the same run, held at once: still one Job.
  const [first] = await context.db.select({ harnessId: stepRuns.harnessId }).from(stepRuns).where(eq(stepRuns.id, "step_run_flow"));
  await context.db.insert(stepRuns).values({
    id: "step_run_flow_2",
    runId: "run_flow",
    nodeId: "job_2",
    status: "running",
    harnessId: first!.harnessId,
    pendingAction: { kind: "deliver", paused: "jobLimit", need: 100_000 } as never,
  });
  await reconcileJobLimits(context.db, context.workspaceId);
  const [item] = await items(mia);
  expect(item).toMatchObject({ notice: { source: { kind: "workflowRun", runId: "run_flow" } } });
  expect(item!.jobLimit!.jobs).toEqual([
    expect.objectContaining({ runId: "run_flow", startedAt: expect.any(Date), agentId: expect.any(String), mayStop: true }),
  ]);
  // A manager reads it too, as the run: they may raise its agent's limit, not stop it. No other member does.
  const [managed] = await items(context);
  expect(managed).toMatchObject({ id: item!.id, notice: { source: { kind: "workflowRun" } }, jobLimit: { mayLetGoOn: false, jobs: [{ mayStop: false }] } });
  expect(await items(await personContext(context, "bo", "member"))).toEqual([]);
  expect((await pushTargets(context.db)).map((t) => t.userId)).toEqual([]);
  // Opened by a private chat, it says to them only that one paused.
  await context.db
    .insert(runs)
    .values({ id: "run_chat", workspaceId: context.workspaceId, ownerId: "mia", source: "agent", conversationId: "run_chat", version: 1, status: "running" });
  const inChat = (conversationId: string | null) => context.db.update(runs).set({ conversationId }).where(eq(runs.id, "run_flow"));
  await inChat("run_chat");
  expect(await items(context)).toMatchObject([
    { notice: { source: { kind: "conversation" } }, jobLimit: { mayLetGoOn: false, jobs: [{ mayStop: false, agentId: null, limitCents: 0 }] } },
  ]);
  expect(JSON.stringify(await items(context))).not.toContain("run_flow");
  expect(await items(mia)).toMatchObject([{ notice: { source: { kind: "workflowRun" } }, jobLimit: { jobs: [{ mayStop: true }] } }]);
  await inChat(null);
  // Its limit is its run's, for every agent step: only the agent's limit, raised in settings, lets one step go.
  await expect(call(router.questions.letGoOn, { questionId: item!.id, runIds: ["run_flow"], cents: 1000 }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(call(router.questions.stopJobLimit, { questionId: item!.id, runIds: ["run_flow"] }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await call(router.questions.stopJobLimit, { questionId: item!.id, runIds: ["run_flow"] }, { context: mia })).toEqual({ jobs: 1 });
  // Who stopped it is whose it was: said of a run everyone reads, never of one a private chat opened.
  const late = () => call(router.questions.stopJobLimit, { questionId: item!.id, runIds: ["run_flow"] }, { context });
  expect((await items(context))[0]).toMatchObject({ answer: { action: "stopped" }, answeredBy: { you: false, name: "mia" } });
  await expect(late()).rejects.toMatchObject({ message: "Already answered by mia." });
  await inChat("run_chat");
  expect((await items(context))[0]).toMatchObject({ answer: { action: "stopped" }, answeredBy: null });
  await expect(late()).rejects.toMatchObject({ code: "CONFLICT", data: { key: "questions.answer.notPending" } });
  expect((await items(mia))[0]).toMatchObject({ answeredBy: { you: true } });
});

test("job limit item › the workflow run of someone who left the workspace is a manager's to stop", async () => {
  const context = await ownerContext();
  await personContext(context, "mia", "member");
  const { job } = await clerk(context);
  await job("run_flow", 5, { ownerId: "mia" });
  await context.db
    .update(runs)
    .set({ source: "workflow", def: defaultWorkflowDef("start") })
    .where(eq(runs.id, "run_flow"));
  await reconcileJobLimits(context.db, context.workspaceId);
  await call(router.workspace.removePerson, { organizationId: context.organizationId, workspaceId: context.workspaceId, userId: "mia" }, { context });
  const [item] = await items(context);
  expect(item!.jobLimit!.jobs).toMatchObject([{ runId: "run_flow", mayStop: true }]);
  expect(await call(router.questions.stopJobLimit, { questionId: item!.id, runIds: ["run_flow"] }, { context })).toEqual({ jobs: 1 });
});

test("job limit item › every manager may answer it, a former one can't, and a second answer is told who gave the first", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const ana = await personContext(owner, "ana", "manager");
  const { job } = await clerk(owner);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 500 }, { context: ana });
  await job("run_pat", 5, { ownerId: "pat" });
  await owner.db
    .update(runs)
    .set({ def: defaultWorkflowDef("start") })
    .where(eq(runs.id, "run_pat"));
  await reconcileJobLimits(owner.db, owner.workspaceId);
  const [item] = await items(pat);
  expect(item).toMatchObject({ status: "pending", jobLimit: { jobs: [{ mayStop: true }] } });
  for (const context of [owner, ana]) expect((await items(context)).map((i) => i.id)).toEqual([item!.id]);

  await owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "pat"));
  const of = { questionId: item!.id, runIds: ["run_pat"] };
  await expect(call(router.questions.letGoOn, { ...of, cents: 1000 }, { context: pat })).rejects.toThrow();
  await expect(call(router.questions.stopJobLimit, of, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await items(pat)).toEqual([]);

  // Ana's raise committed, its hold not let go yet: a second one finds nothing to raise, nor to stop.
  await owner.db.update(runs).set({ jobLimitCents: 1000 }).where(eq(runs.id, "run_pat"));
  await expect(call(router.questions.letGoOn, { ...of, cents: 2000 }, { context: owner })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.questions.stopJobLimit, of, { context: owner })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await owner.db.select({ limit: runs.jobLimitCents }).from(runs).where(eq(runs.id, "run_pat")))[0]).toEqual({ limit: 1000 });
  await owner.db.update(runs).set({ jobLimitCents: null }).where(eq(runs.id, "run_pat"));

  // Both at once: one stops it, and is who answered.
  const both = await Promise.allSettled([ana, owner].map((context) => call(router.questions.stopJobLimit, of, { context })));
  expect(both.filter((a) => a.status === "fulfilled").map((a) => a.value)).toEqual([{ jobs: 1 }]);
  const name = both[0]!.status === "fulfilled" ? "ana" : "Ada";
  expect((await items(ana))[0]).toMatchObject({ answer: { action: "stopped" }, answeredBy: { name } });
  const answered = { code: "CONFLICT", message: `Already answered by ${name}.` };
  expect(both.find((a) => a.status === "rejected")!.reason).toMatchObject(answered);
  await expect(call(router.questions.stopJobLimit, of, { context: owner })).rejects.toMatchObject(answered);
  await expect(call(router.questions.letGoOn, { ...of, cents: 1000 }, { context: owner })).rejects.toMatchObject(answered);
});

test("job limit item › the bells are told of an answer even when the work that follows it fails, and who lost the role isn't told who answered", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const { job } = await clerk(owner);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 500 }, { context: owner });
  await job("run_1", 5);
  await reconcileJobLimits(owner.db, owner.workspaceId);
  const [item] = await items(owner);
  vi.spyOn(owner.engine, "budgetChanged").mockResolvedValue(() => Promise.reject(new Error("release failed")));
  const told = vi.spyOn(owner.engine, "questionChanged");
  await expect(call(router.questions.letGoOn, { questionId: item!.id, runIds: ["run_1"], cents: 1000 }, { context: owner })).rejects.toThrow("release failed");
  expect((await items(owner))[0]).toMatchObject({ status: "answered" });
  expect(told).toHaveBeenCalledWith(owner.workspaceId);

  const refused = async () => (await alreadyAnswered(owner.db, owner.workspaceId, item!.id, "pat")).message;
  expect(await refused()).toBe("Already answered by Ada.");
  await owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "pat"));
  expect(await refused()).not.toContain("Ada");
  expect(await items(pat)).toEqual([]);
});

test("job limit item › its push goes once to each device of those who manage the workspace now, in their language, and to a workflow run's starter", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const lee = await personContext(owner, "lee", "manager");
  const mia = await personContext(owner, "mia", "member");
  const bo = await personContext(owner, "bo", "member");
  for (const [context, language] of [
    [owner, "en"],
    [pat, "fr"],
    [lee, "en"],
    [mia, "en"],
    [bo, "en"],
  ] as const)
    await call(
      router.push.subscribe,
      { endpoint: `https://push.example.com/${context.ownerId}`, keys: { p256dh: "p256dh-key", auth: "auth-key" }, language },
      { context },
    );
  const sent: [string, string][] = [];
  const send: Send = async (subscription, payload) =>
    void sent.push([subscription.endpoint.replace("https://push.example.com/", ""), (JSON.parse(payload) as PushPayload).text]);
  // Lee loses the role as the flush that listed them checks a question of theirs, which moves on.
  const engine = {
    questionChanges: owner.engine.questionChanges,
    checkEscalation: async () => {
      await owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "lee"));
      return null;
    },
  };
  const sender = new PushSender(owner.db, engine, owner.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000 });
  onTestFinished(() => sender.stop());
  // Their devices were there before it was asked, whatever the clock's grain.
  await owner.db.update(pushSubscriptions).set({ createdAt: new Date(0) });
  const { job } = await clerk(owner);
  await job("run_flow", 5, { ownerId: "mia" });
  await owner.db
    .update(runs)
    .set({ source: "workflow", def: defaultWorkflowDef("start") })
    .where(eq(runs.id, "run_flow"));
  await reconcileJobLimits(owner.db, owner.workspaceId);
  await owner.db.insert(questions).values({
    id: "q_lee",
    addresseeId: "lee",
    runId: "run_flow",
    placement: "notifications",
    kind: "question",
    payload: { kind: "choice", questions: [] },
    status: "pending",
    route: { hop: 0, reason: "starter", tried: ["lee"] },
  });
  // Each as a scope of its own, listed under SYSTEM.
  expect((await pushTargets(owner.db)).map((t) => t.userId).sort()).toEqual([owner.ownerId, "lee", "mia", "pat"].sort());
  await sender.flush();
  await sender.flush();
  const text = "Jobs of Invoice clerk reached their limit per Job.";
  expect(sent.sort()).toEqual(
    [
      ["mia", text],
      ["pat", "Des Jobs de Invoice clerk ont atteint leur limite par Job."],
      [owner.ownerId, text],
    ].sort(),
  );
});

test("job limit item › a colleague's scheduled Job of Stem tells its manager only what every member reads on the Job", async () => {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const { agent } = await clerk(owner);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 500 }, { context: mia });
  const stem = await stemOf(ana, agent.harnessId);
  await owner.db.update(triggers).set({ enabled: true }).where(eq(triggers.id, stem.reviewId));
  const at = "2026-12-01T09:00:00.000Z";
  // As the scheduler makes it, so it is in the conversation the engine puts it in: none.
  const runId = await owner.db.transaction((tx) =>
    owner.engine.createJob(tx, {
      ownerId: "ana",
      agentId: stem.agentId,
      triggerId: stem.reviewId,
      cause: { kind: "schedule", scheduledFor: at, depth: 0 },
      firing: { type: "schedule", scheduledFor: at },
    }),
  );
  const step = and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId));
  const [held] = await owner.db
    .update(stepRuns)
    .set({ status: "running", pendingAction: { kind: "deliver", paused: "jobLimit", need: 100_000 } as never })
    .where(step)
    .returning();
  await owner.db.insert(spendingCalls).values({
    ...{ id: "call_review", workspaceId: owner.workspaceId, at: new Date(), runId, stepRunId: held!.id, harnessId: agent.harnessId, model: "m" },
    ...{ agentId: stem.agentId, agentName: "Stem", triggerId: stem.reviewId, triggerName: "Review the workspace", costMicros: 5_123_456 },
    ...{ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 1 },
  });
  await reconcileJobLimits(owner.db, owner.workspaceId);
  const [item] = await items(mia);
  const [told] = item!.jobLimit!.jobs;
  expect(told).toMatchObject({ runId, spentMicros: 5_123_456, agentId: stem.agentId });
  for (const context of [mia, bo]) {
    expect(await call(router.jobs.get, { id: runId }, { context })).toMatchObject({ agentId: told!.agentId, createdAt: told!.startedAt });
    expect(await call(router.spending.job, { runId }, { context })).toMatchObject({ spend: { estimatedMicros: told!.spentMicros } });
  }
});

test("job limit item › a Job a private conversation consulted says to a manager only that one paused: they let it spend more, and only its person stops it, shared or not", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const mia = await personContext(owner, "mia", "member");
  const { agent, job } = await clerk(owner);
  await call(router.spending.setJobLimit, { scope: "workspace", cents: 500 }, { context: pat });
  // Mia's chat consulted two Jobs, one held at its limit and one running past it, each on an item of its own: both in her conversation.
  await owner.db.insert(runs).values({
    id: "run_chat",
    workspaceId: owner.workspaceId,
    ownerId: "mia",
    source: "agent",
    version: 1,
    agentId: agent.id,
    status: "running",
    conversationId: "run_chat",
  });
  for (const id of ["run_asked_a", "run_asked_b"]) {
    await job(id, 5, { ownerId: "mia", running: id === "run_asked_a" });
    await owner.db
      .update(runs)
      .set({ conversationId: "run_chat", cause: { kind: "consult", jobId: "run_chat", questionId: `q_${id}` } as never, def: defaultWorkflowDef("job") })
      .where(eq(runs.id, id));
  }
  await reconcileJobLimits(owner.db, owner.workspaceId);
  const pausedAt = new Date("2026-12-04T15:00:00Z");
  await owner.db.insert(audit).values({
    id: "audit_paused",
    workspaceId: owner.workspaceId,
    ownerId: "mia",
    actor: { type: "job", runId: "run_asked_b" },
    action: "job.paused",
    resourceType: "job",
    resourceId: "run_asked_b",
    jobId: "run_asked_b",
    result: "ok",
    details: {},
    at: pausedAt,
  });
  expect(
    await owner.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, owner.workspaceId), readableRun({ db: owner.db, ownerId: "pat" }))),
  ).toEqual([]);
  const held = await items(pat);
  expect(
    held
      .flatMap((i) => i.jobLimit!.jobs)
      .map((j) => j.runId)
      .sort(),
  ).toEqual(["run_asked_a", "run_asked_b"]);
  // As of the conversation itself: whether it paused, and since when. No agent, no spend, no start.
  for (const i of held) {
    expect(i.notice).toEqual({ kind: "notice", notice: "jobLimit", source: { kind: "conversation" }, openedAt: expect.any(String) });
    const [asked] = i.jobLimit!.jobs;
    // Nor that the one past its limit still runs.
    const pause = { paused: null, pausedAt: asked!.runId === "run_asked_b" ? pausedAt : null };
    expect(i.jobLimit!.jobs).toEqual([
      { runId: expect.any(String), limitCents: 500, mayStop: false, spentMicros: null, startedAt: null, agentId: null, ...pause },
    ]);
    expect(JSON.stringify(i)).not.toMatch(/mia|run_chat|Invoice clerk/);
  }
  const of = (id: string) => held.find((i) => i.jobLimit!.jobs[0]!.runId === id)!.id;

  // Her chat itself, named on the item, is no Job of it: it isn't stopped.
  await expect(call(router.questions.stopJobLimit, { questionId: of("run_asked_a"), runIds: ["run_chat"] }, { context: pat })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, "run_chat")))[0]).toEqual({ status: "running" });
  expect(await call(router.questions.letGoOn, { questionId: of("run_asked_a"), runIds: ["run_asked_a"], cents: 1000 }, { context: pat })).toEqual({ jobs: 1 });
  expect((await owner.db.select({ limit: runs.jobLimitCents }).from(runs).where(eq(runs.id, "run_asked_a")))[0]).toEqual({ limit: 1000 });
  const stop = () => call(router.questions.stopJobLimit, { questionId: of("run_asked_b"), runIds: ["run_asked_b"] }, { context: pat });
  const status = async () => (await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, "run_asked_b")))[0]!.status;
  await expect(stop()).rejects.toMatchObject({ code: "CONFLICT" });
  // Shared, Pat reads the Job and its item says which; it still isn't theirs to stop, here or by its id.
  await owner.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, "run_chat"));
  const [shown] = (await items(pat)).filter((i) => i.status === "pending");
  expect(shown).toMatchObject({
    notice: { source: { kind: "job", runId: "run_asked_b" }, agentName: "Invoice clerk" },
    jobLimit: { jobs: [{ runId: "run_asked_b", spentMicros: 5_000_000, agentId: agent.id, mayStop: false }] },
  });
  await expect(stop()).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.runs.stop, { runId: "run_asked_b" }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await status()).toBe("running");
  // Mia stops it; then its item, closed, still names nothing once her conversation is private again.
  await call(router.runs.stop, { runId: "run_asked_b" }, { context: mia });
  expect(await status()).toBe("failed");
  await owner.db.update(runs).set({ sharedAt: null }).where(eq(runs.id, "run_chat"));
  for (const i of await items(pat)) expect(i).toMatchObject({ status: "answered", notice: { source: { kind: "conversation" } } });
});

test("job limit item › a manager whose own conversation consulted the Job reads its item, and stops it", async () => {
  const owner = await ownerContext();
  const { agent, job } = await clerk(owner);
  await owner.db.insert(runs).values({
    id: "run_chat",
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    source: "agent",
    version: 1,
    agentId: agent.id,
    status: "running",
    conversationId: "run_chat",
  });
  await job("run_asked", 5);
  await owner.db
    .update(runs)
    .set({ conversationId: "run_chat", def: defaultWorkflowDef("job") })
    .where(eq(runs.id, "run_asked"));
  const [item] = await items(owner);
  expect(item).toMatchObject({ notice: { agentName: "Invoice clerk" }, jobLimit: { jobs: [{ runId: "run_asked", agentId: agent.id, mayStop: true }] } });
  expect(await call(router.questions.stopJobLimit, { questionId: item!.id, runIds: ["run_asked"] }, { context: owner })).toEqual({ jobs: 1 });
});

test("job limit item › its push to a manager says that a private conversation is concerned, and no agent", async () => {
  const owner = await ownerContext();
  await personContext(owner, "mia", "member");
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/phone", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context: owner },
  );
  const sent: string[] = [];
  const send: Send = async (_subscription, payload) => void sent.push((JSON.parse(payload) as PushPayload).text);
  const sender = new PushSender(owner.db, owner.engine, owner.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000 });
  onTestFinished(() => sender.stop());
  const { agent, job } = await clerk(owner);
  await owner.db.insert(runs).values({
    id: "run_chat",
    workspaceId: owner.workspaceId,
    ownerId: "mia",
    source: "agent",
    version: 1,
    agentId: agent.id,
    status: "running",
    conversationId: "run_chat",
  });
  await job("run_asked", 5, { ownerId: "mia" });
  await owner.db.update(runs).set({ conversationId: "run_chat" }).where(eq(runs.id, "run_asked"));
  await reconcileJobLimits(owner.db, owner.workspaceId);
  await sender.flush();
  expect(sent).toEqual(["A private conversation reached a limit per Job."]);
});

test("job limit item › its Job deleted since, it says neither that a private conversation is concerned nor which agent, in the Inbox and the push", async () => {
  const context = await ownerContext();
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/phone", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context },
  );
  const sent: string[] = [];
  const send: Send = async (_subscription, payload) => void sent.push((JSON.parse(payload) as PushPayload).text);
  const sender = new PushSender(context.db, context.engine, context.secrets, { subject: "mailto:push@example.com", send, windowMs: 10_000 });
  onTestFinished(() => sender.stop());
  const { job } = await clerk(context);
  // The workspace's own, in no conversation.
  await job("run_alone", 5);
  await reconcileJobLimits(context.db, context.workspaceId);
  await context.db.delete(runs).where(eq(runs.id, "run_alone"));
  await sender.flush();
  expect(sent).toEqual(["A Job reached a limit per Job."]);
  const [item] = await items(context);
  expect(item).toMatchObject({ status: "answered", notice: { source: { kind: "gone" } } });
  expect(JSON.stringify(item)).not.toContain("Invoice clerk");
});
