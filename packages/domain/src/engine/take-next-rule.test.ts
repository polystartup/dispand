import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agents,
  events,
  harnesses,
  runners,
  runs,
  stepRuns,
  subscriptionEnrollments,
  subscriptionLimits,
  subscriptionPlanCaps,
  takeDecisions,
  takeRows,
  triggers,
} from "../db/schema.ts";
import type { ModelRule } from "../models/match.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { Scheduler } from "./scheduler.ts";
import { takeOn } from "./take-next.ts";
import { FakeAdapter } from "./test-support.ts";

// Take next for a "Match tags" agent: Ada enrolled her Codex subscription on two runners, Codex A and Codex B, each
// taking one session at a time; the workspace also has an OpenAI API harness. The agent's rule picks where each Job runs.

const rule = (r: Partial<ModelRule>): ModelRule => ({ v: 1, class: [], provider: ["openai"], billing: [], harness: [], effort: null, ...r });

async function setup(modelRule: (ids: { a: string; b: string; api: string }) => ModelRule) {
  const context = await ownerContext();
  const codex = async (name: string, enrollmentId: string) => {
    const { runnerId } = await runnerWithClis(context, `Runner ${name}`);
    await context.db
      .update(runners)
      .set({ clis: { codex: { version: "0.169.0", signedIn: true } } })
      .where(eq(runners.id, runnerId));
    const h = asCli(await call(router.harnesses.create, { name: `Codex ${name}`, runnerId, kind: "codex", permissionMode: "default" }, { context }));
    await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, h.id));
    await context.db.insert(subscriptionEnrollments).values({
      id: enrollmentId,
      workspaceId: context.workspaceId,
      runnerId,
      userId: context.ownerId,
      harness: "codex",
      identity: `sha256:${"a".repeat(64)}`,
    });
    return { ...h, runnerId };
  };
  const a = await codex("A", "enr_a");
  const b = await codex("B", "enr_b");
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Researcher", harnessId: a.id, systemPrompt: "", bundles: ["data"] }, { context });
  const setRule = (r: ModelRule | null, harnessId = a.id) => context.db.update(agents).set({ modelRule: r, harnessId }).where(eq(agents.id, agent.id));
  await setRule(modelRule({ a: a.id, b: b.id, api: api.id }));
  const leads = await call(router.tables.create, { name: "Leads" }, { context });
  const name = (await call(router.tables.get, { id: leads.id }, { context })).fields[0]!;
  const priority = await call(router.fields.create, { tableId: leads.id, name: "Priority", type: "number" }, { context });
  await call(router.tables.setPrimitive, { id: leads.id, primitive: true }, { context });
  const adapter = new FakeAdapter(["runnerOnline"]);
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  // Saved through the procedure: an agent a rule places may have a Take next list.
  const list = () =>
    call(
      router.triggers.create,
      {
        agentId: agent.id,
        name: "Research",
        instructions: "Research the lead.",
        config: { kind: "primitive", tableId: leads.id, operations: ["created", "updated"], take: { priorityFieldId: priority.id } },
      },
      { context },
    );
  const create = (n: string, p: number) => call(router.rows.create, { tableId: leads.id, values: { [name.id]: n, [priority.id]: p } as never }, { context });
  /** Each Job's row by name, with the step's pin: where it runs and who pays. */
  const jobsOf = async (runIds: string[]) => {
    const taken = await context.db.select().from(takeRows);
    const rows = (await call(router.rows.list, { tableId: leads.id }, { context })).rows;
    return Promise.all(
      runIds.map(async (id) => {
        const [step] = await context.db
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, id), isNotNull(stepRuns.harnessId)));
        const rowId = taken.find((t) => t.runId === id)?.rowId;
        return {
          row: rows.find((r) => r.id === rowId)?.values[name.id],
          harnessId: step!.harnessId,
          billing: step!.matched?.billing,
          placement: step!.placement?.kind,
        };
      }),
    );
  };
  const decisionOf = async (triggerId: string) => (await context.db.select().from(takeDecisions).where(eq(takeDecisions.triggerId, triggerId)))[0]?.outcome;
  let seq = 0;
  const end = async (runId: string) => {
    const started = adapter.starts.find((s) => s.start.runKey.startsWith(`${runId}-`))!;
    const [step] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.harnessId)));
    await engine.onHarnessEvent(started.start.sessionId, { type: "result", text: "Done." }, { runnerId: step!.runnerId ?? "", seq: ++seq });
    await engine.idle();
  };
  return { context, a, b, api, agent, setRule, adapter, engine, scheduler, list, create, jobsOf, decisionOf, end };
}

test("a rule list: each harness its rule matches takes the best row on its free place, on the subscription, pinned there", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  const trigger = await s.list();
  await s.create("Low", 1);
  await s.create("High", 3);
  await s.create("Mid", 2);
  const first = await s.scheduler.tick();
  const jobs = await s.jobsOf(first);
  // The two best rows, one on each harness, each on Ada's subscription; the API harness, which the rule doesn't take, takes none.
  expect(jobs.map((j) => j.row).sort()).toEqual(["High", "Mid"]);
  expect(new Set(jobs.map((j) => j.harnessId))).toEqual(new Set([s.a.id, s.b.id]));
  expect(jobs.every((j) => j.billing === "user" && j.placement === "personal")).toBe(true);
  // Started where the pick chose: never queued behind a full harness.
  const steps = await s.context.db.select().from(stepRuns).where(isNotNull(stepRuns.harnessId));
  expect(steps.every((st) => st.status === "running" && st.queuedAt === null)).toBe(true);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.decisionOf(trigger.id)).toBe("full");
  // A place frees: the last row goes there.
  const onA = first[jobs.findIndex((j) => j.harnessId === s.a.id)]!;
  await s.end(onA);
  const next = await s.scheduler.tick();
  expect(await s.jobsOf(next)).toMatchObject([{ row: "Low", harnessId: s.a.id, billing: "user" }]);
});

test("busy subscriptions: a rule that takes the API too puts the next row there, after the subscriptions", async () => {
  const s = await setup(() => rule({}));
  await s.list();
  for (const [n, p] of [
    ["One", 3],
    ["Two", 2],
    ["Three", 1],
  ] as const)
    await s.create(n, p);
  // A harness the rule ranks lower, picked before the preferred ones filled, takes its turn at the next tick.
  const jobs = await s.jobsOf([...(await s.scheduler.tick()), ...(await s.scheduler.tick())]);
  expect(jobs).toHaveLength(3);
  const byRow = Object.fromEntries(jobs.map((j) => [j.row, j]));
  expect(byRow.One?.billing).toBe("user");
  expect(byRow.Two?.billing).toBe("user");
  expect(byRow.Three).toMatchObject({ harnessId: s.api.id, billing: "workspace", placement: "workspace" });
});

test("a subscription-only rule never comes to API money: its rows wait, say why, and go on once the plan resets or the runner is back", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  const trigger = await s.list();
  await s.create("Lead", 1);
  await s.context.db
    .insert(subscriptionPlanCaps)
    .values({ workspaceId: s.context.workspaceId, userId: s.context.ownerId, harness: "codex", caps: { "300": 80 } });
  for (const enrollmentId of ["enr_a", "enr_b"])
    await s.context.db.insert(subscriptionLimits).values({
      enrollmentId,
      workspaceId: s.context.workspaceId,
      userId: s.context.ownerId,
      limits: { windows: [{ minutes: 300, usedPercent: 80, resetsAt: Date.now() + 3_600_000 }], reached: false },
      reportedAt: new Date(),
    });
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.context.db.select().from(runs)).toHaveLength(0);
  expect(await s.decisionOf(trigger.id)).toBe("refused");
  // The plan resets: the row goes on by itself.
  await s.context.db.delete(subscriptionLimits);
  // The runners gone first: it still waits, and goes once one is back.
  s.adapter.runnerOnline = () => false;
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.decisionOf(trigger.id)).toBe("refused");
  s.adapter.runnerOnline = () => true;
  expect(await s.jobsOf(await s.scheduler.tick())).toMatchObject([{ row: "Lead", billing: "user" }]);
});

test("two harnesses racing for one rule list: a row is taken once, the highest first, never more Jobs than places", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  for (let i = 1; i <= 4; i++) await s.create(`Lead ${i}`, i);
  const trigger = await s.list();
  // Their changes matched, as a tick would before it picks.
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  const pick = (harnessId: string) => s.context.db.transaction((tx) => takeOn(tx, harnessId, createJob, new Date()));
  for (let round = 0; round < 3; round++) await Promise.all([pick(s.a.id), pick(s.b.id)]);
  const made = (await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.triggerId, trigger.id))).map((r) => r.id);
  expect(made).toHaveLength(2);
  const jobs = await s.jobsOf(made);
  expect(jobs.map((j) => j.row).sort()).toEqual(["Lead 3", "Lead 4"]);
  expect(new Set(jobs.map((j) => j.harnessId))).toEqual(new Set([s.a.id, s.b.id]));
  const taken = (await s.context.db.select().from(takeRows).where(eq(takeRows.triggerId, trigger.id))).filter((e) => e.state === "taken");
  expect(new Set(taken.map((e) => e.rowId)).size).toBe(2);
});

test("eligibility changing between the pick and the claim: the claim reads it again and makes nothing, the row still waits", async () => {
  const s = await setup((ids) => rule({ billing: ["user"], harness: [ids.a] }));
  const trigger = await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  // Online as the pick reads it, gone as the claim reads it again.
  let reads = 0;
  const online = () => reads++ === 0;
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.a.id, createJob, new Date(), { online }))).toEqual([]);
  expect(await s.context.db.select().from(runs)).toHaveLength(0);
  expect(await s.decisionOf(trigger.id)).toBe("refused");
  const [listed] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  expect(listed).toBeDefined();
  expect(await s.jobsOf(await s.scheduler.tick())).toMatchObject([{ row: "Lead", harnessId: s.a.id }]);
});

test("an agent switched between a rule and a fixed model while its list waits just goes on", async () => {
  const s = await setup((ids) => rule({ billing: ["user"], harness: [ids.b] }));
  await s.list();
  await s.create("High", 2);
  await s.create("Low", 1);
  expect(await s.jobsOf(await s.scheduler.tick())).toMatchObject([{ row: "High", harnessId: s.b.id, billing: "user" }]);
  await s.setRule(null, s.a.id);
  const fixed = await s.jobsOf(await s.scheduler.tick());
  // On its fixed model: its own harness, chosen as ever (no rule's pin).
  expect(fixed).toMatchObject([{ row: "Low", harnessId: s.a.id }]);
  expect(fixed[0]!.billing).toBeUndefined();
});

test("a rule that matches no harness takes nothing: every harness says the agent can't take the rows now", async () => {
  const s = await setup(() => rule({ provider: ["anthropic"] }));
  const trigger = await s.list();
  await s.create("Lead", 1);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.context.db.select().from(runs)).toHaveLength(0);
  expect(await s.decisionOf(trigger.id)).toBe("refused");
});

test("a harness switched to skip approvals between the claim and the start: the pinned Job doesn't run there unless its rule names it", async () => {
  const s = await setup((ids) => rule({ billing: ["user"], harness: [ids.a, ids.b] }));
  await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  // Claimed and pinned, not started yet.
  const [runId] = await s.context.db.transaction((tx) => takeOn(tx, s.a.id, createJob, new Date()));
  const [pinned] = await s.context.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId!), isNotNull(stepRuns.harnessId)));
  // A rule naming the harness chose it in either mode: name only the other one, then switch the pinned one.
  await s.context.db.update(harnesses).set({ permissionMode: "bypassPermissions" }).where(eq(harnesses.id, pinned!.harnessId!));
  const other = pinned!.harnessId === s.a.id ? s.b.id : s.a.id;
  await s.context.db
    .update(runs)
    .set({ snapshot: sql`jsonb_set(${runs.snapshot}, '{modelRule,harness}', ${JSON.stringify([other])}::jsonb)` })
    .where(eq(runs.id, runId!));
  await s.engine.continueRun(runId!);
  await s.engine.idle();
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.id, pinned!.id));
  expect(step!.status).toBe("failed");
  expect(s.adapter.starts).toHaveLength(0);
});

test("a rule Job the tick made before its picks, not placed yet, holds a place on every harness its workspace has", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  // Its step names the agent's harness, A, until its rule places it: it may start on B as well.
  const button = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const made = await s.context.db.transaction((tx) =>
    s.engine.createJob(tx, {
      ownerId: s.context.ownerId,
      agentId: s.agent.id,
      triggerId: button.id,
      cause: { kind: "user", depth: 0 },
      firing: { type: "manual" },
    }),
  );
  for (const harnessId of [s.a.id, s.b.id])
    expect(await s.context.db.transaction((tx) => takeOn(tx, harnessId, createJob, new Date(), { madeThisTick: [made] }))).toEqual([]);
});

test("a rule Job not placed yet holds no place on a harness its rule can't match: the list takes it", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  // Another agent's Job, whose rule names Codex A only: it may start there, never on B.
  const writer = await call(router.agents.create, { name: "Writer", harnessId: s.a.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db
    .update(agents)
    .set({ modelRule: rule({ harness: [s.a.id] }) })
    .where(eq(agents.id, writer.id));
  const button = await call(
    router.triggers.create,
    { agentId: writer.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const made = await s.context.db.transaction((tx) =>
    s.engine.createJob(tx, {
      ownerId: s.context.ownerId,
      agentId: writer.id,
      triggerId: button.id,
      cause: { kind: "user", depth: 0 },
      firing: { type: "manual" },
    }),
  );
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.a.id, createJob, new Date(), { madeThisTick: [made] }))).toEqual([]);
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.b.id, createJob, new Date(), { madeThisTick: [made] }))).toHaveLength(1);
});

test("a Job made this tick with no snapshot, as a workflow's step is, holds its harness's place: the list takes nothing there", async () => {
  const s = await setup(() => rule({ billing: ["user"] }));
  await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  const writer = await call(router.agents.create, { name: "Writer", harnessId: s.a.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  const button = await call(
    router.triggers.create,
    { agentId: writer.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const made = await s.context.db.transaction((tx) =>
    s.engine.createJob(tx, {
      ownerId: s.context.ownerId,
      agentId: writer.id,
      triggerId: button.id,
      cause: { kind: "user", depth: 0 },
      firing: { type: "manual" },
    }),
  );
  await s.context.db.update(runs).set({ snapshot: null }).where(eq(runs.id, made));
  await s.context.db.update(stepRuns).set({ matched: null }).where(eq(stepRuns.runId, made));
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.a.id, createJob, new Date(), { madeThisTick: [made] }))).toEqual([]);
  // Not made this tick, it holds nothing here (its step hasn't begun): the list takes the row.
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.a.id, createJob, new Date(), { madeThisTick: [] }))).toHaveLength(1);
});
