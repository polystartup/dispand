import { call, type InferRouterInputs } from "@orpc/server";
import { expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  account,
  organizationMembers,
  organizations,
  agents,
  runs,
  scheduleFires,
  schedules,
  stepRuns,
  tools,
  triggers,
  user,
  workflowVersions,
  workspaces,
} from "../db/schema.ts";
import { STOPPED } from "../engine/errors.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, harnessIn, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import { addStep, type AgentStep, type WorkflowDef } from "./model.ts";
import { RUNS_PAGE, STREAM_BUFFER } from "./procedures.ts";
import type { RunEvent } from "../engine/views.ts";
import { stored } from "../messages/index.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  return { context, harness, agent };
}

function withStep(def: WorkflowDef, agentId: string): WorkflowDef {
  const next = addStep(def, { after: def.trigger.field.id }, "n_step", "agent");
  (next.steps[0] as AgentStep).agentId = agentId;
  (next.steps[0] as AgentStep).prompt = "Write.";
  return next;
}

test("workflow create, get, list, update (new version only on change), delete", async () => {
  const { context, agent } = await setup();
  const created = await call(router.workflows.create, { name: "Ship" }, { context });
  expect(created).toMatchObject({ id: expect.stringMatching(/^wf_/), name: "Ship", version: 1 });
  expect(created.def.trigger.field).toMatchObject({ type: "button", key: "start", label: "Start" });
  expect(await call(router.workflows.list, undefined, { context })).toEqual([
    { id: created.id, name: "Ship", access: "workspace", version: 1, updatedAt: expect.any(Date) },
  ]);

  const def = withStep(created.def, agent.id);
  const saved = await call(router.workflows.update, { id: created.id, name: "Ship it", def }, { context });
  expect(saved).toMatchObject({ name: "Ship it", version: 2, def });
  const renamed = await call(router.workflows.update, { id: created.id, name: "Ship now", def }, { context });
  expect(renamed.version).toBe(2);
  expect(await call(router.workflows.get, { id: created.id }, { context })).toMatchObject({ name: "Ship now", version: 2, def });
  expect(await context.db.select().from(workflowVersions)).toHaveLength(2);

  // The agent is in use now.
  await expect(call(router.agents.delete, { id: agent.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });

  await call(router.workflows.delete, { id: created.id }, { context });
  expect(await call(router.workflows.list, undefined, { context })).toEqual([]);
  await call(router.agents.delete, { id: agent.id }, { context });
});

test("a save made from an older version is refused, unless the steps it holds are the newest already", async () => {
  const { context, agent } = await setup();
  const opened = await call(router.workflows.create, { name: "Ship" }, { context });
  const newer = withStep(opened.def, agent.id);
  await call(router.workflows.update, { id: opened.id, name: "Ship", def: newer, version: 1 }, { context });

  const renamed = { id: opened.id, name: "Renamed", def: opened.def, version: 1 };
  await expect(call(router.workflows.update, renamed, { context })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "workflows.changed" } });
  expect(await call(router.workflows.get, { id: opened.id }, { context })).toMatchObject({ name: "Ship", version: 2, def: newer });

  // A save sent again after its answer was lost.
  expect(await call(router.workflows.update, { id: opened.id, name: "Ship", def: newer, version: 1 }, { context })).toMatchObject({ version: 2 });
});

test("a deleted workflow no longer lists, opens or runs, loses its schedule and widgets, and keeps its runs as history", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  const def = withStep(wf.def, agent.id);
  await call(router.workflows.update, { id: wf.id, name: "Ship", def }, { context });
  const page = await call(router.pages.create, { title: "Mine" }, { context });
  await call(router.widgets.create, { pageId: page.id, type: "workflow-form", workflowId: wf.id }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });

  // Not while one of its runs is going.
  await expect(call(router.workflows.delete, { id: wf.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await call(router.runs.stop, { runId }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: onSchedule(def, "0 9 * * *") }, { context });
  expect(await context.db.select().from(schedules).where(eq(schedules.workflowId, wf.id))).toHaveLength(1);
  await call(router.workflows.delete, { id: wf.id }, { context });

  expect(await call(router.workflows.list, undefined, { context })).toEqual([]);
  await expect(call(router.workflows.get, { id: wf.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.workflows.update, { id: wf.id, name: "Again", def }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runs.start, { workflowId: wf.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.workflows.delete, { id: wf.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await context.db.select().from(schedules).where(eq(schedules.workflowId, wf.id))).toEqual([]);
  expect((await call(router.pages.get, { id: page.id }, { context })).widgets.filter((w) => w.type === "workflow-form")).toEqual([]);

  // Its run reads on: the version it started on, and its name in the list of runs.
  const { run } = await call(router.runs.get, { runId }, { context });
  expect(await call(router.workflows.get, { id: wf.id, version: run.version }, { context })).toMatchObject({ name: "Ship", archived: true });
  expect(await call(router.runs.list, {}, { context })).toEqual([expect.objectContaining({ id: runId, workflowName: "Ship" })]);
  expect(await call(router.runs.list, { workflowId: wf.id }, { context })).toEqual([expect.objectContaining({ id: runId })]);
  // Its agent is no longer in use.
  await call(router.agents.delete, { id: agent.id }, { context });
});

test("a workflow whose agent no longer exists can't start, by hand or on its schedule, until its step has another", async () => {
  const { context, agent, harness } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  const def = withStep(wf.def, agent.id);
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: onSchedule(def, "0 9 * * *") }, { context });
  // As the merge of the Stems left it: no procedure deletes an agent a workflow names.
  await context.db.delete(agents).where(eq(agents.id, agent.id));
  const start = () => call(router.runs.start, { workflowId: wf.id }, { context });
  await expect(start()).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This step's agent no longer exists" });
  // A day has passed since it was set.
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await context.db.update(schedules).set({ nextFireAt: yesterday, lastCheckedAt: yesterday });
  await new Scheduler(context.db, context.engine).tick();
  expect(await context.db.select({ status: scheduleFires.status, message: scheduleFires.message }).from(scheduleFires)).toEqual([
    { status: "refused", message: stored("workflows.issue.agentGone") },
  ]);
  expect(await context.db.select().from(runs)).toEqual([]);

  const other = await call(router.agents.create, { name: "Other", harnessId: harness.id, systemPrompt: "" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, other.id) }, { context });
  await expect(start()).resolves.toMatchObject({ runId: expect.any(String) });
});

test("a step's instructions are told while its agent exists: a deleted one's go with it, as another person's own Stem did", async () => {
  const { context, harness } = await setup();
  const writer = await call(router.agents.create, { name: "Mine", harnessId: harness.id, systemPrompt: "Write as me." }, { context });
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, writer.id) }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  const told = () => call(router.runs.instructions, { runId }, { context });
  expect((await told()).map((s) => s.text)).toEqual(["Write as me."]);

  // As the merge of the Stems left it: the run reads on, without them, and says there were some.
  await context.db.delete(agents).where(eq(agents.id, writer.id));
  expect((await told()).map((s) => s.text)).toEqual([null]);
  expect(JSON.stringify(await call(router.runs.get, { runId }, { context }))).not.toContain("Write as me.");

  // As retention leaves it: the session's step still says so, the trigger's says nothing.
  await context.db.update(stepRuns).set({ start: null }).where(eq(stepRuns.runId, runId));
  await context.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, runId));
  expect((await told()).map((s) => s.text)).toEqual([null]);
  // Its harness deleted too (a step's `harnessId` is then null): still said, not left blank.
  await context.db.update(stepRuns).set({ harnessId: null }).where(eq(stepRuns.runId, runId));
  expect((await told()).map((s) => s.text)).toEqual([null]);
});

test("a Job whose agent and harness are gone and whose content was removed still says its session's instructions are no longer kept", async () => {
  const context = await ownerContext();
  await storedRun(context, "run_job", "2026-11-29 10:00:00+00");
  await context.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, "run_job"));
  await context.db.insert(stepRuns).values({ id: "step_job", runId: "run_job", nodeId: "n_job", status: "succeeded", startedAt: new Date() });
  expect(await call(router.runs.instructions, { runId: "run_job" }, { context })).toEqual([{ stepRunId: "step_job", text: null }]);
});

test("an agent used by a run still going cannot be deleted, even once the workflow dropped it", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, agent.id) }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: wf.def }, { context });
  await expect(call(router.agents.delete, { id: agent.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(call(router.workflows.delete, { id: wf.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });

  const got = await call(router.runs.get, { runId }, { context });
  expect(got.run).toMatchObject({ id: runId, status: "running", version: 2 });
  expect(got.steps.map((s) => [s.nodeId, s.status]).sort()).toEqual([
    ["n_step", "running"],
    [wf.def.trigger.field.id, "succeeded"],
  ]);
  expect(await call(router.runs.list, { workflowId: wf.id }, { context })).toEqual([
    {
      ...got.run,
      // The list keeps a trigger's type only (`own` stays on the run).
      trigger: { type: "manual" },
      trial: false,
      workflowName: "Ship",
      startedBy: null,
      queued: false,
      unchanged: false,
      proofWord: null,
      title: null,
      waitingOn: null,
      consultedBy: null,
      spend: { estimatedMicros: 0, subscriptionMicros: 0 },
      paused: null,
    },
  ]);
  await expect(call(router.runs.sendChat, { runId, text: "hi" }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("cannot reference another workspace's agent, workflow or workflow run", async () => {
  const { context } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "foreign-org" });
  await context.db.insert(workspaces).values({ id: "foreign-ws", organizationId: "foreign-org" });
  await context.db.insert(organizationMembers).values({ organizationId: "foreign-org", userId: "user_other", role: "owner" });
  await harnessIn(context.db, "foreign-ws", "user_other", "harness_other");
  await context.db
    .insert(agents)
    .values({ workspaceId: "foreign-ws", id: "agent_other", ownerId: "user_other", name: "Eve's", harnessId: "harness_other", systemPrompt: "" });
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, "agent_other") }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });

  // Eve signs in on the same app.
  const ctx = await context.auth.$context;
  await context.db.insert(account).values({
    id: "acct_other",
    accountId: "user_other",
    providerId: "credential",
    userId: "user_other",
    password: await ctx.password.hash("eve's password"),
  });
  const res = await context.auth.api.signInEmail({ body: { email: "eve@example.com", password: "eve's password" }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const other = { ...context, headers: new Headers({ cookie }) };
  await expect(call(router.workflows.get, { id: wf.id }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runs.start, { workflowId: wf.id }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  for (const procedure of [
    () => call(router.runs.get, { runId }, { context: other }),
    () => call(router.runs.sendChat, { runId, text: "x" }, { context: other }),
    () => call(router.runs.interruptChat, { runId, turnId: "turn_a" }, { context: other }),
    () => call(router.runs.list, { workflowId: wf.id }, { context: other }),
    () => call(router.workflows.delete, { id: wf.id }, { context: other }),
  ]) {
    await expect(procedure()).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  // Every run of the owner's workflows, and none of them for Eve.
  expect((await call(router.runs.list, {}, { context })).map((r) => r.id)).toEqual([runId]);
  expect(await call(router.runs.list, {}, { context: other })).toEqual([]);
});

/** A finished run of the owner's, stored at `at` (PostgreSQL's own text, to the microsecond). */
const storedRun = (context: Awaited<ReturnType<typeof ownerContext>>, id: string, at: string, workspaceId = context.workspaceId) =>
  context.db
    .insert(runs)
    .values({ id, workspaceId, ownerId: context.ownerId, source: "agent", version: 1, status: "succeeded", createdAt: sql`${at}::timestamptz` as never });

test("runs.list lists the caller's runs of the workspace it is called in, not of their other workspaces", async () => {
  const context = await ownerContext();
  const { a, b } = await secondWorkspace(context);
  await storedRun(context, "run_here", "2026-11-29 10:00:00+00");
  await storedRun(context, "run_there", "2026-11-29 10:00:01+00", "ws_b");
  expect((await call(router.runs.list, {}, { context: a })).map((r) => r.id)).toEqual(["run_here"]);
  expect((await call(router.runs.list, {}, { context: b })).map((r) => r.id)).toEqual(["run_there"]);
});

test("runs.list pages newest first: the last run of a full page carries the next cursor, which keeps its stored microseconds", async () => {
  const context = await ownerContext();
  for (let i = 0; i < RUNS_PAGE - 1; i++) await storedRun(context, `run_${String(i).padStart(2, "0")}`, `2026-11-29 10:01:${String(i).padStart(2, "0")}+00`);
  // The page ends between two runs of one millisecond: a cursor cut to milliseconds would skip the older one.
  await storedRun(context, "run_edge_b", "2026-11-29 10:00:00.000200+00");
  await storedRun(context, "run_edge_a", "2026-11-29 10:00:00.000100+00");
  const first = await call(router.runs.list, {}, { context });
  expect(first).toHaveLength(RUNS_PAGE);
  expect(first.at(-1)).toMatchObject({ id: "run_edge_b", next: expect.any(String) });
  expect(first.slice(0, -1).every((r) => !("next" in r))).toBe(true);
  const second = await call(router.runs.list, { cursor: first.at(-1)!.next }, { context });
  expect(second.map((r) => r.id)).toEqual(["run_edge_a"]);
  expect(second[0]).not.toHaveProperty("next");
  const forged = (at: string, id = "run_00") => Buffer.from(JSON.stringify({ at, id })).toString("base64url");
  for (const cursor of [
    "not a cursor",
    forged("2026-02-30T10:00:00.000000Z"),
    forged("0000-01-01T00:00:00.000000Z"),
    forged("2026-11-29T10:00:00.000000Z", "run\u0000"),
  ])
    await expect(call(router.runs.list, { cursor }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("runs.list keeps the runs of a trigger, that ended one way, or that started in a range, over its pages", async () => {
  const context = await ownerContext();
  const { harnessId } = await harnessIn(context.db, context.workspaceId, context.ownerId);
  await context.db.insert(agents).values({ id: "agent_a", workspaceId: context.workspaceId, ownerId: context.ownerId, harnessId, name: "A", systemPrompt: "" });
  await context.db.insert(triggers).values({ id: "trg_a", agentId: "agent_a", kind: "manual", name: "Go", config: { kind: "manual", placement: "button" } });
  type Filter = NonNullable<InferRouterInputs<typeof router>["runs"]["list"]>;
  const list = (input: Filter) => call(router.runs.list, input, { context });
  // Each of `RUNS_PAGE + 1` failures has a stop and a finished run beside it.
  const failed = Array.from({ length: RUNS_PAGE + 1 }, (_, i) => `run_${String(i).padStart(2, "0")}`);
  for (const [i, id] of failed.entries()) {
    const at = `2026-11-29 10:${String(i).padStart(2, "0")}:00+00`;
    for (const suffix of ["", "_stop", "_ok"]) await storedRun(context, `${id}${suffix}`, at);
    await context.db
      .update(runs)
      .set({ status: "failed", error: i % 2 ? "No model" : null, triggerId: "trg_a" })
      .where(eq(runs.id, id));
    await context.db
      .update(runs)
      .set({ status: "failed", error: STOPPED })
      .where(eq(runs.id, `${id}_stop`));
  }
  const paged = async (input: Filter) => {
    const first = await list(input);
    const next = first.at(-1)?.next;
    return [...first, ...(next ? await list({ ...input, cursor: next }) : [])].map((r) => r.id);
  };
  const newest = failed.toReversed();
  expect(await paged({ status: "failed" })).toEqual(newest);
  expect(await paged({ status: "stopped" })).toEqual(newest.map((id) => `${id}_stop`));
  expect(await paged({ status: "finished" })).toEqual(newest.map((id) => `${id}_ok`));
  expect(await paged({ triggerId: "trg_a" })).toEqual(newest);
  // From its first instant, up to its last.
  const range = { from: new Date("2026-11-29T10:05:00Z"), to: new Date("2026-11-29T10:08:00Z") };
  expect(await paged({ ...range, status: "failed" })).toEqual(["run_07", "run_06", "run_05"]);
  expect(await paged({ ...range, status: "stopped", triggerId: "trg_a" })).toEqual([]);
  await expect(list({ status: "running" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("an invalid definition is refused", async () => {
  const { context } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  const bad = {
    ...wf.def,
    trigger: { type: "manual" as const, field: { id: wf.def.trigger.field.id, key: "Not A Key", type: "button" as const, label: "Start" } },
  };
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: bad }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  const dangling = { ...wf.def, edges: [{ from: wf.def.trigger.field.id, to: "node_missing" }] };
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: dangling }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("workflow and run procedures require the owner's session", async () => {
  const context = { ...(await ownerContext()), headers: new Headers() };
  for (const procedure of [
    () => call(router.workflows.list, undefined, { context }),
    () => call(router.workflows.get, { id: "x" }, { context }),
    () => call(router.workflows.create, { name: "A" }, { context }),
    () => call(router.workflows.delete, { id: "x" }, { context }),
    () => call(router.runs.start, { workflowId: "x" }, { context }),
    () => call(router.runs.get, { runId: "x" }, { context }),
    () => call(router.runs.list, { workflowId: "x" }, { context }),
    () => call(router.runs.list, {}, { context }),
    () => call(router.runs.sendChat, { runId: "x", text: "a" }, { context }),
    () => call(router.runs.interruptChat, { runId: "x", turnId: "turn_a" }, { context }),
  ]) {
    await expect(procedure()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});

test("get with a version returns what a run started on, after the workflow changed", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, agent.id) }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  const { run } = await call(router.runs.get, { runId }, { context });
  const renamed = withStep(wf.def, agent.id);
  renamed.steps[0]!.name = "Publish";
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: renamed }, { context });

  const then = await call(router.workflows.get, { id: wf.id, version: run.version }, { context });
  expect(then.version).toBe(2);
  expect(then.def.steps[0]!.name).toBe("Step 1");
  expect((await call(router.workflows.get, { id: wf.id }, { context })).def.steps[0]!.name).toBe("Publish");
  await expect(call(router.workflows.get, { id: wf.id, version: 9 }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("text a runner couldn't take is refused when saved", async () => {
  const { context, agent, harness } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  const long = withStep(wf.def, agent.id);
  (long.steps[0] as AgentStep).prompt = "x".repeat(100_001);
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: long }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const nul = withStep(wf.def, agent.id);
  (nul.steps[0] as AgentStep).prompt = "a\u0000b";
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: nul }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.agents.create, { name: "A", harnessId: harness.id, systemPrompt: "\uD800" }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(call(router.agents.create, { name: "A", harnessId: harness.id, systemPrompt: "x".repeat(100_001) }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("revoking a runner fails the runs waiting on it", async () => {
  const { context, agent, harness } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, agent.id) }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  // A runner a harness uses can't be revoked: move the harness off it first. The open step stays on it.
  const other = await runnerWithClis(context, "Other");
  await call(router.harnesses.update, { ...harness, runnerId: other.runnerId }, { context });
  await call(router.runners.revoke, { runnerId: harness.runnerId }, { context });
  expect((await call(router.runs.get, { runId }, { context })).run).toMatchObject({ status: "failed", error: stored("engine.fail.runnerRevoked") });
  // Nothing holds the workflow any more.
  await call(router.workflows.delete, { id: wf.id }, { context });
});

test("a run stream that falls too far behind gets a fresh snapshot, not a stream with holes", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, agent.id) }, { context });
  const { runId } = await call(router.runs.start, { workflowId: wf.id }, { context });
  const abort = new AbortController();
  const stream = await call(router.runs.stream, { runId }, { context, signal: abort.signal });
  const first = await stream.next();
  expect(first.value).toMatchObject({ type: "snapshot" });
  const { run } = first.value as Extract<RunEvent, { type: "run" }>;
  // The client doesn't read while more changes than the buffer come.
  for (let i = 0; i <= STREAM_BUFFER; i++) context.engine.events.publish(runId, { type: "run", run });
  const next = await stream.next();
  expect(next.value).toMatchObject({ type: "snapshot", run: { id: runId } });
  // Afterwards, changes flow one by one again.
  context.engine.events.publish(runId, { type: "run", run });
  expect((await stream.next()).value).toMatchObject({ type: "run" });
  abort.abort();
  await stream.return?.(undefined);
});

test("a run started while its workflow is deleted either blocks the delete or fails: never a run without its workflow", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: withStep(wf.def, agent.id) }, { context });
  const [started, deleted] = await Promise.allSettled([
    call(router.runs.start, { workflowId: wf.id }, { context }),
    call(router.workflows.delete, { id: wf.id }, { context }),
  ]);
  expect(started.status === "fulfilled" && deleted.status === "fulfilled").toBe(false);
  if (started.status === "fulfilled") {
    const got = await call(router.runs.get, { runId: started.value.runId }, { context });
    expect(got.run.workflowId).toBe(wf.id);
  }
});

/** The trigger of `def` as a schedule on `cron`, Paris time. */
function onSchedule(def: WorkflowDef, cron: string): WorkflowDef {
  const { id } = def.trigger.field;
  return { ...def, trigger: { type: "schedule", field: { id, key: "start", type: "schedule", label: "Start", cron, timezone: "Europe/Paris" } } };
}

test("update with a schedule trigger creates the schedule, back to manual deletes it", async () => {
  const { context, agent } = await setup();
  let now = new Date("2026-11-05T10:05:00+01:00");
  const ctx = { ...context, now: () => now };
  const wf = await call(router.workflows.create, { name: "Ship" }, { context: ctx });
  const manual = withStep(wf.def, agent.id);
  const daily = onSchedule(manual, "0 9 * * *");
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: daily }, { context: ctx });
  const scheduleOf = async () => (await context.db.select().from(schedules).where(eq(schedules.workflowId, wf.id)))[0];
  expect(await scheduleOf()).toMatchObject({ cron: "0 9 * * *", enabled: true, nextFireAt: new Date("2026-11-06T09:00:00+01:00"), lastCheckedAt: now });
  expect(await call(router.workflows.get, { id: wf.id }, { context: ctx })).toMatchObject({
    schedule: { enabled: true, nextFireAt: new Date("2026-11-06T09:00:00+01:00") },
    fires: [],
  });

  // A save that keeps the cron and timezone leaves the schedule as it was.
  now = new Date("2026-11-05T12:00:00+01:00");
  await call(router.workflows.update, { id: wf.id, name: "Shipped", def: daily }, { context: ctx });
  expect((await scheduleOf())!.lastCheckedAt).toEqual(new Date("2026-11-05T10:05:00+01:00"));
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: onSchedule(manual, "30 9 * * *") }, { context: ctx });
  expect(await scheduleOf()).toMatchObject({ cron: "30 9 * * *", nextFireAt: new Date("2026-11-06T09:30:00+01:00"), lastCheckedAt: now });

  // A cron that can't fire is refused, the schedule untouched.
  await expect(call(router.workflows.update, { id: wf.id, name: "Ship", def: onSchedule(manual, "0 0 9 * * *") }, { context: ctx })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Use 5 fields: minute hour day month weekday.",
  });
  expect((await scheduleOf())!.cron).toBe("30 9 * * *");

  await call(router.workflows.update, { id: wf.id, name: "Ship", def: manual }, { context: ctx });
  expect(await scheduleOf()).toBeUndefined();
  expect(await call(router.workflows.get, { id: wf.id }, { context: ctx })).toMatchObject({ schedule: null });
  await expect(call(router.workflows.setScheduleEnabled, { id: wf.id, enabled: false }, { context: ctx })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a save with enabled: false pauses the schedule, new or there already, and one without leaves it as it is", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  const def = onSchedule(withStep(wf.def, agent.id), "0 9 * * *");
  const save = (more: object) => call(router.workflows.save, { name: "Ship", def, ...more }, { context });
  expect((await save({ enabled: false })).schedule).toMatchObject({ enabled: false });
  expect((await save({ id: wf.id })).schedule).toMatchObject({ enabled: true });
  expect((await save({ id: wf.id, enabled: false })).schedule).toMatchObject({ enabled: false });
  expect((await save({ id: wf.id })).schedule).toMatchObject({ enabled: false });
});

test("another workspace's person can't pause a workflow", async () => {
  const { context, agent } = await setup();
  const wf = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: wf.id, name: "Ship", def: onSchedule(withStep(wf.def, agent.id), "0 9 * * *") }, { context });
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "foreign-org" });
  await context.db.insert(workspaces).values({ id: "foreign-ws", organizationId: "foreign-org" });
  await context.db.insert(organizationMembers).values({ organizationId: "foreign-org", userId: "user_other", role: "owner" });
  const auth = await context.auth.$context;
  await context.db.insert(account).values({
    id: "acct_other",
    accountId: "user_other",
    providerId: "credential",
    userId: "user_other",
    password: await auth.password.hash("eve's password"),
  });
  const res = await context.auth.api.signInEmail({ body: { email: "eve@example.com", password: "eve's password" }, returnHeaders: true });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const other = { ...context, headers: new Headers({ cookie }) };
  await expect(call(router.workflows.setScheduleEnabled, { id: wf.id, enabled: false }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await context.db.select().from(schedules).where(eq(schedules.workflowId, wf.id)))[0]!.enabled).toBe(true);
});

test("a Tool step's tool must be the owner's, a tool in use can't go, and start reports its issues", async () => {
  const { context } = await setup();
  const [tool] = await context.db
    .insert(tools)
    .values({
      id: "tool_gh",
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: "GitHub",
      kind: "http",
      url: "https://mcp.example.com/",
      transport: "streamable-http",
      actions: [{ name: "create_repository", description: "", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }],
    })
    .returning();
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  const base = addStep(workflow.def, { after: workflow.def.trigger.field.id }, "n_tool", "tool");
  const def = (toolId: string): WorkflowDef => ({
    ...base,
    steps: base.steps.map((s) => (s.type === "tool" ? { ...s, toolId, action: "create_repository" } : s)),
  });
  await expect(call(router.workflows.update, { id: workflow.id, name: "Ship", def: def("tool_other") }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def(tool!.id) }, { context });
  await expect(call(router.runs.start, { workflowId: workflow.id }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "“name” needs a value",
  });
  await expect(call(router.tools.delete, { id: tool!.id }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "The workflow “Ship” uses this tool.",
  });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: workflow.def }, { context });
  await call(router.tools.delete, { id: tool!.id }, { context });
});

test("a tool a run still going uses can't go, even once the workflow dropped it", async () => {
  const { context, agent } = await setup();
  await context.db.insert(tools).values({
    id: "tool_gh",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "GitHub",
    kind: "http",
    url: "https://mcp.example.com/",
    transport: "streamable-http",
    actions: [{ name: "create_repository", description: "", inputSchema: { type: "object" } }],
  });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  // An agent step first, so the run is still going when the tool step's version is replaced.
  const withAgent = withStep(workflow.def, agent.id);
  const def = addStep(withAgent, { after: "n_step" }, "n_tool", "tool");
  const tool = def.steps.find((s) => s.type === "tool")!;
  Object.assign(tool, { toolId: "tool_gh", action: "create_repository" });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def }, { context });
  await call(router.runs.start, { workflowId: workflow.id }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: withAgent }, { context });
  await expect(call(router.tools.delete, { id: "tool_gh" }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "A run of the workflow “Ship” still uses this tool.",
  });
});
