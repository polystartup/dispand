import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { CHECK_REFUSALS, STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { audit, events, type JobCheckProof, rows, runners, runs, stepRuns } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, personContext, refusing, runnerWithClis } from "../runners/test-support.ts";
import type { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import { MAX_CLAIMS } from "../jobs/proof.ts";
import { atWork } from "../workspace/at-work.ts";
import { IMPORT, ROW_WRITES } from "./done-when.ts";
import { CHECK_LOST, CHECK_NOT_IN_TRIAL, CHECK_STOPPED, RERUN_MS } from "./runner-check.ts";
import { Engine } from "./engine.ts";
import { CLOUD_SOURCE } from "./harness.ts";
import { Scheduler } from "./scheduler.ts";
import { FakeAdapter } from "./test-support.ts";

/** Reminders, and Invoices (primitive, Status as Draft/Approved); Clerk with `data`; a way to end a Job well. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const reminders = await call(router.tables.create, { name: "Reminders" }, { context });
  const invoices = await call(router.tables.create, { name: "Invoices" }, { context });
  const choices = [
    { id: "draft", label: "Draft" },
    { id: "approved", label: "Approved" },
  ];
  const status = await call(router.fields.create, { tableId: invoices.id, name: "Status", type: "single-select", choices }, { context });
  await call(router.tables.setPrimitive, { id: invoices.id, primitive: true }, { context });
  const adapter = new FakeAdapter(["runCheck"]);
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  let seq = 0;
  const trigger = (config: TriggerConfig, doneWhen?: DoneWhen) =>
    call(router.triggers.create, { agentId: clerk.id, name: "Go", instructions: "Work.", config, ...(doneWhen ? { doneWhen } : {}) }, { context });
  const start = async (triggerId: string) => (await call(router.jobs.start, { triggerId }, { context })).runId;
  const job = (runId: string) => ({ runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: clerk.id });
  // The Job's agent says it is done: what would be a success.
  const end = async (runId: string, wait = true) => {
    await engine.onHarnessEvent((await launchedStep(context.db, runId)).sessionId, { type: "result", text: "Done." }, { runnerId, seq: ++seq });
    if (wait) await vi.waitFor(async () => expect((await runOf(runId)).status).not.toBe("running"));
  };
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  // The row whose change started a Job.
  const rowOf = async (runId: string) => {
    const { eventId } = (await runOf(runId)).trigger as { eventId: string };
    return (await context.db.select({ rowId: events.rowId }).from(events).where(eq(events.id, eventId)))[0]!.rowId;
  };
  return { context, runnerId, clerk, reminders, invoices, status, scheduler, trigger, start, job, end, runOf, rowOf, adapter, harness, engine };
}

test("a Job that added no row to the table its check names is failed, with why; one that did succeeds; each keeps its own check", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  expect(go.doneWhen).toEqual({ wroteIn: s.reminders.id });

  const idle = await s.start(go.id);
  await s.end(idle);
  expect(await s.runOf(idle)).toMatchObject({ status: "failed", error: stored("engine.fail.doneWhen.noRow", { table: "Reminders" }) });
  const [failed] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, idle), eq(audit.action, "job.failed")));
  expect(failed!.details).toEqual({ reason: "result-missing" });
  // What was checked stays on the Job, passed or not.
  const wrote = (passed: boolean) => ({ kind: "wrote", tableId: s.reminders.id, passed, at: expect.any(String) });
  expect((await s.runOf(idle)).proof).toEqual([wrote(false)]);

  const busy = await s.start(go.id);
  // A row elsewhere doesn't count; one in Reminders does.
  await callPlatformTool(s.context, s.job(busy), "rows_create", { tableId: s.invoices.id, values: {} });
  await callPlatformTool(s.context, s.job(busy), "rows_create", { tableId: s.reminders.id, values: {} });
  await s.end(busy);
  expect(await s.runOf(busy)).toMatchObject({ status: "succeeded", error: null, proof: [wrote(true)] });

  // Started with the check, it keeps it when the trigger drops it; started after, it has none.
  const before = await s.start(go.id);
  expect((await call(router.triggers.update, { id: go.id, doneWhen: null }, { context: s.context })).doneWhen).toBeNull();
  const after = await s.start(go.id);
  await s.end(before);
  await s.end(after);
  expect([(await s.runOf(before)).status, (await s.runOf(after)).status]).toEqual(["failed", "succeeded"]);
  expect((await s.runOf(after)).proof).toBeNull();
});

test("a CSV import into the checked table counts once it added rows, never its dry run", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  const upload = async (text: string) =>
    (await call(router.files.upload, { tableId: s.reminders.id, file: new File([text], "r.csv", { type: "text/csv" }) }, { context: s.context })).id;
  const two = await upload("Name\nCall Ada\nCall Bob\n");
  const importing = async (attachmentId: string, dryRun: boolean) => {
    const runId = await s.start(go.id);
    const done = await callPlatformTool(s.context, s.job(runId), "rows_import_file", { tableId: s.reminders.id, attachmentId, dryRun });
    expect(done).toMatchObject({ ok: true });
    await s.end(runId);
    return (await s.runOf(runId)).status;
  };
  expect([await importing(two, true), await importing(two, false)]).toEqual(["failed", "succeeded"]);
});

test("every tool of Dispand's that writes rows is sorted: it adds or changes rows, or deletes them", async () => {
  const { ALL_TOOLS } = await import("../platform/call.ts");
  const writing = ALL_TOOLS.filter((t) => t.write && t.name.startsWith("rows_")).map((t) => t.name);
  // A new one lands here: add it to ROW_WRITES when it adds or changes rows. Field changes (a retype) aren't a row written.
  expect(writing.sort()).toEqual([...ROW_WRITES, IMPORT, "rows_delete"].sort());
});

test("a Table change's check on the row that started the Job reads the row as it is when the Job ends", async () => {
  const s = await setup();
  const approved = [{ fieldId: s.status.id, op: "is" as const, value: "Approved" }];
  await s.trigger({ kind: "primitive", tableId: s.invoices.id, operations: ["created"] }, { rowMeets: approved });
  await call(router.rows.create, { tableId: s.invoices.id, values: { [s.status.id]: "draft" } }, { context: s.context });
  const [left] = await s.scheduler.tick();
  await s.end(left!);
  expect(await s.runOf(left!)).toMatchObject({ status: "failed", error: stored("engine.fail.doneWhen.rowUnmet") });

  await call(router.rows.create, { tableId: s.invoices.id, values: { [s.status.id]: "draft" } }, { context: s.context });
  const [done] = await s.scheduler.tick();
  await callPlatformTool(s.context, s.job(done!), "rows_update", { id: await s.rowOf(done!), values: { Status: "approved" } });
  await s.end(done!);
  const ended = await s.runOf(done!);
  const [row] = await s.context.db
    .select({ version: rows.version })
    .from(rows)
    .where(eq(rows.id, await s.rowOf(done!)));
  // Checked at the row's version as the Job ended.
  expect(ended).toMatchObject({ status: "succeeded", proof: [{ kind: "row", version: row!.version, passed: true }] });
  expect((await s.runOf(left!)).proof).toMatchObject([{ kind: "row", passed: false }]);

  await call(router.rows.create, { tableId: s.invoices.id, values: { [s.status.id]: "approved" } }, { context: s.context });
  const [gone] = (await s.scheduler.tick()).filter((id) => id !== done);
  await call(router.rows.delete, { ids: [await s.rowOf(gone!)] }, { context: s.context });
  await s.end(gone!);
  expect(await s.runOf(gone!)).toMatchObject({
    status: "failed",
    error: stored("engine.fail.doneWhen.rowGone"),
    proof: [{ kind: "row", version: null, passed: false }],
  });
});

test("a check that no longer reads (its table deleted) fails no Job and shows on the trigger; one that can't apply is refused", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  expect(go.doneWhenProblem).toBeNull();
  const weekly = await s.trigger({ kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }, { wroteIn: s.reminders.id });
  await call(router.tables.delete, { id: s.reminders.id }, { context: s.context });
  const runId = await s.start(go.id);
  await s.end(runId);
  // Skipped, so nothing was checked.
  expect(await s.runOf(runId)).toMatchObject({ status: "succeeded", proof: null });
  const now = await call(router.triggers.get, { id: go.id }, { context: s.context });
  expect(now.doneWhenProblem).toBe(stored("triggers.doneWhen.tableGone"));
  // Saving the sheet as it is (its config sent again) keeps the broken check rather than refusing the save.
  const renamed = await call(router.triggers.update, { id: go.id, name: "Go again", config: go.config }, { context: s.context });
  expect(renamed).toMatchObject({ name: "Go again", doneWhen: { wroteIn: s.reminders.id } });
  // Nor does a new time for a schedule whose check it keeps, sent again as it was or not.
  const later = { kind: "schedule" as const, cron: "0 10 * * 1", timezone: "UTC" };
  for (const doneWhen of [undefined, { wroteIn: s.reminders.id }])
    expect(await call(router.triggers.update, { id: weekly.id, config: later, doneWhen }, { context: s.context })).toMatchObject({ config: later });

  const refused = (config: Parameters<typeof s.trigger>[0], doneWhen: DoneWhen) => expect(s.trigger(config, doneWhen)).rejects.toMatchObject;
  const rowMeets = [{ fieldId: s.status.id, op: "not-empty" as const }];
  await refused({ kind: "manual", placement: "chat" }, { wroteIn: s.invoices.id })({ data: { key: "triggers.invalid.doneWhenChat" } });
  await refused({ kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }, { rowMeets })({ data: { key: "triggers.invalid.doneWhenRow" } });
  await refused({ kind: "primitive", tableId: s.invoices.id, operations: ["deleted"] }, { rowMeets })({ data: { key: "triggers.invalid.doneWhenRow" } });
  await expect(s.trigger({ kind: "manual", placement: "button" }, {})).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const reader = await call(router.agents.create, { name: "Reader", harnessId: s.clerk.harnessId, systemPrompt: "", bundles: [] }, { context: s.context });
  await expect(
    call(
      router.triggers.create,
      { agentId: reader.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" }, doneWhen: { wroteIn: s.invoices.id } },
      { context: s.context },
    ),
  ).rejects.toMatchObject({ data: { key: "triggers.invalid.doneWhenTable" } });
});

test("an agent's reports are kept on its Job as claims, after none of its checks, never counted, at most MAX_CLAIMS, and never once it ended", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  const runId = await s.start(go.id);
  const report = (text: string) => callPlatformTool(s.context, s.job(runId), "report_proof", { text });
  expect(await report("Added the reminder for Acme.")).toMatchObject({ ok: true });
  for (let i = 1; i < MAX_CLAIMS; i++) await report(`Check ${i}`);
  expect(await report("One too many")).toMatchObject({ ok: false });
  await s.end(runId);
  const ended = await s.runOf(runId);
  // A claim fails the check all the same: it says it wrote, but it didn't.
  expect(ended.status).toBe("failed");
  expect(ended.proof!.map((p) => p.kind)).toEqual([...Array(MAX_CLAIMS).fill("claim"), "wrote"]);
  expect(ended.proof![0]).toEqual({ kind: "claim", text: "Added the reminder for Acme.", at: expect.any(String) });
  expect(await report("Late")).toMatchObject({ ok: false });
  // Its Audit row names the tool, never its words.
  const [row] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, runId), eq(audit.action, "platform.call"), eq(audit.result, "ok")));
  expect(row!.details).toEqual({ tool: "report_proof" });
});

const passes = { command: "pnpm test", repository: "https://github.com/acme/shop", branch: "fix/login", minutes: 20 };

test("a Job whose trigger asks for a check is checked by its runner on the branch's pushed commit, then ends as the check says", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { passes });
  expect(go.doneWhen).toEqual({ passes });

  const good = await s.start(go.id);
  const { runnerId } = await launchedStep(s.context.db, good);
  await s.end(good);
  expect(s.adapter.checks).toEqual([[runnerId, { type: "check.run", requestId: expect.any(String), ...passes, timeoutMs: 20 * 60_000 }]]);
  expect(await s.runOf(good)).toMatchObject({
    status: "succeeded",
    proof: [{ kind: "check", runnerId, repository: passes.repository, branch: passes.branch, sha: "a".repeat(40), passed: true, exitCode: 0, output: "ok" }],
  });
  // Its last Audit row says how its check ended, and on which runner: never its words.
  const ended = async (runId: string) =>
    (
      await s.context.db
        .select()
        .from(audit)
        .where(and(eq(audit.jobId, runId), inArray(audit.action, ["job.finished", "job.failed"])))
    )[0]?.details;
  expect(await ended(good)).toEqual({ check: "passed", runnerId });

  // A failure, a time limit and a check that couldn't run each fail the Job, with why.
  const failing = [
    [{ sha: "b".repeat(40), exitCode: 1, output: "1 failed", durationMs: 9 }, stored("engine.fail.doneWhen.checkFailed", { sha: "bbbbbbb", code: 1 })],
    [{ sha: "c".repeat(40), timedOut: true, durationMs: 9 }, stored("engine.fail.doneWhen.checkTimedOut", { minutes: 20, sha: "ccccccc" })],
    [{ error: CHECK_REFUSALS.branch, durationMs: 0 }, stored("engine.fail.doneWhen.checkCouldntRun", { reason: CHECK_REFUSALS.branch })],
    // A runner's own words are kept as none of its refusals: they would outlive the content period.
    [{ error: "secret words of the runner's", durationMs: 0 }, stored("engine.fail.doneWhen.checkCouldntRun", { reason: CHECK_REFUSALS.notStarted })],
  ] as const;
  for (const [reply, error] of failing) {
    s.adapter.checkReply = async () => reply;
    const runId = await s.start(go.id);
    await s.end(runId);
    expect(await s.runOf(runId)).toMatchObject({ status: "failed", error, proof: [{ kind: "check", at: expect.any(String) }] });
  }

  // No answer from the runner: nobody's failure, and the Job is told so.
  s.adapter.online = false;
  const lost = await s.start(go.id);
  s.adapter.online = true;
  await launchedStep(s.context.db, lost);
  s.adapter.online = false;
  await s.end(lost);
  expect(await s.runOf(lost)).toMatchObject({ status: "failed", error: stored("engine.fail.doneWhen.checkCouldntRun", { reason: CHECK_LOST }) });

  // Stopped while it checks: its check ends with it, and the runner's late reply changes nothing.
  s.adapter.online = true;
  let reply!: () => void;
  s.adapter.checkReply = () => new Promise((resolve) => (reply = () => resolve({ sha: "a".repeat(40), exitCode: 0, durationMs: 1 })));
  const stopped = await s.start(go.id);
  await s.end(stopped, false);
  await vi.waitFor(async () => expect((await s.runOf(stopped)).proof).toMatchObject([{ kind: "check", at: null }]));
  await s.engine.stopRun(stopped);
  reply();
  await vi.waitFor(async () =>
    expect(await s.runOf(stopped)).toMatchObject({ status: "failed", proof: [{ kind: "check", error: CHECK_STOPPED, passed: null }] }),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect((await s.runOf(stopped)).proof).toMatchObject([{ error: CHECK_STOPPED, sha: null }]);
  expect(await ended(stopped)).toMatchObject({ reason: "stopped", check: "stopped", runnerId });
});

test("a Job whose last step ran in a cloud session has no runner for its check, and fails as not run", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { passes });
  const runId = await s.start(go.id);
  const { sessionId } = await launchedStep(s.context.db, runId);
  await s.context.db.update(stepRuns).set({ runnerId: CLOUD_SOURCE }).where(eq(stepRuns.runId, runId));
  await s.engine.onHarnessEvent(sessionId, { type: "result", text: "Done." }, { runnerId: CLOUD_SOURCE, seq: 1 });
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).not.toBe("running"));
  expect(s.adapter.checks).toEqual([]);
  expect(await s.runOf(runId)).toMatchObject({
    status: "failed",
    proof: [{ kind: "check", runnerId: null, error: expect.stringMatching(/ran on no runner/) }],
  });
});

test("a check its runner's drain cut runs again once the runner is back, as no try: the Job ends as the new one says", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { passes });
  let first = true;
  s.adapter.checkReply = async () => {
    if (!first) return { sha: "a".repeat(40), exitCode: 0, output: "ok", durationMs: 1 };
    first = false;
    return { error: CHECK_REFUSALS.stopping, durationMs: 0 };
  };
  const runId = await s.start(go.id);
  await s.end(runId, false);
  await vi.waitFor(async () => expect((await s.runOf(runId)).proof).toMatchObject([{ kind: "check", error: CHECK_REFUSALS.stopping }]));
  expect((await s.runOf(runId)).status).toBe("running");
  // Its runner had time to come back (a restart's recovery looks again too).
  const [cut] = (await s.runOf(runId)).proof as JobCheckProof[];
  await s.context.db
    .update(runs)
    .set({ proof: [{ ...cut!, at: new Date(Date.now() - RERUN_MS - 1000).toISOString() }] })
    .where(eq(runs.id, runId));
  await s.engine.recover();
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).toBe("succeeded"));
  expect((await s.runOf(runId)).proof).toMatchObject([{ error: CHECK_REFUSALS.stopping }, { passed: true, exitCode: 0 }]);
  expect(s.adapter.checks).toHaveLength(2);
});

test("a Job whose organization the install refuses starts no check until the refusal ends", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { passes });
  const runId = await s.start(go.id);
  const lift = refusing(s.context.db, s.context.organizationId, { key: "organization.refused", link: "/elsewhere" });
  await s.end(runId, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(s.adapter.checks).toEqual([]);
  expect(await s.runOf(runId)).toMatchObject({ status: "running", proof: null });
  lift();
  await s.engine.recover();
  await vi.waitFor(async () => expect((await s.runOf(runId)).status).toBe("succeeded"));
  expect(s.adapter.checks).toHaveLength(1);
});

test("a Job whose runner may still run its check is at work for a hold, stopped or not; one its runner answered isn't", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { passes });
  const working = async () => (await atWork(s.context.db, s.context.workspaceId, new Date())).flatMap((w) => (w.kind === "job" ? [w.runId] : []));
  let reply!: () => void;
  s.adapter.checkReply = () => new Promise((resolve) => (reply = () => resolve({ sha: "a".repeat(40), exitCode: 0, durationMs: 1 })));
  const checking = await s.start(go.id);
  await s.end(checking, false);
  await vi.waitFor(async () => expect((await s.runOf(checking)).proof).toMatchObject([{ kind: "check", at: null }]));
  expect(await working()).toContain(checking);
  // Stopped, its check ends here; the runner may run it on to its time limit.
  await s.engine.stopRun(checking);
  expect(await working()).toContain(checking);
  reply();
  s.adapter.checkReply = async () => ({ sha: "a".repeat(40), exitCode: 0, durationMs: 1 });
  const answered = await s.start(go.id);
  await s.end(answered);
  expect(await working()).not.toContain(answered);
});

test("a trial of a trigger runs no check: nobody started a Job to run the branch's code, and it fails as not run", async () => {
  const s = await setup();
  // A trial runs steered: on a runner that starts steered sessions.
  await s.context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, s.runnerId));
  const weekly = await s.trigger({ kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" }, { passes });
  const tried = await s.engine.startFromInput(weekly.id, s.context.ownerId, { kind: "schedule", scheduledFor: new Date().toISOString() }, { trial: true });
  await s.end(tried);
  expect(s.adapter.checks).toEqual([]);
  expect(await s.runOf(tried)).toMatchObject({
    status: "failed",
    error: stored("engine.fail.doneWhen.checkCouldntRun", { reason: CHECK_NOT_IN_TRIAL }),
    proof: [{ kind: "check", runnerId: null, sha: null, passed: null, error: CHECK_NOT_IN_TRIAL }],
  });
});

test("a check command is a manager's, for an agent on a runner: never one a member or a Job sets", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  const runId = await s.start(go.id);
  const asJob = { ...s.context, job: s.job(runId) };
  await expect(call(router.triggers.update, { id: go.id, doneWhen: { wroteIn: s.reminders.id, passes } }, { context: asJob })).rejects.toMatchObject({
    data: { key: "triggers.invalid.doneWhenByJob" },
  });
  // A member may make a trigger, but not one whose check runs a command: that is a manager's, as a harness's permissions are.
  const member = await personContext(s.context, "pat", "member");
  const button0 = { kind: "manual" as const, placement: "button" as const };
  await expect(
    call(router.triggers.create, { agentId: s.clerk.id, name: "Mine", instructions: "Work.", config: button0, doneWhen: { passes } }, { context: member }),
  ).rejects.toMatchObject({ data: { key: "triggers.invalid.doneWhenByJob" } });
  // An agent on Dispand's cloud has no runner to check on.
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "" },
    { context: s.context },
  );
  const remote = await call(router.agents.create, { name: "Remote", harnessId: cloud.id, systemPrompt: "", bundles: [] }, { context: s.context });
  const button = { kind: "manual" as const, placement: "button" as const };
  await expect(
    call(router.triggers.create, { agentId: remote.id, name: "Go", instructions: "", config: button, doneWhen: { passes } }, { context: s.context }),
  ).rejects.toMatchObject({ data: { key: "triggers.invalid.doneWhenRunner" } });
  // A manager sets it; a Job keeping it as it is may still save the trigger.
  await call(router.triggers.update, { id: go.id, doneWhen: { wroteIn: s.reminders.id, passes } }, { context: s.context });
  expect(await call(router.triggers.update, { id: go.id, name: "Go on" }, { context: asJob })).toMatchObject({ name: "Go on", doneWhen: { passes } });
});
