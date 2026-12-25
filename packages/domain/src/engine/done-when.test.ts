import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, events, runs } from "../db/schema.ts";
import { stored } from "../messages/index.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import type { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import { IMPORT, ROW_WRITES } from "./done-when.ts";
import { Engine } from "./engine.ts";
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
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  let seq = 0;
  const trigger = (config: TriggerConfig, doneWhen?: DoneWhen) =>
    call(router.triggers.create, { agentId: clerk.id, name: "Go", instructions: "Work.", config, ...(doneWhen ? { doneWhen } : {}) }, { context });
  const start = async (triggerId: string) => (await call(router.jobs.start, { triggerId }, { context })).runId;
  const job = (runId: string) => ({ runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: clerk.id });
  // The Job's agent says it is done: what would be a success.
  const end = async (runId: string) => {
    await engine.onHarnessEvent((await launchedStep(context.db, runId)).sessionId, { type: "result", text: "Done." }, { runnerId, seq: ++seq });
    await vi.waitFor(async () => expect((await runOf(runId)).status).not.toBe("running"));
  };
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  // The row whose change started a Job.
  const rowOf = async (runId: string) => {
    const { eventId } = (await runOf(runId)).trigger as { eventId: string };
    return (await context.db.select({ rowId: events.rowId }).from(events).where(eq(events.id, eventId)))[0]!.rowId;
  };
  return { context, clerk, reminders, invoices, status, scheduler, trigger, start, job, end, runOf, rowOf };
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

  const busy = await s.start(go.id);
  // A row elsewhere doesn't count; one in Reminders does.
  await callPlatformTool(s.context, s.job(busy), "rows_create", { tableId: s.invoices.id, values: {} });
  await callPlatformTool(s.context, s.job(busy), "rows_create", { tableId: s.reminders.id, values: {} });
  await s.end(busy);
  expect(await s.runOf(busy)).toMatchObject({ status: "succeeded", error: null });

  // Started with the check, it keeps it when the trigger drops it; started after, it has none.
  const before = await s.start(go.id);
  expect((await call(router.triggers.update, { id: go.id, doneWhen: null }, { context: s.context })).doneWhen).toBeNull();
  const after = await s.start(go.id);
  await s.end(before);
  await s.end(after);
  expect([(await s.runOf(before)).status, (await s.runOf(after)).status]).toEqual(["failed", "succeeded"]);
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
  expect((await s.runOf(done!)).status).toBe("succeeded");

  await call(router.rows.create, { tableId: s.invoices.id, values: { [s.status.id]: "approved" } }, { context: s.context });
  const [gone] = (await s.scheduler.tick()).filter((id) => id !== done);
  await call(router.rows.delete, { ids: [await s.rowOf(gone!)] }, { context: s.context });
  await s.end(gone!);
  expect(await s.runOf(gone!)).toMatchObject({ status: "failed", error: stored("engine.fail.doneWhen.rowGone") });
});

test("a check that no longer reads (its table deleted) fails no Job and shows on the trigger; one that can't apply is refused", async () => {
  const s = await setup();
  const go = await s.trigger({ kind: "manual", placement: "button" }, { wroteIn: s.reminders.id });
  expect(go.doneWhenProblem).toBeNull();
  const weekly = await s.trigger({ kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }, { wroteIn: s.reminders.id });
  await call(router.tables.delete, { id: s.reminders.id }, { context: s.context });
  const runId = await s.start(go.id);
  await s.end(runId);
  expect((await s.runOf(runId)).status).toBe("succeeded");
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
