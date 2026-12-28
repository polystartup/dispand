import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agents,
  agentTools,
  audit,
  harnesses,
  modelPrices,
  runners,
  runs,
  spendingLimits,
  stepRuns,
  subscriptionEnrollments,
  subscriptionLimits,
  subscriptionPlanCaps,
} from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { setTenancy, shared } from "../db/scope.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { RoutingAdapter } from "../engine/routing-adapter.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import type { RunnerHub } from "../runners/hub.ts";
import { router } from "../rpc/router.ts";
import { addRunner, asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { CATALOG } from "./catalog.ts";
import type { ModelRule } from "./match.ts";
import { availableNow } from "./resolve.ts";

// A "Match tags" agent (`models/resolve.ts`): Mia enrolled her Codex subscription on the runner, which has no OpenAI
// model key; the workspace also has an OpenAI API harness. The Codex harness takes one session at a time.

const rule = (r: Partial<ModelRule>): ModelRule => ({ v: 1, class: [], provider: [], billing: [], harness: [], effort: null, ...r });

async function setup() {
  const context = await ownerContext();
  const mia = await personContext(context, "mia", "member");
  const { runnerId } = await runnerWithClis(context);
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "0.169.0", signedIn: true } } })
    .where(eq(runners.id, runnerId));
  const codex = asCli(await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, codex.id));
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: codex.id, systemPrompt: "Be brief." }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await context.db
    .insert(subscriptionEnrollments)
    .values({ id: "enr_1", workspaceId: context.workspaceId, runnerId, userId: "mia", harness: "codex", identity: `sha256:${"a".repeat(64)}` });
  const adapter = new FakeAdapter(["runnerOnline"]);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const setRule = (r: ModelRule | null) => context.db.update(agents).set({ modelRule: r }).where(eq(agents.id, agent.id));
  const job = async (ownerId: string | null) => {
    const cause = { kind: "user" as const, depth: 0 };
    const runId = await context.db.transaction((tx) =>
      engine.createJob(tx, { ownerId, agentId: agent.id, triggerId: trigger.id, cause, firing: { type: "manual" } }),
    );
    await engine.continueRun(runId);
    return (
      await context.db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)))
    )[0]!;
  };
  return { context, mia, engine, codex, api, setRule, job, adapter };
}

test("a broad rule takes the requester's subscription first, and the workspace's key while that harness is busy", async () => {
  const { codex, api, setRule, job } = await setup();
  await setRule(rule({ provider: ["openai"] }));
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const first = await job("mia");
  expect(first.matched).toEqual({ harnessId: codex.id, model: null, effort: null, billing: "user" });
  expect(first.placement).toMatchObject({ kind: "personal", enrollmentId: "enr_1" });
  expect(first.status).toBe("running");
  const second = await job("mia");
  expect(second.matched).toEqual({ harnessId: api.id, model: "gpt-6.2-sol", effort: null, billing: "workspace" });
  expect(second.placement).toEqual({ kind: "workspace" });
  expect(second.status).toBe("running");
  const resolved = (await telemetry.metrics()).filter((m) => m.name === "dispand.model_rule.resolved").map((m) => m.attributes);
  expect(resolved).toContainEqual({ "dispand.result": "chosen", "dispand.billing.kind": "workspace", "dispand.model.class": "standard" });
});

test("a subscription-only rule waits for its busy subscription, never takes the key, and matches nothing for someone not enrolled", async () => {
  const { context, codex, setRule, job } = await setup();
  await setRule(rule({ billing: ["user"] }));
  expect((await job("mia")).status).toBe("running");
  const waiting = await job("mia");
  expect(waiting.matched).toBeNull();
  expect(waiting.candidates?.[0]).toMatchObject({ harnessId: codex.id, billing: "user" });
  expect(waiting.candidates!.every((c) => c.billing === "user")).toBe(true);
  expect(waiting.queuedAt).not.toBeNull();
  const owners = await job(context.ownerId);
  expect(owners.status).toBe("failed");
  expect(owners.error).toContain("engine.fail.noMatch.subscription");
});

test("a subscription that must be signed in again is passed over for the key, and work with no requester never matches a subscription-only rule", async () => {
  const { context, api, setRule, job } = await setup();
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true }).where(eq(subscriptionEnrollments.id, "enr_1"));
  await setRule(rule({ provider: ["openai"] }));
  expect((await job("mia")).matched).toMatchObject({ harnessId: api.id, billing: "workspace" });
  await setRule(rule({ billing: ["user"] }));
  const nobody = await job(null);
  expect(nobody.status).toBe("failed");
  expect(nobody.error).toContain("engine.fail.noMatch.noRequester");
});

test("a Job whose runner tool has no copy on the matching CLI's runner fails, naming the tool", async () => {
  const { context, setRule, job } = await setup();
  const { runnerId: desk } = await addRunner(context, "Desk");
  await context.db
    .update(runners)
    .set({ tools: ["files"] })
    .where(eq(runners.id, desk));
  const files = await call(router.tools.create, { kind: "runner", name: "Desk files", runnerId: desk, runnerTool: "files" }, { context });
  const [clerk] = await context.db.select({ id: agents.id }).from(agents).where(eq(agents.name, "Clerk"));
  await context.db.insert(agentTools).values({ agentId: clerk!.id, toolId: files.id });
  // The OpenAI API harness is a cloud one: no copy can go there; Codex's runner lacks it. Codex signed in as the workspace's,
  // with nobody enrolled: what a failure says never hangs on whose subscription is enrolled where.
  await context.db.delete(subscriptionEnrollments).where(eq(subscriptionEnrollments.id, "enr_1"));
  await setRule(rule({ provider: ["openai"] }));
  const failed = await job("mia");
  expect(failed.status).toBe("failed");
  expect(JSON.parse(failed.error!)).toMatchObject({ key: "engine.fail.noMatch.runnerTools", values: { missing: "Desk files" } });
});

test("with the budget spent, a rule takes the endpoint that doesn't charge, and waits for its slot rather than for the budget", async () => {
  const { context, api, setRule, job } = await setup();
  const local = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db.insert(modelPrices).values({ harnessId: local.id, model: "m", free: true });
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, local.id));
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
  await setRule(rule({ harness: [api.id, local.id] }));
  const first = await job(null);
  expect(first).toMatchObject({ matched: { harnessId: local.id }, status: "running", pendingAction: null });
  const second = await job(null);
  // Busy: it waits on every connection for the first slot, and the budget holds none of them for a model that doesn't charge.
  expect(second).toMatchObject({ matched: null, status: "pending", pendingAction: { kind: "start" } });
  expect(second.candidates!.map((c) => c.harnessId)).toContain(local.id);
  expect(second.queuedAt).not.toBeNull();
  // Only a harness that charges: held at the budget.
  await setRule(rule({ harness: [api.id] }));
  expect((await job(null)).pendingAction).toMatchObject({ paused: "budget" });
});

test("with the budget spent, a Job waits for the busy endpoint that doesn't charge, never on a subscription to sign in to again, its runner connected or not", async () => {
  const { context, codex, setRule, job, adapter } = await setup();
  await context.db.update(subscriptionEnrollments).set({ signInNeeded: true }).where(eq(subscriptionEnrollments.id, "enr_1"));
  const local = await call(
    router.harnesses.create,
    { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db.insert(modelPrices).values({ harnessId: local.id, model: "m", free: true });
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, local.id));
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
  await setRule(rule({ harness: [codex.id, local.id] }));
  expect(await job("mia")).toMatchObject({ matched: { harnessId: local.id }, status: "running" });
  for (const online of [true, false]) {
    adapter.runnerOnline = () => online;
    const waiting = await job("mia");
    expect(waiting).toMatchObject({ matched: null, status: "pending", pendingAction: { kind: "start" } });
    expect(waiting.candidates!.map((c) => c.harnessId)).toContain(local.id);
    expect(waiting.queuedAt).not.toBeNull();
  }
});

test("a subscription at its person's own limit is passed over for the key, and a subscription-only rule waits for it, never on a key", async () => {
  const { context, codex, api, setRule, job } = await setup();
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "300": 80 } });
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_1",
    workspaceId: context.workspaceId,
    userId: "mia",
    limits: { windows: [{ minutes: 300, usedPercent: 80, resetsAt: Date.now() + 3_600_000 }], reached: false },
    reportedAt: new Date(),
  });
  await setRule(rule({ provider: ["openai"] }));
  const keyed = await job("mia");
  expect(keyed.matched).toMatchObject({ harnessId: api.id, billing: "workspace" });
  expect(keyed.status).toBe("running");
  await setRule(rule({ billing: ["user"] }));
  const waiting = await job("mia");
  expect(waiting.matched).toMatchObject({ harnessId: codex.id, billing: "user" });
  expect(waiting).toMatchObject({ status: "pending", working: false, queuedAt: null, placement: { kind: "personal" }, pendingAction: { paused: "planLimit" } });
});

test("a waiting step is never handed a subscription at its person's own limit, and is again once the limit is off", async () => {
  const { context, codex, setRule, job } = await setup();
  await setRule(rule({ billing: ["user"] }));
  const step = await job("mia");
  const [run] = await context.db.select().from(runs).where(eq(runs.id, step.runId));
  const [h] = await context.db.select({ runnerId: harnesses.runnerId }).from(harnesses).where(eq(harnesses.id, codex.id));
  const offer = { harnessId: codex.id, model: null, effort: null, billing: "user" as const, runnerId: h!.runnerId, bypass: false };
  expect(await availableNow(context.db, run!, step.id, offer)).toMatchObject({ kind: "personal", enrollmentId: "enr_1" });
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "300": 80 } });
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_1",
    workspaceId: context.workspaceId,
    userId: "mia",
    limits: { windows: [{ minutes: 300, usedPercent: 85, resetsAt: Date.now() + 3_600_000 }], reached: false },
    reportedAt: new Date(),
  });
  expect(await availableNow(context.db, run!, step.id, offer)).toBeNull();
  await context.db.update(subscriptionPlanCaps).set({ caps: {} });
  expect(await availableNow(context.db, run!, step.id, offer)).toMatchObject({ kind: "personal" });
});

test("a rule that allows keys queues on a busy key rather than wait for a subscription at its person's own limit", async () => {
  const { context, engine, api, setRule, job } = await setup();
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, api.id));
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "10080": 80 } });
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_1",
    workspaceId: context.workspaceId,
    userId: "mia",
    limits: { windows: [{ minutes: 10080, usedPercent: 80, resetsAt: Date.now() + 7 * 24 * 3_600_000 }], reached: false },
    reportedAt: new Date(),
  });
  await setRule(rule({ provider: ["openai"] }));
  const first = await job("mia");
  expect(first).toMatchObject({ harnessId: api.id, working: true });
  // The subscription is held and the key busy: the step waits on both, and the key hands it the slot it frees (`engine/slots.ts`).
  const second = await job("mia");
  expect(second).toMatchObject({ status: "pending", working: false });
  await engine.stopRun(first.runId);
  await engine.idle();
  const [started] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, second.id));
  expect(started).toMatchObject({ status: "running", working: true, harnessId: api.id });
});

test("a step held on its subscription's limit and on the key's budget takes the key as soon as the budget is raised", async () => {
  const { context, engine, api, setRule, job } = await setup();
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "10080": 80 } });
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_1",
    workspaceId: context.workspaceId,
    userId: "mia",
    limits: { windows: [{ minutes: 10080, usedPercent: 80, resetsAt: Date.now() + 7 * 24 * 3_600_000 }], reached: false },
    reportedAt: new Date(),
  });
  await call(router.spending.setBudget, { scope: "workspace", cents: 0 }, { context: { ...context, engine } });
  await setRule(rule({ provider: ["openai"] }));
  // Held for two reasons, it waits on both rather than on the subscription's reset alone.
  const held = await job("mia");
  expect(held).toMatchObject({ status: "pending", working: false, matched: null });
  await call(router.spending.setBudget, { scope: "workspace", cents: 10_000 }, { context: { ...context, engine } });
  await engine.idle();
  const [started] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, held.id));
  expect(started).toMatchObject({ status: "running", working: true, harnessId: api.id });
});

test("a step held on its subscription's limit and on the key's budget takes the subscription at the tick after its window's reset", async () => {
  const { context, engine, codex, setRule, job } = await setup();
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "10080": 80 } });
  const report = (resetsAt: number) =>
    context.db
      .insert(subscriptionLimits)
      .values({
        enrollmentId: "enr_1",
        workspaceId: context.workspaceId,
        userId: "mia",
        limits: { windows: [{ minutes: 10080, usedPercent: 80, resetsAt }], reached: false },
        reportedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: subscriptionLimits.enrollmentId,
        set: { limits: { windows: [{ minutes: 10080, usedPercent: 80, resetsAt }], reached: false } },
      });
  await report(Date.now() + 7 * 24 * 3_600_000);
  await call(router.spending.setBudget, { scope: "workspace", cents: 0 }, { context: { ...context, engine } });
  await setRule(rule({ provider: ["openai"] }));
  const held = await job("mia");
  expect(held).toMatchObject({ status: "pending", working: false, matched: null });
  // The window resets: no slot frees and no setting changes, so only the scheduler's tick can offer it the subscription.
  // Each sweep runs only where its listing finds work, as with several workspaces on one database.
  setTenancy(context.db, { each: async (db, scopes, work) => void ((await scopes(db)).length && (await work())), forRun: shared.forRun });
  onTestFinished(() => setTenancy(context.db, shared));
  await report(Date.now() - 1);
  await new Scheduler(context.db, engine).tick();
  await engine.idle();
  const [started] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, held.id));
  expect(started).toMatchObject({ status: "running", working: true, harnessId: codex.id, placement: { kind: "personal" } });
});

test("a step held on its subscription that comes to wait on a rule's candidates is handed a freed key", async () => {
  const { context, engine, codex, api, setRule, job } = await setup();
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, api.id));
  await setRule(rule({ provider: ["openai"] }));
  const blocker = await job(context.ownerId);
  expect(blocker).toMatchObject({ harnessId: api.id, working: true });
  await context.db.insert(subscriptionPlanCaps).values({ workspaceId: context.workspaceId, userId: "mia", harness: "codex", caps: { "10080": 80 } });
  await context.db.insert(subscriptionLimits).values({
    enrollmentId: "enr_1",
    workspaceId: context.workspaceId,
    userId: "mia",
    limits: { windows: [{ minutes: 10080, usedPercent: 80, resetsAt: Date.now() + 7 * 24 * 3_600_000 }], reached: false },
    reportedAt: new Date(),
  });
  await setRule(null);
  const held = await job("mia");
  expect(held).toMatchObject({ harnessId: codex.id, placement: { kind: "personal" }, pendingAction: { paused: "planLimit" } });
  // Its agent moves to Match tags and its start is taken again, as a workflow step's is once its hold ends (a workflow
  // run reads its agent as it is now; this Job's snapshot stands in for that): it waits on the held subscription and
  // the busy key, its old placement gone.
  const [r] = await context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, held.runId));
  const modelRule = rule({ provider: ["openai"] });
  await context.db
    .update(runs)
    .set({ snapshot: { ...r!.snapshot!, modelRule, catalog: CATALOG.version } })
    .where(eq(runs.id, held.runId));
  await context.db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start" } })
    .where(eq(stepRuns.id, held.id));
  await engine.continueRun(held.runId);
  const [waiting] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, held.id));
  expect(waiting).toMatchObject({ placement: null, matched: null });
  expect(new Set(waiting!.candidates!.map((c) => c.harnessId))).toEqual(new Set([codex.id, api.id]));
  await engine.stopRun(blocker.runId);
  await engine.idle();
  const [started] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, held.id));
  expect(started).toMatchObject({ status: "running", working: true, harnessId: api.id });
});

test("a step keeps its choice once made: a Job holds the rule it started with, and a new rule fails only new Jobs", async () => {
  const { context, codex, setRule, job } = await setup();
  await setRule(rule({ provider: ["openai"], billing: ["user"] }));
  const first = await job("mia");
  await setRule(rule({ provider: ["anthropic"] }));
  const [run] = await context.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, first.runId));
  expect(run!.snapshot!.modelRule).toMatchObject({ provider: ["openai"], billing: ["user"] });
  const [still] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, first.id));
  expect(still!.matched).toMatchObject({ harnessId: codex.id, billing: "user" });
  const later = await job("mia");
  expect(later.status).toBe("failed");
  expect(later.error).toContain("engine.fail.noMatch.other");
});

test("a Fixed agent's Jobs are as before: no rule in the snapshot, nothing matched", async () => {
  const { codex, job } = await setup();
  const step = await job("mia");
  expect(step.matched).toBeNull();
  expect(step.harnessId).toBe(codex.id);
});

test("an agent saves and clears its rule, refuses an empty one, and its Audit row counts the tags, never names them", async () => {
  const { context, codex, api } = await setup();
  const agent = await call(
    router.agents.create,
    { name: "Scout", harnessId: codex.id, systemPrompt: "", skillPackageIds: [], toolIds: [], modelRule: rule({ provider: ["openai"] }) },
    { context },
  );
  const fields = { id: agent.id, name: "Scout", harnessId: codex.id, systemPrompt: "", skillPackageIds: [], toolIds: [] };
  const tagged = rule({ class: ["frontier", "standard"], billing: ["user"], harness: [api.id] });
  expect((await call(router.agents.update, { ...fields, modelRule: tagged }, { context })).modelRule).toEqual(tagged);
  // Left out, it stays.
  expect((await call(router.agents.update, fields, { context })).modelRule).toEqual(tagged);
  await expect(call(router.agents.update, { ...fields, modelRule: rule({}) }, { context })).rejects.toThrow();
  expect((await call(router.agents.update, { ...fields, modelRule: null }, { context })).modelRule).toBeNull();
  const rows = await context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "agent.updated"), eq(audit.resourceId, agent.id)))
    .orderBy(audit.at);
  expect(rows.map((r) => r.details)).toEqual([
    expect.objectContaining({ modelMode: "tags", classTags: 0, providerTags: 1, billingTags: 0, harnessTags: 0 }),
    expect.objectContaining({ modelMode: "tags", classTags: 2, providerTags: 0, billingTags: 1, harnessTags: 1 }),
    expect.not.objectContaining({ modelMode: expect.anything() }),
    expect.objectContaining({ modelMode: "fixed" }),
  ]);
  expect(JSON.stringify(rows)).not.toContain(api.id);
});

test("the match sees a runner as connected as this process's hub does", () => {
  const hub = { isOnline: (runnerId: string) => runnerId === "here" } as unknown as RunnerHub;
  const routing = new RoutingAdapter(null as never, new CliHarnessAdapter(null as never, hub, null as never), new FakeAdapter() as never);
  expect([routing.runnerOnline("here"), routing.runnerOnline("away")]).toEqual([true, false]);
});

test("a rule's preview lists only the viewer's own subscriptions, and where enrolling theirs would add a match", async () => {
  const { context, mia, codex, api } = await setup();
  const openai = rule({ provider: ["openai"] });
  const hers = await call(router.agents.previewRule, { rule: openai }, { context: mia });
  expect(hers.rows[0]).toMatchObject({ harnessId: codex.id, harnessName: "Codex", billing: "user", model: null });
  expect(hers.rows.some((r) => r.harnessId === api.id && r.billing === "workspace")).toBe(true);
  expect(hers.connect).toEqual([]);
  const owners = await call(router.agents.previewRule, { rule: openai }, { context });
  expect(owners.rows.some((r) => r.billing === "user")).toBe(false);
  expect(owners.connect).toEqual([{ harnessId: codex.id, harnessName: "Codex", runnerId: codex.runnerId }]);
  // A subscription-only rule matches nothing for the owner, but says where to connect.
  const theirs = await call(router.agents.previewRule, { rule: rule({ billing: ["user"] }) }, { context });
  expect(theirs.rows).toEqual([]);
  expect(theirs.connect.map((c) => c.harnessId)).toEqual([codex.id]);
});
