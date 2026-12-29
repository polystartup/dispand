import { call, ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { expect, onTestFinished, test } from "vitest";
import * as schema from "../db/schema.ts";
import { audit, runs, stepRuns, waits } from "../db/schema.ts";
import { pgliteClient } from "../db/test-support.ts";
import { shownDef } from "../data/managers-only.ts";
import { HIDDEN_TABLE } from "../data/fields.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, recordingDb, setHeld } from "../runners/test-support.ts";
import { validateDataSteps } from "../workflows/data-steps.ts";
import { validateWorkflow } from "../workflows/derive.ts";
import { opensSource, sourceMatch } from "./source-waits.ts";
import { stepView } from "./views.ts";
import { branchProblem, type DataStep, type Ref, type Step, type WaitStep, type WorkflowDef } from "../workflows/model.ts";
import { Engine } from "./engine.ts";
import { Scheduler } from "./scheduler.ts";
import { FakeAdapter } from "./test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { MAX_OPEN_WAITS } from "./waits.ts";

type Ids = { orders: string; status: string; log: string; logName: string; rowId: string };

const waitFor = (ids: Ids): Extract<WaitStep, { waitFor: "row" }> => ({
  id: "n_wait",
  key: "shipped",
  type: "wait",
  name: "Shipped",
  waitFor: "row",
  tableId: ids.orders,
  rowId: { type: "value", value: ids.rowId },
  filters: [{ fieldId: ids.status, op: "is", value: { type: "value", value: "shipped" } }],
  deadlineHours: 24,
});

const log = (ids: Ids, id: string, text: string): DataStep => ({
  id,
  key: id,
  type: "data",
  name: id,
  action: "create-row",
  tableId: ids.log,
  inputs: [{ fieldId: ids.logName, source: { type: "value", value: text } }],
});

/** Start → wait for the order to ship → Then: log "then"; Else: log "else". */
const shipped = (ids: Ids, wait: WaitStep = waitFor(ids)): WorkflowDef => ({
  trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
  steps: [wait, log(ids, "n_then", "then"), log(ids, "n_else", "else")],
  edges: [
    { from: "n_start", to: "n_wait" },
    { from: "n_wait", to: "n_then", branch: "then" },
    { from: "n_wait", to: "n_else", branch: "else" },
  ],
});

async function setup(def: (ids: Ids) => WorkflowDef = shipped) {
  const context = await ownerContext();
  const orders = await call(router.tables.create, { name: "Orders" }, { context });
  const status = await call(router.fields.create, { tableId: orders.id, name: "Status", type: "text" }, { context });
  await call(router.tables.setPrimitive, { id: orders.id, primitive: true }, { context });
  const logTable = await call(router.tables.create, { name: "Log" }, { context });
  const order = await call(router.rows.create, { tableId: orders.id, values: { [orders.fields[0]!.id]: "A-1", [status.id]: "packed" } }, { context });
  const ids = { orders: orders.id, status: status.id, log: logTable.id, logName: logTable.fields[0]!.id, rowId: order.id };
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def: def(ids) }, { context });
  const engine = new Engine(context.db, new FakeAdapter(), undefined, context.dataEvents);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  const tick = async () => {
    await scheduler.tick();
    await engine.idle();
  };
  const stateOf = async (runId: string) => {
    const [run] = await context.db.select().from(runs).where(eq(runs.id, runId));
    const steps = await context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
    const [wait] = await context.db.select().from(waits).where(eq(waits.runId, runId));
    return { run: run!, steps: Object.fromEntries(steps.map((s) => [s.nodeId, s])), wait };
  };
  const logged = async () => (await call(router.rows.list, { tableId: ids.log }, { context })).rows.map((r) => r.values[ids.logName]);
  return { context, engine, workflow, ids, tick, stateOf, logged };
}

test("a wait step waits holding nothing, then takes Then with what met it once another's change meets it", async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const waiting = await s.stateOf(runId);
  expect(waiting.run.status).toBe("waiting");
  expect(waiting.steps["n_wait"]).toMatchObject({ status: "waiting", harnessId: null, sessionId: null });
  expect(waiting.steps["n_wait"]!.pendingAction?.wait).toMatchObject({ id: waiting.wait!.id, kind: "row" });
  expect(waiting.wait).toMatchObject({ kind: "row", rowId: s.ids.rowId, state: "waiting" });
  // Its deadline counts from its start.
  expect(Math.abs(waiting.wait!.dueAt.getTime() - waiting.steps["n_wait"]!.startedAt!.getTime() - 24 * 60 * 60 * 1000)).toBeLessThan(60_000);
  await call(router.rows.update, { id: s.ids.rowId, values: { [s.ids.status]: "shipped" } }, { context: s.context });
  await s.tick();
  const { run, steps, wait } = await s.stateOf(runId);
  expect(wait).toMatchObject({ state: "met" });
  expect(steps["n_wait"]).toMatchObject({ status: "succeeded", outputs: { matched: "true", outcome: "met", row_id: s.ids.rowId } });
  expect(JSON.parse(steps["n_wait"]!.outputs!.values!)).toMatchObject({ Status: "shipped" });
  expect(steps["n_else"]!.status).toBe("skipped");
  expect(await s.logged()).toEqual(["then"]);
  expect(run.status).toBe("succeeded");
  const rows = await s.context.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.jobId, runId));
  expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["job.waiting", "job.waitMet"]));
});

test("past its deadline, or ended by a person, a wait step takes Else; a row already meeting it goes on at once", async () => {
  const s = await setup();
  const late = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  await s.context.db
    .update(waits)
    .set({ dueAt: new Date(Date.now() - 1000) })
    .where(eq(waits.runId, late));
  await s.engine.settleWaits(new Date());
  await s.engine.idle();
  expect((await s.stateOf(late)).steps["n_wait"]).toMatchObject({ outputs: { matched: "false", outcome: "timedOut", row_id: "", values: "" } });

  const ended = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const { wait } = await s.stateOf(ended);
  expect(await s.engine.endWait(wait!.id, ended, s.context.ownerId)).toBe(true);
  await s.engine.idle();
  expect((await s.stateOf(ended)).steps["n_wait"]).toMatchObject({ outputs: { matched: "false", outcome: "ended" } });
  const [row] = await s.context.db
    .select({ actor: audit.actor })
    .from(audit)
    .where(and(eq(audit.jobId, ended), eq(audit.action, "job.waitEnded")));
  expect(row!.actor).toEqual({ type: "user", userId: s.context.ownerId });
  expect(await s.logged()).toEqual(["else", "else"]);

  await call(router.rows.update, { id: s.ids.rowId, values: { [s.ids.status]: "shipped" } }, { context: s.context });
  const met = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const now = await s.stateOf(met);
  expect(now.wait).toBeUndefined();
  expect(now.steps["n_wait"]).toMatchObject({ outputs: { matched: "true", outcome: "met" } });
  expect(now.run.status).toBe("succeeded");
});

// Only a change landing between filling the wait in and checking it gets there: its row is deleted right after it is found.
test("a wait step whose row is deleted as it starts takes Else at once, and its trace says deleted, not met", { tags: ["pglite-only"] }, async () => {
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const s = await setup();
  const client = pgliteClient(s.context.db);
  // PGlite's methods read private fields: called on it, not on the proxy.
  const bound = (target: object, key: string | symbol) => {
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  let armed = true;
  const deleting = (tx: typeof client) =>
    new Proxy(tx, {
      get: (target, key) =>
        key === "query"
          ? async (query: string, params?: unknown[], options?: object) => {
              const result = await target.query(query, params, options);
              if (armed && /from "rows"/.test(query) && params?.[0] === s.ids.rowId) {
                armed = false;
                await target.query(`delete from "rows" where "id" = $1`, [s.ids.rowId]);
              }
              return result;
            }
          : bound(target, key),
    });
  const racing = new Proxy(client, {
    get: (target, key) =>
      key === "transaction"
        ? (work: (tx: typeof client) => Promise<unknown>) => target.transaction((tx) => work(deleting(tx as unknown as typeof client)))
        : bound(target, key),
  });
  const engine = new Engine(drizzle(racing, { schema }), new FakeAdapter(), undefined, s.context.dataEvents);
  onTestFinished(() => engine.stop());
  const runId = await engine.startRun(s.workflow.id);
  await engine.idle();
  expect(armed).toBe(false);
  expect((await s.stateOf(runId)).steps["n_wait"]).toMatchObject({ status: "succeeded", outputs: { matched: "false", outcome: "deleted" } });
  expect(await s.logged()).toEqual(["else"]);
  const span = telemetry.spans().find((x) => x.name === "engine.wait" && x.attributes["dispand.job.id"] === runId);
  expect(span?.attributes).toMatchObject({ "dispand.wait.kind": "row", "dispand.wait.outcome": "deleted" });
});

test("a workspace with the most waits open fails a wait step as it starts, and its trace says failed", async () => {
  const telemetry = await captureTelemetry();
  onTestFinished(telemetry.stop);
  const s = await setup();
  const filler = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const steps = Array.from({ length: MAX_OPEN_WAITS }, (_, i) => ({
    id: `step_fill_${i}`,
    runId: filler,
    nodeId: "fill",
    iteration: i + 1,
    status: "pending" as const,
  }));
  await s.context.db.insert(stepRuns).values(steps);
  await s.context.db
    .insert(waits)
    .values(
      steps.map((st, i) => ({
        id: `wait_fill_${i}`,
        stepRunId: st.id,
        runId: filler,
        workspaceId: s.context.workspaceId,
        kind: "time" as const,
        dueAt: new Date(Date.now() + 60_000),
      })),
    );
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const { steps: ran, wait } = await s.stateOf(runId);
  expect(ran["n_wait"]!.status).toBe("failed");
  expect(wait).toBeUndefined();
  const span = telemetry.spans().find((x) => x.name === "engine.wait" && x.attributes["dispand.job.id"] === runId);
  expect(span?.attributes).toMatchObject({ "dispand.wait.kind": "row", "dispand.wait.outcome": "failed" });
});

test("a held workspace's wait step doesn't settle: past its deadline, it takes Else once the workspace is released", async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  await s.context.db
    .update(waits)
    .set({ dueAt: new Date(Date.now() - 1000) })
    .where(eq(waits.runId, runId));
  await setHeld(s.context, true);
  await s.engine.settleWaits(new Date());
  await s.engine.idle();
  expect(await s.stateOf(runId)).toMatchObject({ wait: { state: "waiting" }, steps: { n_wait: { status: "waiting" } } });
  await setHeld(s.context, false);
  await s.engine.settleWaits(new Date());
  await s.engine.idle();
  expect((await s.stateOf(runId)).steps["n_wait"]).toMatchObject({ status: "succeeded", outputs: { matched: "false", outcome: "timedOut" } });
  expect(await s.logged()).toEqual(["else"]);
});

test("editing the workflow while a run waits doesn't change that run", async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  // The new version waits a minute for something else, and logs nothing.
  const next = shipped(s.ids, { ...waitFor(s.ids), deadlineHours: 1, filters: [{ fieldId: s.ids.status, op: "is", value: { type: "value", value: "lost" } }] });
  await call(
    router.workflows.update,
    { id: s.workflow.id, name: "Ship", def: { ...next, steps: next.steps.filter((x) => x.id === "n_wait"), edges: next.edges.slice(0, 1) } },
    { context: s.context },
  );
  await call(router.rows.update, { id: s.ids.rowId, values: { [s.ids.status]: "shipped" } }, { context: s.context });
  await s.tick();
  expect((await s.stateOf(runId)).run.status).toBe("succeeded");
  expect(await s.logged()).toEqual(["then"]);
});

test("people end a wait step's wait and move its deadline as on a Job: who may stop the run, no one else; its line goes once it settles", async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const { steps, wait } = await s.stateOf(runId);
  expect(stepView(steps["n_wait"]!).wait).toMatchObject({ id: wait!.id, kind: "row" });
  const refusal = (p: Promise<unknown>) => p.then(() => null).catch((err: unknown) => (err instanceof ORPCError ? err.code : String(err)));
  const member = { ...(await personContext(s.context, "user_bob", "member")), engine: s.engine };
  const owner = { ...s.context, engine: s.engine };
  const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  expect(await refusal(call(router.runs.changeDeadline, { runId, waitId: wait!.id, dueAt: later }, { context: member }))).toBe("NOT_FOUND");
  expect(await refusal(call(router.runs.goOn, { runId, waitId: wait!.id }, { context: member }))).toBe("NOT_FOUND");
  await call(router.runs.changeDeadline, { runId, waitId: wait!.id, dueAt: later }, { context: owner });
  expect((await s.stateOf(runId)).wait!.dueAt.toISOString()).toBe(later);
  await call(router.runs.goOn, { runId, waitId: wait!.id }, { context: owner });
  await s.engine.idle();
  const after = await s.stateOf(runId);
  expect(after.steps["n_wait"]).toMatchObject({ status: "succeeded", outputs: { outcome: "ended" } });
  expect(stepView(after.steps["n_wait"]!).wait).toBeUndefined();
});

test("a workflow reads a wait step's table as its person, and its agent steps' own waits open no table", async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const { steps } = await s.stateOf(runId);
  expect(await opensSource(s.context.db, runId, s.ids.orders, steps["n_wait"]!.id)).toBe(true);
  // `jobs_wait` from one of its steps names none: a run with no agent opens no table.
  expect(await opensSource(s.context.db, runId, s.ids.orders)).toBe(false);
  expect(await opensSource(s.context.db, runId, s.ids.orders, steps["n_then"]!.id)).toBe(false);
});

test("a wait reads its table under a FOR SHARE lock taken before the access check, as a data step does", { tags: ["pglite-only"] }, async () => {
  const s = await setup();
  const runId = await s.engine.startRun(s.workflow.id);
  await s.engine.idle();
  const { steps, wait } = await s.stateOf(runId);
  const { db, statements } = await recordingDb(s.context.db);
  await db.transaction((tx) => opensSource(tx, runId, s.ids.orders, steps["n_wait"]!.id));
  expect(statements.some((q) => /from "tables".* for share/s.test(q))).toBe(true);
  // Through the settle's reading: the lock comes before the row is read.
  statements.length = 0;
  await db.transaction((tx) => sourceMatch(tx, wait!, runId));
  const lock = statements.findIndex((q) => /from "tables".* for share/s.test(q));
  expect(lock).toBeGreaterThanOrEqual(0);
  expect(lock).toBeLessThan(statements.findIndex((q) => /from "rows"/.test(q)));
});

test("a row wait saved without a condition can't start a run: it would be met at once", async () => {
  const s = await setup((ids) => shipped(ids, { ...waitFor(ids), filters: [] }));
  await expect(s.engine.startRun(s.workflow.id)).rejects.toThrow("Add a condition the row must meet");
});

test("a time a wait step can't wait for fails it; a time already past goes on at once, and Go on now on one takes Then", async () => {
  // A wait for a time has only Then.
  const at = (value: string) => (ids: Ids) => {
    const def = shipped(ids, { id: "n_wait", key: "later", type: "wait", name: "Later", waitFor: "time", at: { type: "value", value } });
    return { ...def, steps: def.steps.filter((s) => s.id !== "n_else"), edges: def.edges.filter((e) => e.branch !== "else") };
  };
  const far = await setup(at(new Date(Date.now() + 91 * 24 * 60 * 60 * 1000).toISOString()));
  const farRun = await far.engine.startRun(far.workflow.id);
  await far.engine.idle();
  expect((await far.stateOf(farRun)).run.status).toBe("failed");
  // Only ISO 8601 with its offset: "5", or a time in no zone, is none.
  for (const value of ["5", "2027-01-04T09:00:00"]) {
    expect(validateDataSteps(at(value)(far.ids), []).flatMap((i) => (i.nodeId === "n_wait" ? [i.message.key] : []))).toEqual(["workflows.issue.chooseTime"]);
    // The check before a run refuses it; a value from an earlier step fails the step with the same rule (`stepCondition`).
    const bad = await setup(at(value));
    await expect(bad.engine.startRun(bad.workflow.id)).rejects.toThrow("Choose when to go on");
  }
  // Go on now on a time takes Then: nothing failed to happen.
  const soon = await setup(at(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()));
  const soonRun = await soon.engine.startRun(soon.workflow.id);
  await soon.engine.idle();
  const { wait } = await soon.stateOf(soonRun);
  expect(await soon.engine.endWait(wait!.id, soonRun, soon.context.ownerId)).toBe(true);
  await soon.engine.idle();
  expect((await soon.stateOf(soonRun)).steps["n_wait"]).toMatchObject({ outputs: { matched: "true", outcome: "ended" } });
  expect(await soon.logged()).toEqual(["then"]);
  const past = await setup(at("2020-01-01T00:00:00Z"));
  const pastRun = await past.engine.startRun(past.workflow.id);
  await past.engine.idle();
  expect((await past.stateOf(pastRun)).steps["n_wait"]).toMatchObject({ outputs: { matched: "true", outcome: "met" } });
});

test("a wait step branches like a condition, and a reader who can't open its table sees none of it", () => {
  const ids = { orders: "tbl_o", status: "fld_s", log: "tbl_l", logName: "fld_n", rowId: "row_secret" };
  const def = shipped(ids);
  expect(branchProblem(def, "n_wait", undefined)).not.toBeNull();
  expect(branchProblem(def, "n_wait", "else")).toBeNull();
  const shown = shownDef(def, new Set([ids.orders])).steps.find((x) => x.id === "n_wait") as WaitStep;
  expect(shown).toMatchObject({ tableId: HIDDEN_TABLE, rowId: { type: "value", value: "" }, filters: [{ value: { type: "value", value: "" } }] });
  expect(JSON.stringify(shown)).not.toContain("row_secret");
});

/** Every place a step picks another step's output (`SourcePicker` in the editor), each with that output's name cleared. */
const CLEARED: Record<string, (ids: Ids, cleared: Ref) => Step> = {
  "wait time": (_ids, ref) => ({ id: "n_x", key: "x", type: "wait", name: "X", waitFor: "time", at: ref }),
  "wait row": (ids, ref) => ({ ...waitFor(ids), id: "n_x", key: "x", rowId: ref }),
  "wait filter": (ids, ref) => ({ ...waitFor(ids), id: "n_x", key: "x", filters: [{ fieldId: ids.status, op: "is", value: ref }] }),
  "data row": (ids, ref) => ({ id: "n_x", key: "x", type: "data", name: "X", action: "update-row", tableId: ids.orders, rowId: ref, inputs: [] }),
  "data field input": (ids, ref) => ({ ...log(ids, "n_x", ""), key: "x", inputs: [{ fieldId: ids.logName, source: ref }] }),
  "data filter": (ids, ref) => ({
    id: "n_x",
    key: "x",
    type: "data",
    name: "X",
    action: "find-rows",
    tableId: ids.orders,
    filters: [{ fieldId: ids.status, op: "is", value: ref }],
    limit: 20,
  }),
};
function cleared(): Ref {
  return { type: "output", nodeId: "n_find", name: "" };
}

test.each(Object.keys(CLEARED))("a %s whose output name is cleared is saved as typed, flagged, and refused at a run's start", async (place) => {
  const def = (ids: Ids): WorkflowDef => ({
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
    steps: [
      { id: "n_find", key: "find", type: "data", name: "Find", action: "find-rows", tableId: ids.orders, filters: [], limit: 1 },
      CLEARED[place]!(ids, cleared()),
    ],
    edges: [
      { from: "n_start", to: "n_find" },
      { from: "n_find", to: "n_x" },
    ],
  });
  const s = await setup(def);
  expect(
    validateWorkflow(def(s.ids))
      .filter((i) => i.nodeId === "n_x")
      .map((i) => i.message.key),
  ).toEqual(["workflows.issue.chooseOutput"]);
  await expect(s.engine.startRun(s.workflow.id)).rejects.toThrow("Choose which output of “find” to use");
});

test("a row wait with an Else link switched to a time is saved, its Else flagged, and a run refused", async () => {
  const s = await setup();
  const def = shipped(s.ids, {
    id: "n_wait",
    key: "shipped",
    type: "wait",
    name: "Shipped",
    waitFor: "time",
    at: { type: "value", value: "2030-01-01T09:00:00+01:00" },
  });
  // The editor's autosave: the Else link it had is kept.
  await call(router.workflows.update, { id: s.workflow.id, name: "Ship", def }, { context: s.context });
  expect(
    validateWorkflow(def)
      .filter((i) => i.nodeId === "n_wait")
      .map((i) => i.message.key),
  ).toEqual(["workflows.link.noElse"]);
  await expect(s.engine.startRun(s.workflow.id)).rejects.toThrow("A wait for a time has no Else");
});
