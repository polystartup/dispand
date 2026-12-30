import { call } from "@orpc/server";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, eventFires, events, harnesses, roots, runLimits, runs, tables, triggers, workspaces } from "../db/schema.ts";
import { forced, settled, waitingSessions } from "../db/test-support.ts";
import { writeRow } from "../data/rows.ts";
import { checked } from "../access/test-support.ts";
import { callPlatformTool } from "../platform/call.ts";
import { tableScope } from "../platform/rights.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext, personContext, inDataBlock } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { JOB, type TriggerConfig } from "../triggers/model.ts";
import { Engine } from "./engine.ts";
import { newRoot } from "./roots.ts";
import { lostScope } from "./job-reads.ts";
import { markManagersOnly } from "./managers-mark.ts";
import { FakeAdapter } from "./test-support.ts";
import { Scheduler } from "./scheduler.ts";
import { stored } from "../messages/index.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

/** Clients (primitive: Name, City), an agent with `data` on it, a scheduler on a clock the test moves. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = (name: string) => call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const clerk = await agent("Clerk");
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  const name = (await call(router.tables.get, { id: clients.id }, { context })).fields[0]!;
  const city = await call(router.fields.create, { tableId: clients.id, name: "City", type: "text" }, { context });
  await call(router.tables.setPrimitive, { id: clients.id, primitive: true }, { context });
  let now = new Date("2026-11-12T09:00:00Z");
  const time = { now: () => now, add: (ms: number) => (now = new Date(now.getTime() + ms)) };
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine, { now: time.now });
  const watch = (
    agentId: string,
    config: Partial<Extract<TriggerConfig, { kind: "primitive" }>> = {},
    extra: { rateCap?: number; concurrency?: "parallel" | "one-at-a-time" } = {},
  ) =>
    call(
      router.triggers.create,
      {
        agentId,
        name: "On change",
        instructions: "Look at the change.",
        ...extra,
        config: { kind: "primitive", tableId: clients.id, operations: ["updated"], ...config },
      },
      { context },
    );
  const create = (values: Record<string, string>) => call(router.rows.create, { tableId: clients.id, values }, { context });
  const update = (id: string, values: Record<string, string>) => call(router.rows.update, { id, values }, { context });
  const jobsOf = (triggerId: string) => context.db.select().from(runs).where(eq(runs.triggerId, triggerId)).orderBy(asc(runs.createdAt));
  const firesOf = (triggerId: string) => context.db.select().from(eventFires).where(eq(eventFires.triggerId, triggerId)).orderBy(asc(eventFires.createdAt));
  // The rows' writes not yet matched (the Jobs they start are `job` events of their own).
  const unprocessed = () =>
    context.db
      .select()
      .from(events)
      .where(and(isNull(events.processedAt), ne(events.tableId, JOB)));
  return { context, agent, clerk, clients, name, city, time, adapter, engine, scheduler, watch, create, update, jobsOf, firesOf, unprocessed };
}

test("editing a row fires a Job whose prompt holds the change, and the Job reads the row through its tools", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  // Only updates are watched: the creation is processed with no Job.
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(ada.id, { [s.city.id]: "Paris" });
  const [runId] = await s.scheduler.tick();
  expect(runId).toBeDefined();
  expect(await s.unprocessed()).toEqual([]);
  const prompt = s.adapter.starts[0]!.start.prompt;
  expect(prompt).toContain("Look at the change.");
  expect(prompt).toContain("- Operation: updated");
  expect(prompt).toContain(`- Row: ${ada.id}`);
  expect(prompt).toContain(`- Changed fields: ["${s.city.id}"]`);
  // A row's values are whoever wrote it: in data blocks.
  expect(prompt).toMatch(new RegExp(`- Values before: ${inDataBlock(`{"${s.city.id}":null}`).source}`));
  expect(prompt).toMatch(new RegExp(`- Values after: ${inDataBlock(`{"${s.city.id}":"Paris"}`).source}`));
  const [job] = await s.jobsOf(trigger.id);
  expect(job!.cause).toMatchObject({ kind: "event", depth: 0 });
  const read = await callPlatformTool(
    s.context,
    { runId: runId!, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id },
    "rows_get",
    { id: ada.id },
  );
  expect(read).toMatchObject({ ok: true, output: { values: { [s.name.id]: "Ada", [s.city.id]: "Paris" } } });
  expect((await s.firesOf(trigger.id)).map((f) => [f.status, f.runId])).toEqual([["started", runId]]);
});

test("a trigger fires for its operations and, on an update, its fields only", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["updated", "deleted"], fields: [s.city.id] });
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.name.id]: "Ada L." });
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(ada.id, { [s.city.id]: "London" });
  await call(router.rows.delete, { ids: [ada.id] }, { context: s.context });
  expect(await s.scheduler.tick()).toHaveLength(2);
  expect(await s.firesOf(trigger.id)).toHaveLength(2);
  expect(await s.unprocessed()).toEqual([]);
});

test("two schedulers claiming at once make each event's Job once", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  const other = new Scheduler(s.context.db, s.engine, { now: s.time.now });
  const [a, b] = await Promise.all([s.scheduler.tick(), other.tick()]);
  expect([...a, ...b]).toHaveLength(1);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
});

test("a Job's write never fires its own agent's trigger; another agent's is the next link of the chain", async () => {
  const s = await setup();
  const own = await s.watch(s.clerk.id);
  const auditor = await s.agent("Auditor");
  const theirs = await s.watch(auditor.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  await s.scheduler.tick();
  const [first] = await s.jobsOf(own.id);
  const [seen] = await s.jobsOf(theirs.id);
  // The Clerk's Job writes the row: the Auditor's trigger fires, the Clerk's doesn't.
  await callPlatformTool(s.context, { runId: first!.id, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id }, "rows_update", {
    id: ada.id,
    values: { [s.city.id]: "Rome" },
  });
  await s.scheduler.tick();
  expect((await s.firesOf(own.id)).map((f) => f.status)).toEqual(["started", "skipped-same-agent"]);
  const audits = await s.jobsOf(theirs.id);
  expect(audits).toHaveLength(2);
  expect(audits[1]!.cause).toMatchObject({ kind: "event", jobId: first!.id, rootJobId: first!.id, depth: 1 });
  expect(seen!.cause).toMatchObject({ depth: 0 });
});

test("a table lists every agent's triggers that watch it, with the Job each last started; none other", async () => {
  const s = await setup();
  const own = await s.watch(s.clerk.id);
  const auditor = await s.agent("Auditor");
  const theirs = await s.watch(auditor.id, { operations: ["created"] });
  // A button of the same agent, and a change of another table, start nothing when a client changes.
  await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const other = await call(router.tables.create, { name: "Suppliers" }, { context: s.context });
  await call(router.tables.setPrimitive, { id: other.id, primitive: true }, { context: s.context });
  await call(
    router.triggers.create,
    { agentId: s.clerk.id, name: "Suppliers", instructions: "Look.", config: { kind: "primitive", tableId: other.id, operations: ["updated"] } },
    { context: s.context },
  );
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  await s.scheduler.tick();
  const listed = await call(router.triggers.list, { tableId: s.clients.id }, { context: s.context });
  expect(listed.map((t) => t.id)).toEqual([own.id, theirs.id]);
  const [job] = await s.jobsOf(own.id);
  expect(listed[0]!.lastEvents[0]).toMatchObject({ status: "started", runId: job!.id, runStatus: job!.status });
  // Another workspace's table, or both an agent and a table, are refused.
  await expect(call(router.triggers.list, { tableId: "table_missing" }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.triggers.list, { agentId: s.clerk.id, tableId: s.clients.id }, { context: s.context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("a trigger whose agent lost data on the table is skipped at dispatch, reported, and the event processed", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  await call(router.agents.update, { id: s.clerk.id, name: "Clerk", harnessId: s.clerk.harnessId, systemPrompt: "", bundles: [] }, { context: s.context });
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  expect(await s.scheduler.tick()).toEqual([]);
  expect((await s.firesOf(trigger.id)).map((f) => [f.status, f.message])).toEqual([["out-of-scope", stored("engine.fail.scope.tableNow")]]);
  expect(await s.unprocessed()).toEqual([]);
  const view = await call(router.triggers.get, { id: trigger.id }, { context: s.context });
  expect(view.lastEvents).toMatchObject([{ status: "out-of-scope" }]);
});

test("a burst of 200 writes with the default cap: 60 Jobs in the hour, the rest deferred and run later, none lost", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["created"] });
  expect(trigger.rateCap).toBe(60);
  // Twenty at a time: 200 one after the other take most of the minute where each write crosses a socket.
  for (let i = 0; i < 200; i += 20) await Promise.all(Array.from({ length: 20 }, (_, j) => s.create({ [s.name.id]: `Client ${i + j}` })));
  await s.scheduler.tick();
  await s.scheduler.tick();
  expect(await s.unprocessed()).toEqual([]);
  expect(await s.jobsOf(trigger.id)).toHaveLength(60);
  expect((await s.firesOf(trigger.id)).filter((f) => f.status === "deferred")).toHaveLength(140);
  for (const expected of [120, 180, 200]) {
    s.time.add(3_600_001);
    await s.scheduler.tick();
    await s.scheduler.tick();
    expect(await s.jobsOf(trigger.id)).toHaveLength(expected);
  }
  expect((await s.firesOf(trigger.id)).every((f) => f.status === "started")).toBe(true);
  // 14 s on PostgreSQL over a local socket, several times that where each statement waits its turn: past the 30 s default.
}, 180_000);

test("a trigger's own cap", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["created"] }, { rateCap: 2 });
  for (let i = 0; i < 5; i++) await s.create({ [s.name.id]: `Client ${i}` });
  await s.scheduler.tick();
  expect(await s.jobsOf(trigger.id)).toHaveLength(2);
  const raised = await call(router.triggers.update, { id: trigger.id, rateCap: 10 }, { context: s.context });
  expect(raised.rateCap).toBe(10);
  await s.scheduler.tick();
  expect(await s.jobsOf(trigger.id)).toHaveLength(5);
});

test("a primitive trigger watches a primitive table of the owner's, its fields, and only what its agent may read", async () => {
  const s = await setup();
  const notes = await call(router.tables.create, { name: "Notes" }, { context: s.context });
  const make = (agentId: string, config: Record<string, unknown>) =>
    call(
      router.triggers.create,
      {
        agentId,
        name: "On change",
        instructions: "Look.",
        config: { kind: "primitive", tableId: s.clients.id, operations: ["updated"], ...config },
      },
      { context: s.context },
    );
  await expect(make(s.clerk.id, { tableId: notes.id })).rejects.toThrow("make the table primitive first");
  await expect(make(s.clerk.id, { tableId: "tbl_missing" })).rejects.toThrow("This table doesn't exist.");
  await expect(make(s.clerk.id, { fields: ["fld_missing"] })).rejects.toThrow("A watched field isn't one of the table's");
  const blind = await call(
    router.agents.create,
    { name: "Blind", harnessId: s.clerk.harnessId, systemPrompt: "", bundles: ["data"], dataTables: [notes.id] },
    { context: s.context },
  );
  await expect(make(blind.id, {})).rejects.toThrow("The agent can't read this table");
  const trigger = await make(s.clerk.id, {});
  await expect(
    call(router.triggers.update, { id: trigger.id, config: { kind: "primitive", tableId: notes.id, operations: ["created"] } }, { context: s.context }),
  ).rejects.toThrow("make the table primitive first");
});

test("a deferred fire is decided by the trigger as it is when tried: one retargeted elsewhere doesn't get the old table's change", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1 });
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  await s.update(ada.id, { [s.city.id]: "Rome" });
  await s.scheduler.tick();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "deferred"]);
  const notes = await call(router.tables.create, { name: "Notes" }, { context: s.context });
  await call(router.tables.setPrimitive, { id: notes.id, primitive: true }, { context: s.context });
  await call(router.triggers.update, { id: trigger.id, config: { kind: "primitive", tableId: notes.id, operations: ["updated"] } }, { context: s.context });
  s.time.add(3_600_001);
  expect(await s.scheduler.tick()).toEqual([]);
  expect((await s.firesOf(trigger.id)).map((f) => [f.status, f.message])).toEqual([
    ["started", null],
    ["refused", stored("engine.fire.notWatching")],
  ]);
});

test("deferred fires are retried trigger by trigger: one trigger's backlog doesn't hold up another's", async () => {
  const s = await setup();
  const auditor = await s.agent("Auditor");
  const a = await s.watch(s.clerk.id, { operations: ["created"] }, { rateCap: 1 });
  const b = await s.watch(auditor.id, { operations: ["created"] }, { rateCap: 1 });
  for (let i = 0; i < 3; i++) await s.create({ [s.name.id]: `Client ${i}` });
  await s.scheduler.tick();
  s.time.add(3_600_001);
  await s.scheduler.tick();
  expect(await s.jobsOf(a.id)).toHaveLength(2);
  expect(await s.jobsOf(b.id)).toHaveLength(2);
});

test("a field a trigger that is on watches can't be deleted: the refusal names those triggers with their agents", async () => {
  const s = await setup();
  const auditor = await s.agent("Auditor");
  // Both are called "On change": only their agents tell them apart.
  const [moved, relocated] = [await s.watch(s.clerk.id, { fields: [s.city.id] }), await s.watch(auditor.id, { fields: [s.name.id, s.city.id] })];
  // One that watches every field, and one of another field, hold nothing back.
  await s.watch(s.clerk.id);
  await s.watch(s.clerk.id, { fields: [s.name.id] });
  const remove = () => call(router.fields.delete, { id: s.city.id }, { context: s.context });
  await expect(remove()).rejects.toMatchObject({
    code: "CONFLICT",
    message: "“City” is watched by these triggers: On change (Clerk), On change (Auditor). Change what they watch or turn them off first.",
  });
  await call(router.triggers.update, { id: relocated.id, config: { ...relocated.config, fields: [s.name.id] } as TriggerConfig }, { context: s.context });
  await expect(remove()).rejects.toMatchObject({ message: "“City” is watched by the trigger On change (Clerk). Change what it watches or turn it off first." });
  await call(router.triggers.update, { id: moved.id, enabled: false }, { context: s.context });
  await remove();
  expect((await call(router.tables.get, { id: s.clients.id }, { context: s.context })).fields.map((f) => f.name)).toEqual(["Name"]);
});

test("a trigger that doesn't start at changed rows keeps no fields, and holds back no field's deletion", async () => {
  const s = await setup();
  const config = { operations: ["created" as const], fields: [s.city.id] };
  const made = await s.watch(s.clerk.id, config);
  expect(made.config).toEqual({ kind: "primitive", tableId: s.clients.id, operations: ["created"] });
  const edited = await call(
    router.triggers.update,
    { id: made.id, config: { kind: "primitive", tableId: s.clients.id, ...config, operations: ["deleted"] } },
    { context: s.context },
  );
  expect(edited.config).toEqual({ kind: "primitive", tableId: s.clients.id, operations: ["deleted"] });
  // One saved with its fields before they were dropped: nothing in its settings shows them.
  await s.context.db
    .update(triggers)
    .set({ config: { kind: "primitive", tableId: s.clients.id, ...config } })
    .where(eq(triggers.id, made.id));
  await call(router.fields.delete, { id: s.city.id }, { context: s.context });
  expect(await call(router.triggers.update, { id: made.id, name: "Renamed" }, { context: s.context })).toMatchObject({ name: "Renamed" });
});

test("a table a trigger that is on watches can't be deleted, nor its row events turned off: the refusal names those triggers with their agents", async () => {
  const s = await setup();
  const auditor = await s.agent("Auditor");
  const [changed, created] = [await s.watch(s.clerk.id), await s.watch(auditor.id, { operations: ["created"] })];
  // A trigger of another table holds nothing back.
  const notes = await call(router.tables.create, { name: "Notes" }, { context: s.context });
  await call(router.tables.setPrimitive, { id: notes.id, primitive: true }, { context: s.context });
  await s.watch(s.clerk.id, { tableId: notes.id });
  const remove = () => call(router.tables.delete, { id: s.clients.id }, { context: s.context });
  const turnOff = () => call(router.tables.setPrimitive, { id: s.clients.id, primitive: false }, { context: s.context });
  for (const act of [remove, turnOff])
    await expect(act()).rejects.toMatchObject({
      code: "CONFLICT",
      message: "“Clients” is watched by these triggers: On change (Clerk), On change (Auditor). Change what they watch or turn them off first.",
    });
  await call(router.triggers.update, { id: changed.id, enabled: false }, { context: s.context });
  for (const act of [remove, turnOff])
    await expect(act()).rejects.toMatchObject({
      message: "“Clients” is watched by the trigger On change (Auditor). Change what it watches or turn it off first.",
    });
  // Still a table whose changes are events, its other settings change.
  await call(router.tables.setPrimitive, { id: s.clients.id, primitive: true, parent: { tableId: notes.id, required: false } }, { context: s.context });
  await call(router.triggers.update, { id: created.id, enabled: false }, { context: s.context });
  expect(await turnOff()).toMatchObject({ primitive: false });
  await remove();
  await expect(call(router.tables.get, { id: s.clients.id }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a trigger can be turned off once what it watches changed under it", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  // Refused while the trigger is on; a table changed before that refusal existed is as this leaves it.
  await expect(call(router.tables.setPrimitive, { id: s.clients.id, primitive: false }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  await s.context.db.update(tables).set({ primitive: false }).where(eq(tables.id, s.clients.id));
  await expect(call(router.triggers.update, { id: trigger.id, name: "Renamed" }, { context: s.context })).rejects.toThrow("make the table primitive first");
  expect(await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context })).toMatchObject({ enabled: false });
  // The sheet sends the whole trigger: off, its config as it was is accepted too.
  const config = { kind: "primitive" as const, tableId: s.clients.id, operations: ["updated" as const] };
  expect(await call(router.triggers.update, { id: trigger.id, enabled: false, name: "Paused", config }, { context: s.context })).toMatchObject({
    name: "Paused",
  });
  await expect(call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context })).rejects.toThrow("make the table primitive first");
});

test("a Job whose agent lost the table before its session started never gets the change", async () => {
  const s = await setup();
  await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  // The Job is made, but its session not started yet (as when its runner is offline).
  const [runId] = await s.scheduler.claim();
  await call(router.agents.update, { id: s.clerk.id, name: "Clerk", harnessId: s.clerk.harnessId, systemPrompt: "", bundles: [] }, { context: s.context });
  await s.engine.continueRun(runId!);
  await vi.waitFor(async () => {
    const [run] = await s.context.db.select().from(runs).where(eq(runs.id, runId!));
    expect(run).toMatchObject({ status: "failed", error: stored("engine.fail.scope.table") });
  });
  expect(s.adapter.starts).toEqual([]);
});

test("an event of workspace B never fires A's trigger with the same owner", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.scheduler.tick();
  await s.update(ada.id, { [s.city.id]: "Paris" });
  // The same person's write, made in a sibling workspace.
  await s.context.db.insert(workspaces).values({ id: "sibling", organizationId: s.context.organizationId });
  await s.context.db.update(events).set({ workspaceId: "sibling" }).where(isNull(events.processedAt));
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.firesOf(trigger.id)).toEqual([]);
  expect(await s.unprocessed()).toEqual([]);
});

test("an event whose claim fails is rolled back alone: another's Job stands and goes on, the tick fails, and it fires on the next", async () => {
  const s = await setup();
  const created = await s.watch(s.clerk.id, { operations: ["created"] });
  const updated = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  // The update's claim fails past its fire's savepoint, at its root's lock.
  const claims = s.scheduler as unknown as { lockRoot: (tx: unknown, event: { operation: string }) => Promise<unknown> };
  const lockRoot = claims.lockRoot.bind(s.scheduler);
  const failing = vi.spyOn(claims, "lockRoot").mockImplementation(async (tx, event) => {
    if (event.operation === "updated") throw new Error("database hiccup");
    return lockRoot(tx, event);
  });
  // Failed, as a tick whose claim failed was before (its health doesn't count it), once the others' Jobs went on.
  await expect(s.scheduler.tick()).rejects.toThrow("1 claim(s) failed");
  expect(await s.jobsOf(created.id)).toHaveLength(1);
  expect(s.adapter.starts).toHaveLength(1);
  expect(await s.firesOf(updated.id)).toEqual([]);
  expect(await s.unprocessed()).toHaveLength(1);
  failing.mockRestore();
  const [second] = await s.scheduler.tick();
  expect(await s.jobsOf(updated.id)).toMatchObject([{ id: second }]);
  expect(await s.unprocessed()).toEqual([]);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("a tick never deadlocks with the deletion of the agent its events fire: each event's triggers commit before the next's", async () => {
  const s = await setup();
  const byName = await s.watch(s.clerk.id, { fields: [s.name.id] });
  const byCity = await s.watch(s.clerk.id, { fields: [s.city.id] });
  const ada = await s.create({ [s.name.id]: "Ada" });
  expect(await s.scheduler.claim()).toEqual([]);
  // The first event fires the trigger the deletion locks last, the second the one it locks first.
  const [low, high] = [byName, byCity].sort((a, b) => (a.id < b.id ? -1 : 1));
  const field = (t: { id: string }) => (t.id === byName.id ? s.name.id : s.city.id);
  await s.update(ada.id, { [field(high!)]: "One" });
  await s.update(ada.id, { [field(low!)]: "Two" });
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const [, second] = await s.unprocessed().orderBy(asc(events.createdAt), asc(events.id));
  await s.context.db
    .update(events)
    .set({ createdAt: new Date(Date.now() + 1000) })
    .where(eq(events.id, second!.id));
  // The order that deadlocked: the tick, holding the first event's trigger, waits for their agent;
  // the deletion takes the second's, then waits for the first's; once the agent is let go, the tick
  // would wait for the second's.
  const results = await forced(
    s.context.db,
    (tx) => tx.select({ id: agents.id }).from(agents).where(eq(agents.id, s.clerk.id)).for("update"),
    () => s.scheduler.claim(),
    () => call(router.agents.delete, { id: s.clerk.id }, { context: s.context }),
  );
  expect(results).toEqual([null, null]);
  // Nor a deadlock's victim the tick logs and goes on from (a fire, a claim).
  expect(t.logs().filter((r) => r.attributes["db.response.status_code"] === "40P01")).toEqual([]);
  // The first event's Job, kept with the agent's other Jobs; the second's trigger was gone.
  expect(await s.context.db.select({ id: runs.id }).from(runs)).toHaveLength(1);
  expect(await s.unprocessed()).toEqual([]);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("a tick never deadlocks with the deletion of a table its agents list: the deletion takes no agent", async () => {
  const s = await setup();
  const notes = await call(router.tables.create, { name: "Notes" }, { context: s.context });
  const agent = (name: string) =>
    call(
      router.agents.create,
      { name, harnessId: s.clerk.harnessId, systemPrompt: "", bundles: ["data"], dataTables: [notes.id, s.clients.id] },
      { context: s.context },
    );
  const [first, second] = [await agent("Reader"), await agent("Writer")].sort((a, b) => (a.id < b.id ? -1 : 1));
  const watching = [await s.watch(first!.id), await s.watch(second!.id)];
  // The first agent's row moved to the end of the table: a statement that scans it meets the second first.
  await s.context.db
    .update(agents)
    .set({ name: sql`${agents.name}` })
    .where(eq(agents.id, first!.id));
  const ada = await s.create({ [s.name.id]: "Ada" });
  expect(await s.scheduler.claim()).toEqual([]);
  await s.update(ada.id, { [s.city.id]: "Paris" });
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  // The order that deadlocked while the deletion took the agents listing the table: the tick, sharing the first
  // agent for its Job, waits for the harness its session names. The deletion ends meanwhile: their rows of
  // `agent_tables` go by cascade.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const locked = new Promise<void>((resolve) => (held = resolve));
  const holder = s.context.db.transaction(async (tx) => {
    await tx.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.id, s.clerk.harnessId)).for("update");
    held();
    await gate;
  });
  await locked;
  const claim = settled(s.scheduler.claim());
  try {
    await vi.waitFor(async () => expect(await waitingSessions(s.context.db)).toBe(1), { timeout: 10_000 });
    expect(await settled(call(router.tables.delete, { id: notes.id }, { context: s.context }))).toBeNull();
  } finally {
    release();
    await holder;
  }
  expect(await claim).toBeNull();
  expect(t.logs().filter((r) => r.attributes["db.response.status_code"] === "40P01")).toEqual([]);
  for (const trigger of watching) expect(await s.jobsOf(trigger.id)).toHaveLength(1);
  const lists = await s.context.db
    .select({ dataTables: tableScope })
    .from(agents)
    .where(inArray(agents.id, [first!.id, second!.id]));
  expect(lists.map((a) => a.dataTables)).toEqual([[s.clients.id], [s.clients.id]]);
});

/** `count` changes of `tableId` waiting, oldest first and older than any write of the test: the `i`th is `rowOf(i)`'s. */
async function backlog(s: Awaited<ReturnType<typeof setup>>, count: number, over: { tableId?: string; workspaceId?: string; rowOf?: (i: number) => string }) {
  const from = Date.now() - 3_600_000;
  const waiting = Array.from({ length: count }, (_, i) => ({
    id: `evt_${String(i).padStart(5, "0")}`,
    ownerId: s.context.ownerId,
    workspaceId: over.workspaceId ?? s.context.workspaceId,
    tableId: over.tableId ?? s.clients.id,
    rowId: over.rowOf?.(i) ?? `row_${i}`,
    operation: "updated" as const,
    changedFieldIds: [s.city.id],
    before: { [s.city.id]: null },
    after: { [s.city.id]: `City ${i}` },
    actor: { type: "user" as const, userId: s.context.ownerId },
    createdAt: new Date(from + i),
  }));
  await s.context.db.insert(events).values(waiting);
  return waiting.map((e) => e.id);
}

/** The events a trigger's Jobs were started by, in the order the Jobs were made. */
const eventsOf = async (s: Awaited<ReturnType<typeof setup>>, triggerId: string) =>
  (await s.jobsOf(triggerId)).map((job) => (job.cause as { eventId: string }).eventId);

test("a bulk change nothing watches holds up no trigger: the next change's Job starts in the same tick", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["created"] });
  await backlog(s, 1050, { tableId: "tbl_unwatched" });
  await s.create({ [s.name.id]: "Ada" });
  expect(await s.scheduler.tick()).toHaveLength(1);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
  expect(await s.unprocessed()).toEqual([]);
});

test("a tick that drains several batches fires each row's changes in order, once each, and leaves what its own Jobs wrote to the next", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1000 });
  const ids = await backlog(s, 210, { rowOf: (i) => `row_${i % 3}` });
  expect(await s.scheduler.tick()).toHaveLength(210);
  expect(await eventsOf(s, trigger.id)).toEqual(ids);
  expect(await s.unprocessed()).toEqual([]);
  // So Jobs that start Jobs never keep one tick going.
  const own = await s.context.db
    .select({ processedAt: events.processedAt })
    .from(events)
    .where(and(eq(events.tableId, JOB), eq(events.operation, "created")));
  expect(own.map((e) => e.processedAt)).toEqual(Array(210).fill(null));
  await s.scheduler.tick();
  expect(await s.firesOf(trigger.id)).toHaveLength(210);
});

test("a tick stops at its time budget, and the next goes on from there, in order and once each", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1000 });
  const ids = await backlog(s, 350, { rowOf: (i) => `row_${i % 3}` });
  // Each batch takes more than the budget: the clock moves as its last change is matched.
  const claims = s.scheduler as unknown as { claimEvent: (...args: unknown[]) => Promise<string[]> };
  const claimEvent = claims.claimEvent.bind(s.scheduler);
  let matched = 0;
  vi.spyOn(claims, "claimEvent").mockImplementation(async (...args) => {
    if (++matched % 100 === 0) s.time.add(10_000);
    return claimEvent(...args);
  });
  // The first batch, always taken, then those begun within the budget: one.
  expect(await s.scheduler.tick()).toHaveLength(200);
  expect(await s.unprocessed()).toHaveLength(150);
  expect(await s.scheduler.tick()).toHaveLength(150);
  expect(await eventsOf(s, trigger.id)).toEqual(ids);
  expect(await s.unprocessed()).toEqual([]);
  // 350 Jobs, each checked against what may run it (`servedFor`, `holdsRun`): 25 s here, past the 60 s default on a busy runner.
}, 180_000);

test("a change whose claim fails is tried again before the batches after its own", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1000 });
  const ids = await backlog(s, 150, { rowOf: () => "row_1" });
  const claims = s.scheduler as unknown as { claimEvent: (tx: unknown, id: string, ...rest: unknown[]) => Promise<string[]> };
  const claimEvent = claims.claimEvent.bind(s.scheduler);
  const failing = vi.spyOn(claims, "claimEvent").mockImplementation(async (tx, id, ...rest) => {
    if (id === ids[99]) throw new Error("database hiccup");
    return claimEvent(tx, id, ...rest);
  });
  await expect(s.scheduler.tick()).rejects.toThrow("1 claim(s) failed");
  failing.mockRestore();
  await s.scheduler.tick();
  expect(await eventsOf(s, trigger.id)).toEqual(ids);
});

/** Gives the event a root of its own, as its first claim does. */
async function rooted(s: Awaited<ReturnType<typeof setup>>, eventId: string) {
  const rootId = await newRoot(s.context.db, s.context.ownerId, s.context.workspaceId, "event", null);
  await s.context.db.update(events).set({ rootId }).where(eq(events.id, eventId));
  return rootId;
}

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("a change whose root another transaction holds is tried again before the batches after its own", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1000 });
  const ids = await backlog(s, 250, { rowOf: () => "row_1" });
  const rootId = await rooted(s, ids[99]!);
  await s.context.db.transaction(async (tx) => {
    await tx.select({ id: roots.id }).from(roots).where(eq(roots.id, rootId)).for("no key update");
    expect(await s.scheduler.tick()).toHaveLength(99);
  });
  await s.scheduler.tick();
  expect(await eventsOf(s, trigger.id)).toEqual(ids);
});

test("a change whose root is paused as its batch is claimed holds up none of the batches after", async () => {
  const s = await setup();
  await s.watch(s.clerk.id, {}, { rateCap: 1000 });
  const ids = await backlog(s, 150, {});
  const rootId = await rooted(s, ids[99]!);
  const claims = s.scheduler as unknown as { claimEvent: (...args: unknown[]) => Promise<string[]> };
  const claimEvent = claims.claimEvent.bind(s.scheduler);
  let claimed = 0;
  vi.spyOn(claims, "claimEvent").mockImplementation(async (...args) => {
    if (++claimed === 1) await (args[0] as typeof s.context.db).update(roots).set({ state: "paused" }).where(eq(roots.id, rootId));
    return claimEvent(...args);
  });
  expect(await s.scheduler.tick()).toHaveLength(149);
  expect((await s.unprocessed()).map((e) => e.id)).toEqual([ids[99]]);
});

test("a workspace's backlog doesn't hold up another workspace's trigger, whatever the time budget", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["created"] });
  await s.create({ [s.name.id]: "Ada" });
  await s.context.db.insert(workspaces).values({ id: "ws_busy", organizationId: s.context.organizationId });
  await backlog(s, 300, { workspaceId: "ws_busy" });
  // One pass of the claims, before any time budget counts.
  expect(await s.scheduler.claim()).toHaveLength(1);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
  expect(await s.unprocessed()).toHaveLength(200);
});

test("a row's later change waits for its earlier one, deferred, even once its trigger has room", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1 });
  const ada = await s.create({ [s.name.id]: "Ada" });
  for (const city of ["Paris", "Rome", "Oslo"]) await s.update(ada.id, { [s.city.id]: city });
  await s.scheduler.tick();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "deferred", "deferred"]);
  await s.update(ada.id, { [s.city.id]: "Lima" });
  // Its room comes after the pass tried what is deferred, before it matches the new change.
  s.time.add(3_600_001);
  vi.spyOn(s.scheduler as unknown as { room: () => Promise<number> }, "room").mockResolvedValueOnce(0);
  await s.scheduler.tick();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "deferred", "deferred", "deferred"]);
  await s.scheduler.tick();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "started", "deferred", "deferred"]);
});

test("an agent's own write is skipped, not left waiting, while earlier changes of its row wait", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { concurrency: "one-at-a-time" });
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  await s.update(ada.id, { [s.city.id]: "Rome" });
  const [runId] = await s.scheduler.tick();
  await callPlatformTool(s.context, { runId: runId!, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id }, "rows_update", {
    id: ada.id,
    values: { [s.city.id]: "Oslo" },
  });
  await s.scheduler.tick();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "deferred", "skipped-same-agent"]);
});

test("a deferred change is tried again even while an earlier one of its row waits on a paused root", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, {}, { rateCap: 1 });
  const ada = await s.create({ [s.name.id]: "Ada" });
  for (const city of ["Paris", "Rome", "Oslo"]) await s.update(ada.id, { [s.city.id]: city });
  await s.scheduler.tick();
  const [, second] = await s.firesOf(trigger.id);
  const [event] = await s.context.db.select({ rootId: events.rootId }).from(events).where(eq(events.id, second!.eventId));
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, event!.rootId!));
  s.time.add(3_600_001);
  await s.scheduler.claim();
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "deferred", "started"]);
});

test("managers only › a change of such a table starts a Job, marked as it is made, for an agent given it by name whose trigger's owner manages the workspace", async () => {
  const s = await setup();
  const named = await call(
    router.agents.create,
    { name: "Payroll", harnessId: s.clerk.harnessId, systemPrompt: "", bundles: ["data"], dataTables: [s.clients.id] },
    { context: s.context },
  );
  const roaming = await s.watch(s.clerk.id);
  const trigger = await s.watch(named.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.scheduler.tick();
  await call(router.tables.setManagersOnly, { id: s.clients.id, managersOnly: true }, { context: s.context });
  const change = async (city: string) => {
    await s.update(ada.id, { [s.city.id]: city });
    await s.scheduler.tick();
  };
  await change("Paris");
  expect((await s.firesOf(roaming.id)).map((f) => f.status)).toEqual(["out-of-scope"]);
  const [job] = await s.jobsOf(trigger.id);
  expect(job).toMatchObject({ managersOnly: true, ownerId: s.context.ownerId });
  expect(JSON.stringify(job!.trigger)).toContain("Paris");
  // Its start checks it again: its person manages the workspace no more.
  expect(await lostScope(s.context.db, job!.id, null)).toBeNull();
  await personContext(s.context, "mem", "member");
  await s.context.db.update(runs).set({ ownerId: "mem" }).where(eq(runs.id, job!.id));
  expect(await lostScope(s.context.db, job!.id, null)).toBe(stored("engine.fail.scope.table"));
  // Nor is a Job made for a trigger's owner who doesn't.
  await s.context.db.update(triggers).set({ ownerId: "mem" }).where(eq(triggers.id, trigger.id));
  await change("Rome");
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started", "out-of-scope"]);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
});

test("managers only › a Job started by a row change of a managers' record, a Job's or a workflow's step's, is one from its creation", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.scheduler.tick();
  const writer = await s.agent("Writer");
  const button = await call(
    router.triggers.create,
    { agentId: writer.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const def = {
    trigger: { type: "manual" as const, field: { id: "start", key: "start", type: "button" as const, label: "Start" } },
    steps: [{ id: "ask", key: "ask", type: "agent" as const, name: "Ask", agentId: writer.id, prompt: "Go" }],
    edges: [{ from: "start", to: "ask" }],
  };
  const workflow = await call(router.workflows.save, { name: "Pay", def }, { context: s.context });
  /** What the write of a run of each kind starts, the run marked before it writes or not. */
  const started = async (kind: "job" | "step", marked: boolean) => {
    const runId = kind === "job" ? await s.engine.startJob(button.id, s.context.ownerId) : await s.engine.startRun(workflow.id);
    if (marked) await markManagersOnly(s.context.db, runId, { tableId: "tbl_pay" });
    const actor = kind === "job" ? { type: "job" as const, runId } : { type: "step" as const, runId, stepId: "ask" };
    const { ownerId, workspaceId } = s.context;
    // A person's value first: the change is given the value it replaces too, and no earlier run's is in it.
    const mine = { [s.city.id]: `before ${kind} ${marked}` };
    await s.context.db.transaction((tx) =>
      writeRow(tx, { ownerId, workspaceId, tableId: s.clients.id, rowId: ada.id, values: mine, actor: { type: "user", userId: ownerId } }),
    );
    await s.scheduler.tick();
    const values = { [s.city.id]: `${kind} ${marked}` };
    await s.context.db.transaction((tx) => writeRow(tx, { ownerId, workspaceId, tableId: s.clients.id, rowId: ada.id, values, actor }));
    await s.scheduler.tick();
    return (await s.jobsOf(trigger.id)).at(-1)!;
  };
  for (const kind of ["job", "step"] as const)
    for (const marked of [false, true]) {
      const job = await started(kind, marked);
      expect(JSON.stringify(job.trigger)).toContain(`${kind} ${marked}`);
      expect(job.managersOnly, `${kind} ${marked}`).toBe(marked);
    }
});

test("run limits › a Job a row change starts keeps what each Job whose values the row held then used, and its mark, whoever made the change", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.scheduler.tick();
  const writer = await s.agent("Writer");
  const button = await call(
    router.triggers.create,
    { agentId: writer.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const { ownerId, workspaceId } = s.context;
  const runId = await s.engine.startJob(button.id, ownerId);
  await s.context.db.insert(runLimits).values({ runId, itemType: "agent", itemId: "agent_gone" });
  await markManagersOnly(s.context.db, runId, { tableId: "tbl_pay" });
  const write = (values: Parameters<typeof writeRow>[1]["values"], actor: Parameters<typeof writeRow>[1]["actor"]) =>
    s.context.db.transaction((tx) => writeRow(tx, { ownerId, workspaceId, tableId: s.clients.id, rowId: ada.id, values, actor }));
  await write({ [s.city.id]: "Paris" }, { type: "job", runId });
  await s.scheduler.tick();
  // A person's change of another field: the row still holds the Job's city.
  await write({ [s.name.id]: "Ada L." }, { type: "user", userId: ownerId });
  await s.scheduler.tick();
  const limitsOf = async (id: string) => (await s.context.db.select().from(runLimits).where(eq(runLimits.runId, id))).map((l) => l.itemId);
  // A person's overwrite of the Job's city: the change still gives the value it replaced.
  await write({ [s.city.id]: "Lyon" }, { type: "user", userId: ownerId });
  await s.scheduler.tick();
  const [byJob, byPerson, overwritten] = (await s.jobsOf(trigger.id)).slice(-3);
  expect(await limitsOf(byJob!.id)).toContain("agent_gone");
  expect(await limitsOf(byPerson!.id)).toContain("agent_gone");
  expect(await limitsOf(overwritten!.id)).toContain("agent_gone");
  // Its managers-only mark goes with it alike.
  expect([byJob!.managersOnly, byPerson!.managersOnly, overwritten!.managersOnly]).toEqual([true, true, true]);
  // Once nothing of it is left in the row or the change, the next Job keeps none of it.
  await write({ [s.name.id]: "Ada Lovelace" }, { type: "user", userId: ownerId });
  await s.scheduler.tick();
  const last = (await s.jobsOf(trigger.id)).at(-1)!;
  expect(await limitsOf(last.id)).not.toContain("agent_gone");
  expect(last.managersOnly).toBe(false);
});

test("run limits › a Job a row's deletion starts keeps what each Job whose values the row last held used, and its mark", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id, { operations: ["deleted"] });
  const ada = await s.create({ [s.name.id]: "Ada" });
  const writer = await s.agent("Writer");
  const button = await call(
    router.triggers.create,
    { agentId: writer.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const { ownerId, workspaceId } = s.context;
  const runId = await s.engine.startJob(button.id, ownerId);
  await s.context.db.insert(runLimits).values({ runId, itemType: "agent", itemId: "agent_gone" });
  await markManagersOnly(s.context.db, runId, { tableId: "tbl_pay" });
  const values = { [s.city.id]: "Paris" };
  await s.context.db.transaction((tx) => writeRow(tx, { ownerId, workspaceId, tableId: s.clients.id, rowId: ada.id, values, actor: { type: "job", runId } }));
  // A person deletes the row: the deletion's Job is given its last values, the Job's city among them.
  await call(router.rows.delete, { ids: [ada.id] }, { context: s.context });
  await s.scheduler.tick();
  const [job] = await s.jobsOf(trigger.id);
  expect((await s.context.db.select().from(runLimits).where(eq(runLimits.runId, job!.id))).map((l) => l.itemId)).toContain("agent_gone");
  expect(job!.managersOnly).toBe(true);
});

test("managers only › a change still waiting when its table is deleted starts a managers' record, and only for a trigger's owner who manages the workspace", async () => {
  const s = await setup();
  const trigger = await s.watch(s.clerk.id);
  const members = await s.watch((await s.agent("Members")).id);
  const member = await personContext(s.context, "mem", "member");
  await s.context.db.update(triggers).set({ ownerId: "mem" }).where(eq(triggers.id, members.id));
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.scheduler.tick();
  await call(router.tables.setManagersOnly, { id: s.clients.id, managersOnly: true }, { context: s.context });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  // A table is deleted once its triggers are off; turned back on, the change waits for them all the same.
  const both = inArray(triggers.id, [trigger.id, members.id]);
  await s.context.db.update(triggers).set({ enabled: false }).where(both);
  await call(router.tables.delete, { id: s.clients.id }, { context: s.context });
  await s.context.db.update(triggers).set({ enabled: true }).where(both);
  await s.scheduler.tick();
  const [job] = await s.jobsOf(trigger.id);
  expect(JSON.stringify(job!.trigger)).toContain("Paris");
  expect(job).toMatchObject({ managersOnly: true, ownerId: s.context.ownerId });
  await expect(call(router.runs.get, { runId: job!.id }, { context: member })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.runs.get, { runId: job!.id }, { context: s.context })).toBeDefined();
  expect((await s.firesOf(members.id)).map((f) => f.status)).toEqual(["out-of-scope"]);
  // Its start asks the same: one made before the mark was gone is marked too, and none goes on for a member.
  await s.context.db.update(runs).set({ managersOnly: false }).where(eq(runs.id, job!.id));
  expect(await lostScope(s.context.db, job!.id, null)).toBeNull();
  expect((await s.jobsOf(trigger.id))[0]!.managersOnly).toBe(true);
  await s.context.db.update(runs).set({ ownerId: "mem" }).where(eq(runs.id, job!.id));
  expect(await lostScope(s.context.db, job!.id, null)).toBe(stored("engine.fail.scope.table"));
});

test("custom agent › another agent's Job starts nothing on a Custom agent for a trigger whose owner isn't on its list", async () => {
  const s = await setup();
  await personContext(s.context, "sam", "member");
  const own = await s.watch(s.clerk.id);
  const auditor = await s.agent("Auditor");
  const theirs = await s.watch(auditor.id);
  await s.context.db.update(triggers).set({ ownerId: "sam" }).where(eq(triggers.id, theirs.id));
  const ada = await s.create({ [s.name.id]: "Ada" });
  await s.update(ada.id, { [s.city.id]: "Paris" });
  await s.scheduler.tick();
  const [first] = await s.jobsOf(own.id);
  expect(await s.jobsOf(theirs.id)).toHaveLength(1);
  // The Auditor is made Custom for its owner alone: Sam, whose trigger it is, isn't on its list.
  const change = { kind: "agent" as const, id: auditor.id, access: "custom" as const, grants: [] };
  await call(router.access.set, await checked(s.context, change), { context: s.context });
  await callPlatformTool(s.context, { runId: first!.id, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.clerk.id }, "rows_update", {
    id: ada.id,
    values: { [s.city.id]: "Rome" },
  });
  await s.scheduler.tick();
  expect(await s.jobsOf(theirs.id)).toHaveLength(1);
  expect((await s.firesOf(theirs.id)).map((f) => [f.status, f.message])).toEqual([
    ["started", null],
    ["deferred", null],
  ]);
});
