import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, audit, harnesses, runners, runs, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

// A manager's limit on a runner's own login (`spending/plan-holds.ts`), at work: what nobody waits for starts no new turn
// on it while a window is at or past the share they set. The runner's Codex is signed in to a plan and has no model key;
// nobody enrolled a subscription.

const HOUR = 3_600_000;
const AT = "2026-11-11T09:00:00.000Z";
type Event = Parameters<Engine["onHarnessEvent"]>[1];
type Harness = "claude-code" | "codex";

async function setup() {
  const context = await ownerContext();
  const max = await personContext(context, "max", "manager");
  const mia = await personContext(context, "mia", "member");
  const { db } = context;
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  const as = <C extends object>(person: C) => ({ ...person, engine });
  const { runnerId } = await runnerWithClis(context);
  const clis = (modelKeys?: "openai"[]) =>
    db
      .update(runners)
      .set({ clis: { codex: { version: "0.169.0", signedIn: true }, ...(modelKeys ? { modelKeys } : {}) } })
      .where(eq(runners.id, runnerId));
  await clis();
  const harness = asCli(await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context }));
  await db.update(harnesses).set({ maxWorking: 10 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const daily = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Daily", instructions: "Sort.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" } },
    { context: mia },
  );
  const limit = async (
    percent: number | null,
    { window = "300", harness = "codex", person = max, id = runnerId }: { window?: string; harness?: Harness; person?: object; id?: string } = {},
  ) => {
    await call(router.runners.setPlanLimit, { runnerId: id, harness, window, percent }, { context: as(person) as never });
    await engine.idle();
  };
  /** What the runner reports now of its own login's 5-hour window. */
  const report = async (usedPercent: number, resetsAt: number | undefined = Date.now() + HOUR) => {
    const windows = [{ minutes: 300, usedPercent, ...(resetsAt ? { resetsAt } : {}) }];
    await db
      .update(runners)
      .set({ planLimits: { codex: { windows, reached: false, reportedAt: new Date().toISOString() } } })
      .where(eq(runners.id, runnerId));
    return resetsAt;
  };
  const created = async (input: Parameters<Engine["createJob"]>[1]) => {
    const runId = await db.transaction((tx) => engine.createJob(tx, input));
    await engine.continueRun(runId);
    await engine.idle();
    return runId;
  };
  /** A Job fired by Mia's schedule: she has no subscription here, so it runs on the machine's login. */
  const scheduled = () =>
    created({
      ownerId: "mia",
      agentId: agent.id,
      triggerId: daily.id,
      cause: { kind: "schedule", scheduledFor: AT, depth: 0 },
      firing: { type: "schedule", scheduledFor: AT },
    });
  /** A Job of the agent that `asker` consulted, as `openConsult` makes it. */
  const consult = async (asker: string) =>
    created({
      ownerId: "mia",
      agentId: agent.id,
      cause: { kind: "consult", questionId: newId("q"), jobId: asker, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
      rootId: (await db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, asker)))[0]!.rootId!,
    });
  /** A Job Mia started by hand: a chat, or a button's. */
  const byHand = async (placement: "chat" | "button") => {
    const made = await call(
      router.triggers.create,
      { agentId: agent.id, name: placement, instructions: "Help.", config: { kind: "manual", placement } },
      { context },
    );
    const { runId } = await call(router.jobs.start, { triggerId: made.id }, { context: as(mia) });
    await engine.idle();
    return runId;
  };
  const step = async (runId: string) => (await db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).find((s) => s.harnessId)!;
  const startsOf = (runId: string) => adapter.starts.filter((s) => s.start.runKey.startsWith(`${runId}-`)).length;
  let seq = 0;
  const on = async (runId: string, event: Event) => {
    const { sessionId, runnerId: from } = await step(runId);
    await engine.onHarnessEvent(sessionId!, event, { runnerId: from!, seq: ++seq });
    await engine.idle();
  };
  const tick = async () => {
    const n = await engine.releaseBudgets();
    await engine.idle();
    return n;
  };
  const rows = async (action: "job.paused" | "budget.resumed" | "budget.set") =>
    (await db.select().from(audit).where(eq(audit.action, action)).orderBy(asc(audit.id))).map((r) => [r.ownerId, r.details]);
  const waits = (until: number, kind = "start") => ({
    working: false,
    queuedAt: null,
    pendingAction: { kind, paused: "planLimit", plan: { harness: "codex", window: "300", until: new Date(until).toISOString(), runnerId } },
  });
  return {
    context,
    db,
    max,
    mia,
    as,
    adapter,
    engine,
    runnerId,
    agent,
    clis,
    limit,
    report,
    scheduled,
    consult,
    byHand,
    step,
    startsOf,
    on,
    tick,
    rows,
    waits,
  };
}

test("a schedule's Job on the runner's login waits at its start while a window is past the manager's share, and goes on at the reset", async () => {
  const s = await setup();
  await s.limit(80);
  const until = await s.report(80);
  const runId = await s.scheduled();
  expect(await s.step(runId)).toMatchObject({ status: "pending", placement: { kind: "workspace" }, ...s.waits(until) });
  expect(s.startsOf(runId)).toBe(0);
  // Its page says which window and until when, with no figure.
  const shown = (await call(router.runs.get, { runId }, { context: s.as(s.mia) })).steps.find((x) => x.paused);
  expect(shown).toMatchObject({ paused: "planLimit", credential: "workspace", plan: { harness: "codex", window: "300" } });
  expect(await s.tick()).toBe(0);
  const about = { scope: "runner", runnerId: s.runnerId };
  expect(await s.rows("job.paused")).toEqual([["mia", { reason: "planLimit", ...about, window: "300" }]]);
  await s.report(80, Date.now() - 1);
  expect(await s.tick()).toBe(1);
  expect(await s.step(runId)).toMatchObject({ status: "running", working: true, pendingAction: null });
  expect(s.startsOf(runId)).toBe(1);
  // The workspace's, not Mia's: nobody's own row.
  expect(await s.rows("budget.resumed")).toEqual([[null, { setting: "plan-limit", ...about, harnessKind: "codex", why: "reset", jobs: 1 }]]);
  expect(await s.tick()).toBe(0);
});

test.each([
  ["raised", 90, "raise"],
  ["removed", null, "removal"],
] as const)("work held at a runner's limit goes on at once when it is %s, and stays while it still holds", async (_, percent, why) => {
  const s = await setup();
  await s.limit(80);
  await s.report(85);
  const runId = await s.scheduled();
  await s.limit(82);
  expect(s.startsOf(runId)).toBe(0);
  await s.limit(percent);
  expect(s.startsOf(runId)).toBe(1);
  expect(await s.rows("budget.resumed")).toMatchObject([[null, { why }]]);
});

test("no limit, no report, a reset that passed, a window with no reset and one below its share hold nothing", async () => {
  const s = await setup();
  await s.report(99);
  expect(s.startsOf(await s.scheduled())).toBe(1);
  await s.limit(80, { harness: "claude-code" });
  expect(s.startsOf(await s.scheduled())).toBe(1);
  await s.limit(80);
  for (const [used, resetsAt] of [
    [99, Date.now() - 1],
    [99, 0],
    [79.9, undefined],
  ] as const) {
    await s.report(used, resetsAt);
    expect(s.startsOf(await s.scheduled())).toBe(1);
  }
  await s.db.update(runners).set({ planLimits: {} }).where(eq(runners.id, s.runnerId));
  expect(s.startsOf(await s.scheduled())).toBe(1);
});

test("a chat, a Job started by hand and what they consult are never held; a scheduled Job's consult is", async () => {
  const s = await setup();
  const timer = await s.scheduled();
  await s.limit(80);
  const until = await s.report(95);
  const chat = await s.byHand("chat");
  const button = await s.byHand("button");
  for (const runId of [chat, button, await s.consult(chat), await s.consult(button)]) {
    expect(s.startsOf(runId)).toBe(1);
    expect((await s.step(runId)).pendingAction).toBeNull();
  }
  // The chat's next message goes too.
  await s.on(chat, { type: "turn-start", turnId: "t1", interruptible: true });
  await s.on(chat, { type: "turn-end", turnId: "t1" });
  await call(router.runs.sendChat, { runId: chat, text: "And the rest?" }, { context: s.as(s.mia) });
  await s.engine.idle();
  expect(await s.step(chat)).toMatchObject({ working: true, pendingAction: null });
  expect(await s.step(await s.consult(timer))).toMatchObject(s.waits(until));
});

test("a workflow's step waits, whoever pressed its button; a workflow opened by its chat is a conversation, and goes on", async () => {
  const s = await setup();
  await s.limit(80);
  const until = await s.report(95);
  const run = async (def: object) => {
    const flow = await call(router.workflows.create, { name: "Ship" }, { context: s.context });
    await call(router.workflows.update, { id: flow.id, name: "Ship", def } as never, { context: s.context });
    const runId = await s.engine.startRun(flow.id, "mia", undefined, undefined, { own: true });
    await s.engine.idle();
    return s.step(runId);
  };
  const button = await run({
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: s.agent.id, prompt: "Write." }],
    edges: [{ from: "n_go", to: "n_note" }],
  });
  expect(button).toMatchObject(s.waits(until));
  const field = { id: "n_chat", key: "chat", type: "chat", label: "Brief", agentId: s.agent.id, prompt: "" };
  expect(await run({ trigger: { type: "manual", field }, steps: [], edges: [] })).toMatchObject({ status: "running", working: true, pendingAction: null });
});

test("a turn under way on the runner's login is never cut: only its lost session's resume, a new turn, waits", async () => {
  const s = await setup();
  await s.limit(80);
  await s.report(10);
  const runId = await s.scheduled();
  await s.on(runId, { type: "cli-session", cliSessionId: "cli_1" });
  await s.on(runId, { type: "turn-start", turnId: "t1", interruptible: true });
  const until = await s.report(95);
  await s.engine.deliver((await s.step(runId)).id);
  expect(await s.tick()).toBe(0);
  expect(await s.step(runId)).toMatchObject({ status: "running", working: true, pendingAction: null });
  expect([s.adapter.stops, s.adapter.holds]).toEqual([[], []]);
  // Its runner comes back without the session.
  await s.engine.reconcile(s.runnerId, []);
  await s.engine.idle();
  expect(await s.step(runId)).toMatchObject({ status: "running", ...s.waits(until, "resume") });
  expect(s.startsOf(runId)).toBe(1);
  await s.report(95, Date.now() - 1);
  expect(await s.tick()).toBe(1);
  expect(await s.step(runId)).toMatchObject({ working: true, pendingAction: null });
  expect(s.startsOf(runId)).toBe(2);
});

test("a runner's model key serves its CLI, so its login's limit holds nothing there", async () => {
  const s = await setup();
  await s.limit(80);
  await s.report(95);
  const held = await s.scheduled();
  expect(s.startsOf(held)).toBe(0);
  await s.clis(["openai"]);
  expect(s.startsOf(await s.scheduled())).toBe(1);
  // What it held goes on on the key.
  expect(await s.tick()).toBe(1);
  expect(s.startsOf(held)).toBe(1);
});

test("Match tags passes over a login at the manager's limit for work nobody waits for, and only for it", async () => {
  const s = await setup();
  const api = await call(
    router.harnesses.create,
    { type: "cloud", name: "OpenAI API", kind: "openai", apiKey: "sk-test", model: "gpt-6.2-sol", systemPrompt: "" },
    { context: s.context },
  );
  await s.db
    .update(agents)
    .set({ modelRule: { v: 1, class: [], provider: ["openai"], billing: [], harness: [], effort: null } })
    .where(eq(agents.id, s.agent.id));
  // The login's harness comes first: the same model, and the first name.
  await s.db.update(harnesses).set({ model: "gpt-6.2-sol" }).where(eq(harnesses.kind, "codex"));
  const chosen = async (runId: string) => (await s.step(runId)).matched?.harnessId;
  await s.limit(80);
  await s.report(10);
  const [login] = await s.db.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.kind, "codex"));
  expect(await chosen(await s.scheduled())).toBe(login!.id);
  await s.report(95);
  const moved = await s.scheduled();
  expect(await chosen(moved)).toBe(api.id);
  // The Job goes on where the rule put it, not held by the login it left.
  expect((await s.step(moved)).pendingAction).toBeNull();
  expect(await chosen(await s.byHand("button"))).toBe(login!.id);
});

test("a Job a person handed a plugin update's conflicts to is waited for, so the login's limit doesn't hold it", async () => {
  const s = await setup();
  await s.limit(80);
  await s.report(95);
  const runId = await s.db.transaction((tx) =>
    s.engine.createJob(tx, {
      ownerId: "mia",
      agentId: s.agent.id,
      cause: { kind: "stem", pluginId: "plugin_1", depth: 0 },
      firing: { type: "stem", pluginId: "plugin_1", outputs: { conflicts: "[]" } },
    }),
  );
  await s.engine.continueRun(runId);
  await s.engine.idle();
  expect(s.startsOf(runId)).toBe(1);
});

test("only a manager sets a runner's limit, on a runner of their workspace, never a Job; every member reads it, and its Audit rows are the workspace's", async () => {
  const s = await setup();
  await expect(s.limit(80, { person: s.mia })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const job = await jobIdentity(s.context, s.agent.id);
  await expect(s.limit(80, { person: { ...s.max, job } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(s.limit(80, { id: "runner_other" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const percent of [0, 100, 50.5]) await expect(s.limit(percent)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(s.limit(80, { window: "week" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await s.limit(80);
  await s.limit(70, { window: "10080:Opus", harness: "claude-code" });
  await s.limit(90, { window: "10080" });
  await s.limit(null);
  const read = async () => (await call(router.runners.list, undefined, { context: s.mia })).find((r) => r.id === s.runnerId)!.planCaps;
  expect(await read()).toEqual({ codex: { "10080": 90 }, "claude-code": { "10080:Opus": 70 } });
  const set = { setting: "plan-limit", scope: "runner", runnerId: s.runnerId, harnessKind: "codex" };
  expect(await s.rows("budget.set")).toEqual([
    ["max", { ...set, window: "300", percent: 80 }],
    ["max", { ...set, harnessKind: "claude-code", window: "10080:Opus", percent: 70 }],
    ["max", { ...set, window: "10080", percent: 90 }],
    ["max", { ...set, window: "300" }],
  ]);
  // Readable as the workspace's other spending settings, unlike a person's own limit.
  for (const context of [s.max, s.context]) expect((await call(router.audit.list, { action: "budget.set" }, { context })).rows).toHaveLength(4);
  await s.db.update(runners).set({ revokedAt: new Date(), tokenHash: null }).where(eq(runners.id, s.runnerId));
  await expect(s.limit(80)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
