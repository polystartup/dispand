import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, audit, roots, runs, triggers } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { STOPPED } from "../engine/errors.ts";
import { hourRoom, startOf } from "../engine/kept-input.ts";
import { router } from "../rpc/router.ts";
import { ownActor } from "../runners/grants.ts";
import { keptOf } from "./rerun.ts";
import { harnessIn, ownerContext, personContext, recordingHub } from "../runners/test-support.ts";

/** Clerk, an agent with a button and a poll trigger, and the people around it: Ana and Bo members, Mia a manager. */
async function setup() {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const ana = await personContext(owner, "ana", "member");
  const bo = await personContext(owner, "bo", "member");
  const mia = await personContext(owner, "mia", "manager");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "" }, { context: owner });
  const button = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context: owner },
  );
  const runOf = async (runId: string) => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  const fail = (runId: string, error = "boom") => db.update(runs).set({ status: "failed", error, finishedAt: new Date() }).where(eq(runs.id, runId));
  const rerun = (runId: string, as: typeof ana) => call(router.jobs.rerun, { runId }, { context: as });
  return { owner, ana, bo, mia, db, engine, clerk, button, runOf, fail, rerun };
}

test("its person runs a failed button Job again: one new Job, the failure seen to, and one Audit row naming both", async () => {
  const s = await setup();
  const { runId: failed } = await call(router.jobs.start, { triggerId: s.button.id, timezone: "Europe/Paris" }, { context: s.ana });
  await s.fail(failed);
  const { runId } = await s.rerun(failed, s.ana);
  expect(await s.runOf(runId)).toMatchObject({
    ownerId: s.ana.ownerId,
    triggerId: s.button.id,
    rerunOf: failed,
    cause: { kind: "user", depth: 0 },
    trigger: { type: "manual", timezone: "Europe/Paris" },
  });
  expect((await s.runOf(runId)).trigger).not.toHaveProperty("byOther");
  expect(await ownActor(s.db, await s.runOf(runId), "claude-code")).toBe(s.ana.ownerId);
  expect((await s.runOf(runId)).rootId).not.toBe((await s.runOf(failed)).rootId);
  expect(await s.runOf(failed)).toMatchObject({ status: "failed", failureAcknowledgedBy: s.ana.ownerId });
  const [row] = await s.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.rerun"), eq(audit.jobId, runId)));
  expect(row).toMatchObject({ ownerId: s.ana.ownerId, details: { triggerId: s.button.id, rerunOfJobId: failed } });
  await expect(s.rerun(failed, s.ana)).rejects.toMatchObject({ data: { key: "jobs.rerunDone" } });
});

test("a manager runs a member's failed Job again as theirs, on the workspace's credential; another member may not", async () => {
  const s = await setup();
  const { runId: failed } = await call(router.jobs.start, { triggerId: s.button.id }, { context: s.ana });
  await s.fail(failed);
  await expect(s.rerun(failed, s.bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { runId } = await s.rerun(failed, s.mia);
  expect(await s.runOf(runId)).toMatchObject({ ownerId: s.ana.ownerId, rerunOf: failed, trigger: { type: "manual", byOther: true } });
  expect(await ownActor(s.db, await s.runOf(runId), "claude-code")).toBeNull();
  // Nor a consult it asks: its chain isn't all hers, its first Job pressed by someone else.
  const consult = { ...(await s.runOf(runId)), trigger: { type: "consult" as const, questionId: "question_q", outputs: {} } };
  expect(await ownActor(s.db, { ...consult, cause: { kind: "consult", questionId: "question_q", jobId: runId, depth: 1 } }, "claude-code")).toBeNull();
  expect(await s.runOf(failed)).toMatchObject({ failureAcknowledgedBy: s.mia.ownerId });
});

test("a Job that didn't fail by itself, or whose trigger is off, changed or gone, or whose input was removed, can't run again", async () => {
  const s = await setup();
  const start = async () => (await call(router.jobs.start, { triggerId: s.button.id }, { context: s.ana })).runId;
  const refused = (key: string) => ({ data: { key } });
  const running = await start();
  await expect(s.rerun(running, s.ana)).rejects.toMatchObject(refused("jobs.rerunNotFailed"));
  const stopped = await start();
  await s.fail(stopped, STOPPED);
  await expect(s.rerun(stopped, s.ana)).rejects.toMatchObject(refused("jobs.rerunNotFailed"));
  const removed = await start();
  await s.fail(removed);
  await s.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, removed));
  await expect(s.rerun(removed, s.ana)).rejects.toMatchObject(refused("jobs.rerunRemoved"));
  const failed = await start();
  await s.fail(failed);
  await s.db.update(triggers).set({ enabled: false }).where(eq(triggers.id, s.button.id));
  await expect(s.rerun(failed, s.ana)).rejects.toMatchObject(refused("jobs.rerunOff"));
  await s.db
    .update(triggers)
    .set({ enabled: true, config: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" } })
    .where(eq(triggers.id, s.button.id));
  await expect(s.rerun(failed, s.ana)).rejects.toMatchObject(refused("jobs.rerunChanged"));
  await s.db.delete(triggers).where(eq(triggers.id, s.button.id));
  await expect(s.rerun(failed, s.ana)).rejects.toMatchObject(refused("jobs.rerunGone"));
});

test("a failed Job whose chain waits at a checkpoint, or was declined there, can't run again: a new root would skip it", async () => {
  const s = await setup();
  const { runId: failed } = await call(router.jobs.start, { triggerId: s.button.id }, { context: s.ana });
  await s.fail(failed);
  const rootId = (await s.runOf(failed)).rootId!;
  for (const state of ["paused", "stopped"] as const) {
    await s.db.update(roots).set({ state }).where(eq(roots.id, rootId));
    await expect(s.rerun(failed, s.ana)).rejects.toMatchObject({ data: { key: "jobs.rerunCheckpoint" } });
  }
  await s.db.update(roots).set({ state: "going" }).where(eq(roots.id, rootId));
  expect((await s.rerun(failed, s.ana)).runId).toBeTruthy();
});

test("a webhook Job runs again on the delivery it was given, and counts toward its trigger's Jobs per hour", async () => {
  const s = await setup();
  const hook = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Hook", instructions: "Read it.", config: { kind: "webhook" } },
    { context: s.owner },
  );
  await s.db.update(triggers).set({ rateCap: 1 }).where(eq(triggers.id, hook.id));
  const outputs = { delivery_id: "d1", content_type: "application/json", body: "{}" };
  const failed = await s.engine.startFromInput(hook.id, s.owner.ownerId, { kind: "webhook", itemId: "d1", outputs }, { trial: false });
  await s.fail(failed);
  const [row] = await s.db.select().from(triggers).where(eq(triggers.id, hook.id));
  expect(await hourRoom(s.db, row!, new Date())).toBe(1);
  const { runId } = await s.rerun(failed, s.owner);
  expect(await s.runOf(runId)).toMatchObject({ cause: { kind: "webhook", itemId: "d1" }, trigger: { type: "webhook", itemId: "d1", outputs } });
  expect(await hourRoom(s.db, row!, new Date())).toBe(0);
  await s.fail(runId);
  await expect(s.rerun(runId, s.owner)).rejects.toMatchObject({ data: { key: "jobs.rerunNoRoom" } });
});

test("a table change's input starts an event Job, and a trial of it too", () => {
  const trigger = { id: "trigger_t", config: { kind: "primitive" as const, tableId: "table_t", operations: ["created" as const] } };
  const input = { kind: "event" as const, eventId: "event_e", outputs: { row_id: "row_r" } };
  expect(startOf(trigger, input, false, true)).toEqual({
    cause: { kind: "event", eventId: "event_e", depth: 0 },
    firing: { type: "event", eventId: "event_e", outputs: { row_id: "row_r" }, byOther: true },
  });
  expect(startOf(trigger, input, true)).toEqual({
    cause: { kind: "event", eventId: "event_e", depth: 0 },
    firing: { type: "event", eventId: "event_e", outputs: { row_id: "row_r" }, trial: true },
  });
});

test("a table change's Job doesn't run again once its agent may no longer read that table", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Leads" }, { context: s.owner });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: s.owner });
  await s.db
    .update(agents)
    .set({ bundles: ["data"] })
    .where(eq(agents.id, s.clerk.id));
  const watch = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "New lead", instructions: "Look.", config: { kind: "primitive", tableId: table.id, operations: ["created"] } },
    { context: s.owner },
  );
  const input = { kind: "event" as const, eventId: "event_e", outputs: { operation: "created", table_id: table.id, row_id: "row_r" } };
  const failed = await s.engine.startFromInput(watch.id, s.owner.ownerId, input, { trial: false });
  await s.fail(failed);
  await s.db.update(agents).set({ bundles: [] }).where(eq(agents.id, s.clerk.id));
  await expect(s.rerun(failed, s.owner)).rejects.toMatchObject({ data: { key: "jobs.rerunAccess" } });
  await s.db
    .update(agents)
    .set({ bundles: ["data"] })
    .where(eq(agents.id, s.clerk.id));
  const { runId } = await s.rerun(failed, s.owner);
  expect(await s.runOf(runId)).toMatchObject({ cause: { kind: "event", eventId: "event_e", depth: 0 }, trigger: { type: "event", outputs: input.outputs } });
});

test("a Job keeps the input its trigger's firing gave it: none for a trial, a chat, a consult or a Job started another way", () => {
  const run = (trigger: object, cause: object | null = null, chat = false) =>
    ({ trigger, cause, def: chat ? { trigger: { field: { type: "chat" } } } : null }) as unknown as Parameters<typeof keptOf>[0];
  expect(keptOf(run({ type: "schedule", scheduledFor: "2026-12-23T08:00:00.000Z" }))).toEqual({ kind: "schedule", scheduledFor: "2026-12-23T08:00:00.000Z" });
  expect(keptOf(run({ type: "poll", itemId: "i1", outputs: { item: "{}" } }))).toEqual({ kind: "poll", itemId: "i1", content: "{}" });
  expect(keptOf(run({ type: "poll", itemId: "i1", outputs: {} }))).toEqual({ kind: "poll", itemId: "i1", content: "" });
  expect(keptOf(run({ type: "manual" }, { kind: "user", depth: 0 }))).toEqual({ kind: "button" });
  expect(keptOf(run({ type: "manual" }, { kind: "schedule", depth: 0 }))).toBeNull();
  expect(keptOf(run({ type: "schedule", scheduledFor: "x", trial: true }))).toBeNull();
  expect(keptOf(run({ type: "manual" }, { kind: "user", depth: 0 }, true))).toBeNull();
  expect(keptOf(run({ type: "consult", questionId: "q", outputs: {} }))).toBeNull();
});

test("a schedule's Job runs again on the time it was due, but not while another of its Jobs runs, one at a time", async () => {
  const s = await setup();
  const weekly = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Weekly", instructions: "Sum up.", config: { kind: "schedule", cron: "0 8 * * 1", timezone: "Europe/Paris" } },
    { context: s.owner },
  );
  await s.db.update(triggers).set({ concurrency: "one-at-a-time" }).where(eq(triggers.id, weekly.id));
  const due = (scheduledFor: string) => s.engine.startFromInput(weekly.id, s.owner.ownerId, { kind: "schedule", scheduledFor }, { trial: false });
  const failed = await due("2026-12-21T07:00:00.000Z");
  await s.fail(failed);
  const open = await due("2026-12-28T07:00:00.000Z");
  await s.db.update(runs).set({ status: "running" }).where(eq(runs.id, open));
  await expect(s.rerun(failed, s.owner)).rejects.toMatchObject({ data: { key: "jobs.rerunNoRoom" } });
  await s.fail(open);
  const { runId } = await s.rerun(failed, s.owner);
  expect(await s.runOf(runId)).toMatchObject({ rerunOf: failed, trigger: { type: "schedule", scheduledFor: "2026-12-21T07:00:00.000Z" } });
});

test("each Job's page links to the other for whoever may open it, and offers Run again only while it can", async () => {
  const s = await setup();
  const { runId: failed } = await call(router.jobs.start, { triggerId: s.button.id }, { context: s.ana });
  await s.fail(failed);
  const access = (runId: string, as: typeof s.ana) => call(router.runs.access, { runId }, { context: as });
  expect((await access(failed, s.ana)).rerun).toEqual({ of: null, by: null, can: true });
  expect((await access(failed, s.mia)).rerun).toEqual({ of: null, by: null, can: true });
  expect((await access(failed, s.bo)).rerun).toEqual({ of: null, by: null, can: false });
  const { runId } = await s.rerun(failed, s.ana);
  expect((await access(failed, s.ana)).rerun).toEqual({ of: null, by: runId, can: false });
  expect((await access(runId, s.bo)).rerun).toEqual({ of: failed, by: null, can: false });
});

test("the Inbox offers Run again on an item of one failure that can run again, and it leaves the Inbox once run", async () => {
  const s = await setup();
  const chat = await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Ask", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context: s.owner },
  );
  const { runId: talk } = await call(router.jobs.start, { triggerId: chat.id }, { context: s.ana });
  await s.fail(talk);
  const { runId: failed } = await call(router.jobs.start, { triggerId: s.button.id }, { context: s.ana });
  await s.fail(failed);
  const items = async () => Object.fromEntries((await call(router.runs.failures, {}, { context: s.ana })).map((f) => [f.id, f.canRerun]));
  expect(await items()).toEqual({ [talk]: false, [failed]: true });
  await s.rerun(failed, s.ana);
  expect(await items()).toEqual({ [talk]: false });
});
