import { call } from "@orpc/server";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agents,
  audit,
  eventFires,
  events,
  harnesses,
  questions,
  roots,
  rows as rowsTable,
  runLimits,
  runs,
  takeDecisions,
  takeRows,
  triggers,
  workspaceSettings,
} from "../db/schema.ts";
import { newId } from "../ids.ts";
import { router } from "../rpc/router.ts";
import { wouldDrop } from "../triggers/procedures.ts";
import { asCli, ownerContext, personContext, runnerWithClis, setHeld } from "../runners/test-support.ts";
import type { Filter } from "../data/query.ts";
import { message } from "../messages/index.ts";
import { Engine } from "./engine.ts";
import { takeScopes } from "./discovery.ts";
import { EngineError } from "./errors.ts";
import { Scheduler } from "./scheduler.ts";
import { hourRoom } from "./kept-input.ts";
import { before, bestCandidate, listState, takeOn, takeWaiting, type Task } from "./take-next.ts";
import { FakeAdapter } from "./test-support.ts";
import { callPlatformTool } from "../platform/call.ts";

/** Leads (primitive: Name, Status as New/Old, Priority as a number), an agent with `data` on it and `places` places, a scheduler. */
async function setup(places = 1) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: places }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Researcher", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const leads = await call(router.tables.create, { name: "Leads" }, { context });
  const name = (await call(router.tables.get, { id: leads.id }, { context })).fields[0]!;
  const choices = [
    { id: "new", label: "New" },
    { id: "old", label: "Old" },
  ];
  const status = await call(router.fields.create, { tableId: leads.id, name: "Status", type: "single-select", choices }, { context });
  const priority = await call(router.fields.create, { tableId: leads.id, name: "Priority", type: "number" }, { context });
  await call(router.tables.setPrimitive, { id: leads.id, primitive: true }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter);
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  let seq = 0;
  const isNew: Filter[] = [{ fieldId: status.id, op: "is", value: "New" }];
  const list = (take: { priorityFieldId?: string } = { priorityFieldId: priority.id }, conditions: Filter[] | undefined = isNew) =>
    call(
      router.triggers.create,
      {
        agentId: agent.id,
        name: "Research",
        instructions: "Research the lead.",
        config: { kind: "primitive", tableId: leads.id, operations: ["created", "updated"], ...(conditions ? { conditions } : {}), take },
      },
      { context },
    );
  const create = (n: string, p: number | null, s = "new") =>
    call(router.rows.create, { tableId: leads.id, values: { [name.id]: n, [status.id]: s, [priority.id]: p } as never }, { context });
  const update = (id: string, values: Record<string, unknown>) => call(router.rows.update, { id, values: values as never }, { context });
  /** The row each Job of these runs works on, by its name. */
  const namesOf = async (runIds: string[]) => {
    const taken = await context.db.select().from(takeRows);
    const rows = await call(router.rows.list, { tableId: leads.id }, { context });
    return runIds.map((id) => {
      const rowId = taken.find((t) => t.runId === id)?.rowId;
      return rows.rows.find((r) => r.id === rowId)?.values[name.id];
    });
  };
  const stateOf = async (triggerId: string, rowId: string) => {
    const [trigger] = await context.db.select().from(triggers).where(eq(triggers.id, triggerId));
    return listState(context.db, trigger!, rowId);
  };
  const sessionOf = (runId: string) => adapter.starts.find((s) => s.start.runKey.startsWith(`${runId}-`))!.start.sessionId;
  /** Ends the Job's session: with a result, or with an error. */
  const end = (runId: string, how: "result" | "error" = "result") =>
    engine.onHarnessEvent(sessionOf(runId), how === "result" ? { type: "result", text: "Done." } : { type: "error", message: "The CLI crashed" }, {
      runnerId,
      seq: ++seq,
    });
  /** A Job's write of the row, as its tools make it: the row's values, then the change recorded (matched, unless said). */
  const jobWrite = async (runId: string, rowId: string, values: Record<string, unknown>, opts: { rootId?: string | null; processed?: boolean } = {}) => {
    await context.db
      .update(rowsTable)
      .set({ values: sql`${rowsTable.values} || ${JSON.stringify(values)}::jsonb` })
      .where(eq(rowsTable.id, rowId));
    await context.db.insert(events).values({
      id: newId("event"),
      workspaceId: context.workspaceId,
      tableId: leads.id,
      rowId,
      operation: "updated",
      changedFieldIds: Object.keys(values),
      before: {},
      after: values as never,
      actor: { type: "job", runId },
      rootId: opts.rootId ?? null,
      processedAt: opts.processed === false ? null : new Date(),
    });
  };
  const workList = (id: string, as: typeof context) => call(router.triggers.workList, { id }, { context: as });
  return { context, harness, agent, leads, name, status, priority, scheduler, engine, list, create, update, namesOf, stateOf, end, jobWrite, workList };
}

test("one place: the highest priority goes first, then the longest waiting at equal priority, each once the place frees", async () => {
  const s = await setup(1);
  await s.list();
  await s.create("Low", 1);
  await s.create("High", 3);
  await s.create("High too", 3);
  await s.create("Unset", null);
  const first = await s.scheduler.tick();
  expect(await s.namesOf(first)).toEqual(["High"]);
  // The place is taken: nothing more is started, and nothing queues behind it.
  expect(await s.scheduler.tick()).toEqual([]);
  const order = [];
  let current = first[0]!;
  for (let i = 0; i < 3; i++) {
    await s.end(current);
    const next = await s.scheduler.tick();
    expect(next).toHaveLength(1);
    order.push(...(await s.namesOf(next)));
    current = next[0]!;
  }
  // An empty priority goes after every filled one.
  expect(order).toEqual(["High too", "Low", "Unset"]);
});

test("a held workspace's list takes nothing and decides nothing until it is released", async () => {
  const s = await setup(1);
  const { id } = await s.list();
  await s.create("Lead", 1);
  await setHeld(s.context, true);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.context.db.select().from(takeDecisions).where(eq(takeDecisions.triggerId, id))).toEqual([]);
  await setHeld(s.context, false);
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("a list whose owner lost its agent takes nothing: its rows wait, they are told whom to ask, and it takes again once access is back", async () => {
  const s = await setup(1);
  const { id } = await s.list();
  await personContext(s.context, "pat", "member");
  await s.context.db.update(triggers).set({ ownerId: "pat" }).where(eq(triggers.id, id));
  await s.context.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.agent.id));
  await s.create("Lead", 1);
  expect(await s.scheduler.tick()).toEqual([]);
  const items = () => s.context.db.select().from(questions).where(eq(questions.addresseeId, "pat"));
  expect(await items()).toEqual([
    expect.objectContaining({ status: "pending", payload: expect.objectContaining({ closed: { kind: "agent", id: s.agent.id } }) }),
  ]);
  await s.context.db.update(agents).set({ access: "workspace" }).where(eq(agents.id, s.agent.id));
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
  expect((await items())[0]).toMatchObject({ status: "answered" });
});

test("a list whose harness's runner is offline takes nothing, and says it is refused, until the runner is back", async () => {
  const s = await setup(1);
  const { id } = await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  const pick = (up: boolean) => s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date(), { online: () => up }));
  expect(await pick(false)).toEqual([]);
  expect(await s.context.db.select({ outcome: takeDecisions.outcome }).from(takeDecisions).where(eq(takeDecisions.triggerId, id))).toEqual([
    { outcome: "refused" },
  ]);
  expect(await s.namesOf(await pick(true))).toEqual(["Lead"]);
});

test("a list on another person's Private harness claims no row and says it is refused; made Workspace, it takes", async () => {
  const s = await setup(1);
  await personContext(s.context, "sam", "member");
  const { id } = await s.list();
  await s.create("Lead", 1);
  await s.context.db.update(harnesses).set({ access: "private", ownerId: "sam" }).where(eq(harnesses.id, s.harness.id));
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.context.db.select({ outcome: takeDecisions.outcome }).from(takeDecisions).where(eq(takeDecisions.triggerId, id))).toEqual([
    { outcome: "refused" },
  ]);
  expect(await s.context.db.select().from(takeRows)).toEqual([]);
  await s.context.db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, s.harness.id));
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("a Job paused at a checkpoint before it starts holds no place: the next row is taken meanwhile", async () => {
  const s = await setup(1);
  await s.list();
  await s.create("First", 2);
  await s.create("Second", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  const pick = () => s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date(), { online: () => true }));
  const first = await pick();
  expect(await s.namesOf(first)).toEqual(["First"]);
  // Made but not started, it holds the place; paused for an Approval, it doesn't start until approved.
  expect(await pick()).toEqual([]);
  const [{ rootId }] = (await s.context.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, first[0]!))) as [{ rootId: string }];
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, rootId));
  expect(await s.namesOf(await pick())).toEqual(["Second"]);
});

test("priority is live: raised while it waits, a row goes first; the running Job is neither stopped nor moved", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const a = await s.create("A", 5);
  const b = await s.create("B", 1);
  const [running] = await s.scheduler.tick();
  expect(await s.namesOf([running!])).toEqual(["A"]);
  const c = await s.create("C", 2);
  await s.update(b.id, { [s.priority.id]: 9 });
  // A's priority dropped while it runs: it keeps going.
  await s.update(a.id, { [s.priority.id]: 0 });
  expect((await s.context.db.select().from(runs).where(eq(runs.id, running!)))[0]!.status).toBe("running");
  await s.end(running!);
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["B"]);
  expect(await s.stateOf(trigger.id, c.id)).toBe("waiting");
  // A changed by a person while it ran: once its Job ended, it waits again.
  expect(await s.stateOf(trigger.id, a.id)).toBe("waiting");
});

test("conditions are read again at the pick: a row that stopped matching is passed over, and comes back when it matches", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const old = await s.create("Gone stale", 9);
  await s.create("Fresh", 1);
  await s.update(old.id, { [s.status.id]: "old" });
  const [first] = await s.scheduler.tick();
  expect(await s.namesOf([first!])).toEqual(["Fresh"]);
  expect(await s.stateOf(trigger.id, old.id)).toBe("waiting");
  await s.update(old.id, { [s.status.id]: "new" });
  await s.end(first!);
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Gone stale"]);
});

test("a finished Job's row is done and a failed one's failed: neither is taken again until the row changes", async () => {
  const s = await setup(2);
  const trigger = await s.list();
  const ok = await s.create("Ok", 2);
  const bad = await s.create("Bad", 1);
  const [first, second] = await s.scheduler.tick();
  await s.end(first!);
  await s.end(second!, "error");
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, ok.id)).toBe("done");
  expect(await s.stateOf(trigger.id, bad.id)).toBe("failed");
  await s.update(bad.id, { [s.priority.id]: 4 });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Bad"]);
});

test("a deleted row is never taken; a row the trigger's own agent writes isn't listed again", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const gone = await s.create("Gone", 9);
  await call(router.rows.delete, { ids: [gone.id] }, { context: s.context });
  const kept = await s.create("Kept", 1);
  const [run] = await s.scheduler.tick();
  expect(await s.namesOf([run!])).toEqual(["Kept"]);
  expect(await s.stateOf(trigger.id, gone.id)).toBeUndefined();
  // As a write by its Job: the agent's own change of the row it works on.
  await s.jobWrite(run!, kept.id, { [s.priority.id]: 2 }, { processed: false });
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, kept.id)).toBe("taken");
  await s.end(run!);
  expect(await s.scheduler.tick()).toEqual([]);
});

test("a done row its Job wrote isn't taken again once retention deletes that Job; a person's later edit puts it back", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const lead = await s.create("Lead", 1);
  const [run] = await s.scheduler.tick();
  await s.jobWrite(run!, lead.id, { [s.priority.id]: 2 });
  await s.end(run!);
  expect(await s.scheduler.tick()).toEqual([]);
  // As the record retention deletes a finished Job: its write stays, without whose it was.
  await s.context.db.delete(runs).where(eq(runs.id, run!));
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, lead.id)).toBe("done");
  await s.update(lead.id, { [s.priority.id]: 3 });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("a Job's own write doesn't put its row back when its list was turned off before the Job ended and retention deleted it", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const lead = await s.create("Lead", 1);
  const [run] = await s.scheduler.tick();
  await s.jobWrite(run!, lead.id, { [s.priority.id]: 2 });
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context });
  await s.end(run!);
  // Off, it is still found while its Job's entry is open, by a claim per workspace too, and its pick closes that entry.
  expect((await takeScopes(s.context.db)).map((x) => x.workspaceId)).toContain(s.context.workspaceId);
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, lead.id)).toBe("done");
  expect((await takeScopes(s.context.db)).map((x) => x.workspaceId)).not.toContain(s.context.workspaceId);
  await s.context.db.delete(runs).where(eq(runs.id, run!));
  await call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context });
  expect(await s.scheduler.tick()).toEqual([]);
});

test("a Job's write to another done row of its list doesn't put it back once retention deletes the Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const first = await s.create("First", 2);
  await s.create("Second", 1);
  const [one] = await s.scheduler.tick();
  await s.end(one!);
  const [two] = await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, first.id)).toBe("done");
  await s.jobWrite(two!, first.id, { [s.priority.id]: 4 });
  await s.end(two!);
  expect(await s.scheduler.tick()).toEqual([]);
  await s.context.db.delete(runs).where(eq(runs.id, two!));
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(first.id, { [s.priority.id]: 5 });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["First"]);
});

/** A chain's checkpoint asked on `jobId` and declined, as `settleRoot` leaves it. */
async function declineAt(s: Awaited<ReturnType<typeof setup>>, rootId: string, jobId: string) {
  await s.context.db.update(roots).set({ state: "stopped", declinedJobId: jobId }).where(eq(roots.id, rootId));
}

/** A Job of the list's own agent that the list didn't take (a button's, say), as retention would leave its write: its run gone. */
async function ownJobWrite(s: Awaited<ReturnType<typeof setup>>, rowId: string, values: Record<string, unknown>) {
  const run = newId("run");
  await s.context.db.insert(runs).values({
    ...{ id: run, workspaceId: s.context.workspaceId, ownerId: s.context.ownerId },
    ...{ source: "agent" as const, agentId: s.agent.id, version: 1, status: "succeeded" as const },
  });
  await s.jobWrite(run, rowId, values);
  await s.context.db.delete(runs).where(eq(runs.id, run));
}

test("a write of the list's own agent by a Job the list didn't take doesn't put a done row back once retention deletes that Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const lead = await s.create("Lead", 1);
  const [run] = await s.scheduler.tick();
  await s.end(run!);
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, lead.id)).toBe("done");
  await ownJobWrite(s, lead.id, { [s.priority.id]: 3 });
  expect(await s.scheduler.tick()).toEqual([]);
});

test("a dropped row stays dropped when its agent's other Job writes it and retention deletes that Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  const lead = await s.create("Lead", 1);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await call(router.triggers.dropWaiting, { id: trigger.id, expected: 1 }, { context: s.context })).toEqual({ items: 1 });
  // Dropped by hand, it isn't shown as a checkpoint's decline, nor taken again.
  const list = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(list.on && list.ended).toEqual([]);
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: lead.id }, { context: s.context })).rejects.toThrow();
  await ownJobWrite(s, lead.id, { [s.priority.id]: 3 });
  await call(router.triggers.release, { id: trigger.id }, { context: s.context });
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(lead.id, { [s.priority.id]: 4 });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("another agent's change stays on the list once retention deletes that agent's Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const lead = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await s.end(first!);
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, lead.id)).toBe("done");
  // Another agent's Job writes the row; then retention deletes that Job before the next pick.
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  const writer = newId("run");
  await s.context.db.insert(runs).values({
    id: writer,
    workspaceId: s.context.workspaceId,
    ownerId: s.context.ownerId,
    source: "agent",
    agentId: other.id,
    version: 1,
    status: "succeeded",
  });
  await s.jobWrite(writer, lead.id, { [s.priority.id]: 5 });
  await s.context.db.delete(runs).where(eq(runs.id, writer));
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("switched to Take next, the rows already there wait; switched back, the list goes and each change starts a Job again", async () => {
  const s = await setup(1);
  await s.create("First", 1);
  await s.create("Second", 2);
  const trigger = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Research", instructions: "Research the lead.", config: { kind: "primitive", tableId: s.leads.id, operations: ["created"] } },
    { context: s.context },
  );
  // Each change, as today: the two creations each started a Job.
  expect(await s.scheduler.tick()).toHaveLength(2);
  await call(
    router.triggers.update,
    { id: trigger.id, config: { kind: "primitive", tableId: s.leads.id, operations: ["created", "updated"], take: { priorityFieldId: s.priority.id } } },
    { context: s.context },
  );
  const [listed] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  expect(await takeWaiting(s.context.db, listed!)).toMatchObject({ n: 2 });
  await call(router.triggers.update, { id: trigger.id, config: { kind: "primitive", tableId: s.leads.id, operations: ["created"] } }, { context: s.context });
  expect(await s.context.db.select().from(takeRows).where(eq(takeRows.triggerId, trigger.id))).toEqual([]);
});

test("a priority column must be a number or single-choice column of the table", async () => {
  const s = await setup(1);
  await expect(s.list({ priorityFieldId: s.name.id })).rejects.toThrow(/number or single-choice/);
  await expect(s.list({ priorityFieldId: s.status.id })).resolves.toBeTruthy();
});

test("order: priority decides within a table, never a cheaper lower one; then subscription before API money; then oldest", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 27, 9, minute));
  const task = (t: Partial<Task>): Task => ({
    triggerId: "t",
    tableId: "leads",
    priorityFieldId: "p",
    billing: "api",
    rowId: "r",
    rank: -1,
    waitingSince: at(0),
    ...t,
  });
  // Rank is lowest first: -3 is priority 3.
  expect(before(task({ rank: -3, billing: "api" }), task({ rank: -1, billing: "subscription" }))).toBe(true);
  expect(before(task({ billing: "subscription", waitingSince: at(5) }), task({ billing: "api", waitingSince: at(0) }))).toBe(true);
  expect(before(task({ waitingSince: at(0), rowId: "b" }), task({ waitingSince: at(5), rowId: "a" }))).toBe(true);
  expect(before(task({ rank: null }), task({ rank: -1 }))).toBe(false);
  // All else equal, the row id decides, so two pickers agree.
  expect(before(task({ rowId: "a" }), task({ rowId: "b" }))).toBe(true);
  // Another table's priority says nothing: subscription, then oldest, decide.
  expect(before(task({ tableId: "other", rank: -1, billing: "subscription" }), task({ rank: -9, billing: "api" }))).toBe(true);
});

test("two pickers racing on one harness: never more Jobs than places, never a row taken twice, no row lost", async () => {
  const s = await setup(2);
  for (let i = 0; i < 6; i++) await s.create(`Lead ${i}`, i % 3);
  // Made after its rows: they go on its list as it is made, with no tick that would take them.
  const trigger = await s.list();
  // Their changes matched, as a tick would before it picks: a row with a change still to match waits.
  await s.context.db.update(events).set({ processedAt: new Date() });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  const pick = () => s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date()));
  for (let round = 0; round < 3; round++) await Promise.all([pick(), pick()]);
  const made = (await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.triggerId, trigger.id))).map((r) => r.id);
  // Made, not started: each counts as a place, so the two places are never overfilled however the pickers interleave.
  expect(made).toHaveLength(2);
  const entries = await s.context.db.select().from(takeRows).where(eq(takeRows.triggerId, trigger.id));
  const taken = entries.filter((e) => e.state === "taken");
  expect(new Set(taken.map((e) => e.rowId)).size).toBe(taken.length);
  expect(new Set(taken.map((e) => e.runId))).toEqual(new Set(made));
  // Every row is either taken by exactly one Job or still waiting.
  expect(taken).toHaveLength(2);
  expect(entries).toHaveLength(2);
  const [listed] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  expect(await takeWaiting(s.context.db, listed!)).toMatchObject({ n: 4 });
});

test("a listed trigger deleted during a pick: that pick goes unrecorded until the next, and the Jobs it made stay", async () => {
  const s = await setup(2);
  await s.create("Lead", 1);
  const first = await s.list();
  const second = await s.list();
  await s.context.db.update(events).set({ processedAt: new Date() });
  // The first Job made deletes the other trigger, as a person might meanwhile: its pick can't be recorded.
  let deleted = false;
  const createJob = async (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => {
    const made = await s.engine.createJob(sp, input);
    if (!deleted) {
      deleted = true;
      await sp.delete(triggers).where(eq(triggers.id, input.triggerId === first.id ? second.id : first.id));
    }
    return made;
  };
  const taken = await s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date()));
  expect(taken).toHaveLength(1);
  expect(await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.id, taken[0]!))).toHaveLength(1);
  expect(await s.context.db.select({ id: takeDecisions.triggerId }).from(takeDecisions)).toEqual([]);
});

test("a row a declined chain put on the list makes no Job and says stopped; taken again, a seeded change counts toward the cap", async () => {
  const s = await setup(5);
  const declined = await s.create("Declined", 1);
  await s.create("Fine", 1);
  const trigger = await call(
    router.triggers.create,
    {
      agentId: s.agent.id,
      name: "Research",
      instructions: "Research the lead.",
      config: { kind: "primitive", tableId: s.leads.id, operations: ["created"] },
      rateCap: 2,
    },
    { context: s.context },
  );
  // Each change: both creations start a Job, each under the root of its change.
  expect(await s.scheduler.tick()).toHaveLength(2);
  const [event] = await s.context.db.select().from(events).where(eq(events.rowId, declined.id));
  const [chainJob] = await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.rootId, event!.rootId!));
  await declineAt(s, event!.rootId!, chainJob!.id);
  await call(
    router.triggers.update,
    { id: trigger.id, config: { kind: "primitive", tableId: s.leads.id, operations: ["created", "updated"], take: {} } },
    { context: s.context },
  );
  // The cap of 2 is spent by the two Jobs of the last hour: nothing more starts, though places are free.
  expect(await s.scheduler.tick()).toEqual([]);
  await s.context.db
    .update(eventFires)
    .set({ startedAt: new Date(Date.now() - 2 * 60 * 60_000) })
    .where(eq(eventFires.triggerId, trigger.id));
  await s.context.db
    .update(runs)
    .set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) })
    .where(eq(runs.triggerId, trigger.id));
  const taken = await s.scheduler.tick();
  expect(await s.namesOf(taken)).toEqual(["Fine"]);
  expect(await s.stateOf(trigger.id, declined.id)).toBe("stopped");
  // The list shows it stopped, though it made no Job, and the Audit says why, by the change.
  const list = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(list.on && list.ended.find((r) => r.rowId === declined.id)).toMatchObject({ state: "stopped", takenAt: null });
  expect(list.on && list.labels[declined.id]).toBe("Declined");
  const skips = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.skipped"), eq(audit.resourceId, trigger.id)));
  expect(skips.map((a) => a.details)).toEqual([expect.objectContaining({ firing: "take", reason: "stopped", eventId: event!.id, tableId: s.leads.id })]);
  // A reader who may not read a Job of the declined change's chain isn't told the row was declined: it isn't listed, and
  // Take again refuses it as a row not ended. One who may read it is told.
  const member = await personContext(s.context, "member", "member");
  const told = await call(router.triggers.workList, { id: trigger.id }, { context: member });
  expect(told.on && told.ended.find((r) => r.rowId === declined.id)).toMatchObject({ state: "stopped", takenAt: null });
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.rootId, event!.rootId!));
  const kept = await call(router.triggers.workList, { id: trigger.id }, { context: member });
  expect(kept.on && kept.ended.find((r) => r.rowId === declined.id)).toBeUndefined();
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: declined.id }, { context: member })).rejects.toMatchObject({ code: "CONFLICT" });
  await s.context.db.update(runs).set({ managersOnly: false }).where(eq(runs.rootId, event!.rootId!));
  // Someone may take it again, as any row the list shows ended.
  expect(await call(router.triggers.takeAgain, { id: trigger.id, rowId: declined.id }, { context: s.context })).toEqual({ ok: true });
  expect(await s.stateOf(trigger.id, declined.id)).toBe("waiting");
  // The fire of the change it took again now names its new Job, started now: the cap counts it.
  const fires = await s.context.db.select().from(eventFires).where(eq(eventFires.triggerId, trigger.id));
  expect(fires.find((f) => f.runId === taken[0])?.startedAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
  // Dropped by hand once back, it is a drop like any: not shown as declined, nor taken again.
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  await call(router.triggers.dropWaiting, { id: trigger.id, expected: 1 }, { context: s.context });
  const dropped = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(dropped.on && dropped.ended.find((r) => r.rowId === declined.id)).toBeUndefined();
  await call(router.triggers.release, { id: trigger.id }, { context: s.context });
});

test("a single-choice priority: the choice listed first goes first", async () => {
  const s = await setup(1);
  await s.list({ priorityFieldId: s.status.id }, undefined);
  await s.create("Later", 1, "old");
  await s.create("Sooner", 1, "new");
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Sooner"]);
});

test("a row another agent's Job wrote is taken as the next link of that Job's chain", async () => {
  const s = await setup(2);
  await s.list();
  await s.create("First", 1);
  const [writer] = await s.scheduler.tick();
  const other = await call(router.agents.create, { name: "Reviewer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  const isOld: Filter[] = [{ fieldId: s.status.id, op: "is", value: "Old" }];
  await call(
    router.triggers.create,
    {
      agentId: other.id,
      name: "Review",
      instructions: "Review the lead.",
      config: { kind: "primitive", tableId: s.leads.id, operations: ["created", "updated"], conditions: isOld, take: {} },
    },
    { context: s.context },
  );
  const second = await s.create("Second", 1, "old");
  // The first Job's write of it: the change the list keeps for the row.
  await s.jobWrite(writer!, second.id, { [s.priority.id]: 2 }, { processed: false });
  const [taken] = await s.scheduler.tick();
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, taken!));
  expect(run!.cause).toMatchObject({ kind: "event", jobId: writer, rootJobId: writer, depth: 1 });
});

test("a Job the engine refuses leaves its row waiting; past 20 rows passed over, the list waits for the next pick", async () => {
  const s = await setup(1);
  for (let i = 0; i < 21; i++) await s.create(`Lead ${i}`, 1);
  const trigger = await s.list();
  await s.context.db.update(events).set({ processedAt: new Date() });
  let tries = 0;
  const createJob = () => {
    tries++;
    throw new EngineError("INVALID", message("engine.selectionChatOnly"));
  };
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date()))).toEqual([]);
  expect(tries).toBe(20);
  const entries = await s.context.db.select().from(takeRows).where(eq(takeRows.triggerId, trigger.id));
  expect(entries.every((e) => e.state === "waiting")).toBe(true);
});

test("a row with a change still to match, a paused chain's above all, waits: the Job is never given values its chain hasn't been approved for", async () => {
  const s = await setup(1);
  await s.list();
  const row = await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  // A later change of the row, not matched yet (its chain paused, say): the row is not taken with its values.
  await s.context.db.insert(events).values({
    id: newId("event"),
    workspaceId: s.context.workspaceId,
    tableId: s.leads.id,
    rowId: row.id,
    operation: "updated",
    changedFieldIds: [s.priority.id],
    before: {},
    after: { [s.priority.id]: 2 },
    actor: { type: "user", userId: s.context.ownerId },
  });
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date()))).toEqual([]);
  // Matched, it names the row: the next pick takes it.
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("on hold, a list's waiting rows are what waits: counted, dropped with an Audit row, gone as it is turned off and back as it is turned on", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  await s.create("A", 1);
  await s.create("B", 2);
  // Their changes listed on a tick, which takes nothing on hold.
  expect(await s.scheduler.tick()).toEqual([]);
  const waiting = async () => (await call(router.triggers.list, { agentId: s.agent.id }, { context: s.context })).find((t) => t.id === trigger.id);
  expect(await waiting()).toMatchObject({ waiting: 2 });
  await expect(call(router.triggers.dropWaiting, { id: trigger.id, expected: 1 }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await call(router.triggers.dropWaiting, { id: trigger.id, expected: 2 }, { context: s.context })).toEqual({ items: 2 });
  expect(await waiting()).toMatchObject({ waiting: 0 });
  await call(router.triggers.release, { id: trigger.id }, { context: s.context });
  expect(await s.scheduler.tick()).toEqual([]);
  // Turned off, what waits goes; turned on, the rows as they are now go on the list again.
  await s.create("C", 3);
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  await s.scheduler.tick();
  await call(router.triggers.release, { id: trigger.id }, { context: s.context });
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context });
  expect(
    await s.context.db
      .select()
      .from(takeRows)
      .where(and(eq(takeRows.triggerId, trigger.id), eq(takeRows.state, "waiting"))),
  ).toEqual([]);
  await call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["C"]);
});

test("with every automation of the workspace on hold, a list takes nothing and says held; released, it goes on", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  await s.create("Low", 1);
  await s.create("High", 3);
  const first = await s.scheduler.tick();
  expect(await s.namesOf(first)).toEqual(["High"]);
  await s.end(first[0]!);
  await call(router.workspace.holdAutomations, undefined, { context: s.context });
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.context.db.select({ outcome: takeDecisions.outcome }).from(takeDecisions).where(eq(takeDecisions.triggerId, trigger.id))).toEqual([
    { outcome: "held" },
  ]);
  await call(router.workspace.releaseAutomations, undefined, { context: s.context });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Low"]);
});

test("two lists taking one person's change put their Jobs on one chain: stopping it stops both", async () => {
  const s = await setup(2);
  await s.list({ priorityFieldId: s.priority.id }, undefined);
  const other = await call(router.agents.create, { name: "Reviewer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await call(
    router.triggers.create,
    {
      agentId: other.id,
      name: "Review",
      instructions: "Review it.",
      config: { kind: "primitive", tableId: s.leads.id, operations: ["created", "updated"], take: {} },
    },
    { context: s.context },
  );
  await s.create("Lead", 1);
  const taken = await s.scheduler.tick();
  expect(taken).toHaveLength(2);
  const made = await s.context.db.select({ rootId: runs.rootId }).from(runs).where(inArray(runs.id, taken));
  expect(made[0]!.rootId).toBeTruthy();
  expect(made[1]!.rootId).toBe(made[0]!.rootId);
});

test("the hourly cap counts the Jobs: a row taken again for the same change, whose fire it replaces, still counts", async () => {
  const s = await setup(5);
  const trigger = await s.list();
  await call(router.triggers.update, { id: trigger.id, rateCap: 2 }, { context: s.context });
  const row = await s.create("Lead", 1);
  const again = async () => {
    const [run] = await s.scheduler.tick();
    await s.end(run!, "error");
    await s.scheduler.tick();
    // Back on the list for the same change, as Take again does.
    await s.context.db.update(takeRows).set({ state: "waiting" }).where(eq(takeRows.rowId, row.id));
    return run;
  };
  expect(await again()).toBeTruthy();
  expect(await again()).toBeTruthy();
  // One fire left for its change, two Jobs made: the cap of two is reached.
  expect(await s.context.db.select().from(eventFires).where(eq(eventFires.triggerId, trigger.id))).toHaveLength(1);
  expect(await s.scheduler.tick()).toEqual([]);
  // The shared count, which running a failed Job again and the ordinary mode read, counts them too.
  const [current] = await s.context.db.select().from(triggers).where(eq(triggers.id, trigger.id));
  expect(await hourRoom(s.context.db, current!, new Date())).toBe(0);
});

test("a value a declined chain wrote is still in the row after a person's later edit of another field: the row says stopped", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  // Another agent's Job wrote the priority, its chain then declined.
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  await declineAt(s, first!.rootId!, first!.id);
  // A person's edit of the name: its own chain goes, but the declined priority is still in the row.
  await s.update(row.id, { [s.name.id]: "Lead, renamed" });
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, row.id)).toBe("stopped");
  // Its decision names the declined Job's change, not the person's: the list shows it as that Job is, and the Audit row is that Job's.
  const [written] = await s.context.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.rowId, row.id), eq(events.actorRunId, first!.id)));
  const [entry] = await s.context.db.select({ eventId: takeRows.eventId }).from(takeRows).where(eq(takeRows.rowId, row.id));
  expect(entry!.eventId).toBe(written!.id);
  const list = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(list.on && list.ended.find((r) => r.rowId === row.id)).toMatchObject({ state: "stopped", takenAt: null });
  const [skip] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.skipped"), eq(audit.resourceId, trigger.id)));
  expect(skip).toMatchObject({ jobId: first!.id, details: expect.objectContaining({ eventId: written!.id }) });
  // The person sets the priority: no declined value is left, the row goes, and the list no longer says it was declined.
  await s.update(row.id, { [s.priority.id]: 2 });
  const back = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(back.on && back.ended.find((r) => r.rowId === row.id)).toBeUndefined();
  expect(await s.scheduler.tick()).toHaveLength(1);
});

test("a declined row stays declined through its agent's own edit; deleted since, it is neither shown nor taken again", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  await declineAt(s, first!.rootId!, first!.id);
  expect(await s.scheduler.tick()).toEqual([]);
  const shown = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(shown.on && shown.ended.find((r) => r.rowId === row.id)).toMatchObject({ state: "stopped", takenAt: null });
  // The list's own agent edits another field: the row doesn't wait again, so it still says declined.
  await ownJobWrite(s, row.id, { [s.name.id]: "Lead, noted" });
  const still = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(still.on && still.ended.find((r) => r.rowId === row.id)).toMatchObject({ state: "stopped", takenAt: null });
  await call(router.rows.delete, { ids: [row.id] }, { context: s.context });
  const gone = await call(router.triggers.workList, { id: trigger.id }, { context: s.context });
  expect(gone.on && gone.ended.find((r) => r.rowId === row.id)).toBeUndefined();
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: row.id }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
});

/** The `job.skipped` rows of the Audit as a configure Job a manager started reads them (`audit_list`). */
async function skippedAsJob(s: Awaited<ReturnType<typeof setup>>) {
  const configurer = await call(
    router.agents.create,
    { name: "Admin", harnessId: s.harness.id, systemPrompt: "", bundles: ["configure", "data"] },
    { context: s.context },
  );
  const button = await call(
    router.triggers.create,
    { agentId: configurer.id, name: "Review", instructions: "Review.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  const job = await s.engine.startJob(button.id, s.context.ownerId);
  const identity = { runId: job, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: configurer.id };
  const skipped = async () => JSON.stringify(await callPlatformTool({ ...s.context, engine: s.engine }, identity, "audit_list", { action: "job.skipped" }));
  return Object.assign(skipped, { job });
}

test("a decline whose checkpoint was a private Job's is told only to who may read that Job, in the list and the Audit, and to nobody once it is gone", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  // A workspace Job of another agent writes the row; a managers-only Job on the same chain reaches its checkpoint, declined.
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  const hidden = newId("run");
  await s.context.db.insert(runs).values({
    ...{ id: hidden, workspaceId: s.context.workspaceId, ownerId: s.context.ownerId, rootId: first!.rootId },
    ...{ source: "agent" as const, agentId: other.id, version: 1, status: "failed" as const, managersOnly: true },
  });
  await declineAt(s, first!.rootId!, hidden);
  expect(await s.scheduler.tick()).toEqual([]);
  const ended = (list: Awaited<ReturnType<typeof s.workList>>) => list.on && list.ended.find((r) => r.rowId === row.id);
  // A manager may read the private Job: told. A member may not, though they may read the workspace Job: not told.
  expect(ended(await s.workList(trigger.id, s.context))).toMatchObject({ state: "stopped", takenAt: null });
  const member = await personContext(s.context, "member", "member");
  expect(ended(await s.workList(trigger.id, member))).toBeUndefined();
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: row.id }, { context: member })).rejects.toMatchObject({ code: "CONFLICT" });
  // A configure Job a manager started reads the Audit as it may read Jobs: the skipped firing's row is the private Job's.
  const skipped = await skippedAsJob(s);
  expect(await skipped()).not.toContain(trigger.id);
  await s.context.db.update(runs).set({ managersOnly: false }).where(eq(runs.id, hidden));
  expect(await skipped()).toContain(trigger.id);
  expect(ended(await s.workList(trigger.id, member))).toMatchObject({ state: "stopped" });
  // That Job deleted, as retention does: nobody is told, a manager neither, whatever Jobs of the chain are left.
  await s.context.db.delete(runs).where(eq(runs.id, hidden));
  expect(ended(await s.workList(trigger.id, s.context))).toBeUndefined();
  expect(await skipped()).not.toContain(trigger.id);
});

test("a decline whose checkpoint's Job was deleted before the list read it is told to nobody, and its Audit row to no Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  const hidden = newId("run");
  await s.context.db.insert(runs).values({
    ...{ id: hidden, workspaceId: s.context.workspaceId, ownerId: s.context.ownerId, rootId: first!.rootId },
    ...{ source: "agent" as const, agentId: other.id, version: 1, status: "failed" as const, managersOnly: true },
  });
  await declineAt(s, first!.rootId!, hidden);
  // Deleted, with its Approval, before any pick: the stop still names it, so the rest of the chain tells nothing.
  await s.context.db.delete(runs).where(eq(runs.id, hidden));
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, row.id)).toBe("stopped");
  const list = await s.workList(trigger.id, s.context);
  expect(list.on && list.ended.find((r) => r.rowId === row.id)).toBeUndefined();
  const [skip] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.skipped"), eq(audit.resourceId, trigger.id)));
  expect(skip).toMatchObject({ jobId: hidden });
});

test("a decline is told only to who may read the Job whose write it was too, in the list and the Audit; with no checkpoint Job kept, to nobody, its Audit row to no Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  // A managers-only Job writes the row; a workspace Job of the same chain reaches the checkpoint, declined.
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id, managersOnly: true }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  const open = newId("run");
  await s.context.db.insert(runs).values({
    ...{ id: open, workspaceId: s.context.workspaceId, ownerId: s.context.ownerId, rootId: first!.rootId },
    ...{ source: "agent" as const, agentId: s.agent.id, version: 1, status: "failed" as const },
  });
  await declineAt(s, first!.rootId!, open);
  expect(await s.scheduler.tick()).toEqual([]);
  const ended = (list: Awaited<ReturnType<typeof s.workList>>) => list.on && list.ended.find((r) => r.rowId === row.id);
  const member = await personContext(s.context, "member", "member");
  expect(ended(await s.workList(trigger.id, member))).toBeUndefined();
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: row.id }, { context: member })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(ended(await s.workList(trigger.id, s.context))).toMatchObject({ state: "stopped", takenAt: null });
  // The Audit as the list: a Job that may read the checkpoint's Job but not the writer's reads no row, then reads it.
  const skipped = await skippedAsJob(s);
  expect(await skipped()).not.toContain(trigger.id);
  await s.context.db.update(runs).set({ managersOnly: false }).where(eq(runs.id, first!.id));
  expect(await skipped()).toContain(trigger.id);
  // The writer's agent made private to its owner: another manager's Audit has no row naming its Job.
  const manager = await personContext(s.context, "manager", "manager");
  const managerSkips = async () =>
    (await call(router.audit.list, { action: "job.skipped" }, { context: manager })).rows.filter((r) => r.resourceId === trigger.id).length;
  expect(await managerSkips()).toBe(1);
  await s.context.db.update(agents).set({ access: "private" }).where(eq(agents.id, other.id));
  expect(await managerSkips()).toBe(0);
  await s.context.db.update(agents).set({ access: "workspace" }).where(eq(agents.id, other.id));
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, first!.id));
  await s.end(skipped.job);
  // A root stopped with no checkpoint Job kept (before it was): stopped all the same, told to nobody, its Audit row naming no Job.
  await s.context.db.delete(takeRows).where(eq(takeRows.rowId, row.id));
  await s.context.db.delete(audit).where(eq(audit.action, "job.skipped"));
  await s.context.db.update(roots).set({ declinedJobId: null }).where(eq(roots.id, first!.rootId!));
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, row.id)).toBe("stopped");
  expect(ended(await s.workList(trigger.id, s.context))).toBeUndefined();
  const [skip] = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "job.skipped"), eq(audit.resourceId, trigger.id)));
  expect(skip!.jobId).toMatch(/^run_/);
  expect(await s.context.db.select({ id: runs.id }).from(runs).where(eq(runs.id, skip!.jobId!))).toEqual([]);
  // The writer's agent deleted (its Jobs kept, their agent cleared): whether it was private can't be read, so no one reads the row.
  expect(await managerSkips()).toBe(1);
  // A workflow's run has no agent and is no deleted agent's: the row stays read.
  await s.context.db.update(runs).set({ source: "workflow", agentId: null }).where(eq(runs.id, first!.id));
  expect(await managerSkips()).toBe(1);
  await s.context.db.update(runs).set({ source: "agent", agentId: other.id }).where(eq(runs.id, first!.id));
  await s.context.db.delete(agents).where(eq(agents.id, other.id));
  expect(await managerSkips()).toBe(0);
});

test("the best of three lists, two on one priority column, doesn't turn on the order they're read", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 27, 9, minute));
  const task = (t: Partial<Task>): Task => ({
    triggerId: "t",
    tableId: "a",
    priorityFieldId: "p",
    billing: "api",
    rowId: "r",
    rank: -1,
    waitingSince: at(0),
    ...t,
  });
  const high = { task: task({ rowId: "high", rank: -9, billing: "api", waitingSince: at(10) }) };
  const low = { task: task({ rowId: "low", rank: -1, billing: "subscription", waitingSince: at(0) }) };
  const other = { task: task({ rowId: "b", tableId: "b", billing: "api", waitingSince: at(5) }) };
  // high beats low (priority), other beats high (older), low beats other (subscription): low never wins over high.
  for (const order of [
    [high, low, other],
    [low, other, high],
    [other, high, low],
    [other, low, high],
  ])
    expect(bestCandidate(order)?.task.rowId).toBe("b");
});

test("a row's latest change declined since it was listed: its values carry declined work, so it says stopped and makes no Job", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  // Another Job's write of the row, its chain declined and its change matched as the decline does (`stopRoot`).
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await declineAt(s, first!.rootId!, first!.id);
  await s.update(row.id, { [s.priority.id]: 2 });
  await s.jobWrite(first!.id, row.id, { [s.priority.id]: 3 }, { rootId: first!.rootId });
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.stateOf(trigger.id, row.id)).toBe("stopped");
});

test("a change matched before any list watched it gets one root when taken: the lists' Jobs for it share one chain", async () => {
  const s = await setup(2);
  await s.create("Lead", 1);
  // Matched with nothing watching: no root yet.
  await s.scheduler.tick();
  expect((await s.context.db.select({ rootId: events.rootId }).from(events))[0]!.rootId).toBeNull();
  await s.list({ priorityFieldId: s.priority.id }, undefined);
  const other = await call(router.agents.create, { name: "Reviewer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await call(
    router.triggers.create,
    {
      agentId: other.id,
      name: "Review",
      instructions: "Review it.",
      config: { kind: "primitive", tableId: s.leads.id, operations: ["created", "updated"], take: {} },
    },
    { context: s.context },
  );
  const taken = await s.scheduler.tick();
  expect(taken).toHaveLength(2);
  const made = await s.context.db.select({ rootId: runs.rootId }).from(runs).where(inArray(runs.id, taken));
  expect(made[0]!.rootId).toBeTruthy();
  expect(made[1]!.rootId).toBe(made[0]!.rootId);
});

test("a Job the tick made before its picks holds its place: the list takes none of it", async () => {
  const s = await setup(1);
  await s.create("Lead", 1);
  await s.context.db.update(events).set({ processedAt: new Date() });
  await s.list();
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
      cause: { kind: "user", depth: 0 } as never,
      firing: { type: "button" } as never,
    }),
  );
  const createJob = (sp: Parameters<typeof s.engine.createJob>[0], input: Parameters<typeof s.engine.createJob>[1]) => s.engine.createJob(sp, input);
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date(), { madeThisTick: [made] }))).toEqual([]);
  expect(await s.context.db.transaction((tx) => takeOn(tx, s.harness.id, createJob, new Date()))).toHaveLength(1);
});

test("a done row changed while its trigger was off is taken again once the trigger is back on", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await s.end(first!);
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, row.id)).toBe("done");
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context });
  await s.update(row.id, { [s.priority.id]: 4 });
  // Matched while off: nothing listed it.
  await s.scheduler.tick();
  await call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Lead"]);
});

test("switched off and on while a row's Job goes on, the row isn't taken twice", async () => {
  const s = await setup(2);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  const config = { kind: "primitive" as const, tableId: s.leads.id, operations: ["created" as const, "updated" as const] };
  await call(router.triggers.update, { id: trigger.id, config }, { context: s.context });
  await call(router.triggers.update, { id: trigger.id, config: { ...config, take: {} } }, { context: s.context });
  expect(await s.stateOf(trigger.id, row.id)).toBe("taken");
  expect(await s.scheduler.tick()).toEqual([]);
  expect(first).toBeTruthy();
});

test("a row changed while its trigger was off and its Job still going waits again once that Job ends; the agent's own write doesn't", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context });
  await s.update(row.id, { [s.priority.id]: 4 });
  await s.scheduler.tick();
  await call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context });
  await s.end(first!);
  const [second] = await s.scheduler.tick();
  expect(await s.namesOf([second!])).toEqual(["Lead"]);
  await s.end(second!);
  await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, row.id)).toBe("done");
  // Its own Job's write while the trigger is off: no reason to take the row again.
  await call(router.triggers.update, { id: trigger.id, enabled: false }, { context: s.context });
  await s.jobWrite(second!, row.id, { [s.priority.id]: 5 });
  await call(router.triggers.update, { id: trigger.id, enabled: true }, { context: s.context });
  expect(await s.stateOf(trigger.id, row.id)).toBe("done");
});

test("rows seeded on hold and dropped before their changes are matched don't come back when they are", async () => {
  const s = await setup(2);
  // Changes not yet matched: no tick since.
  await s.create("A", 1);
  await s.create("B", 2);
  const trigger = await s.list();
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  expect(await call(router.triggers.dropWaiting, { id: trigger.id, expected: 2 }, { context: s.context })).toEqual({ items: 2 });
  // The tick matches those very changes: nothing is listed again.
  await s.scheduler.tick();
  await call(router.triggers.release, { id: trigger.id }, { context: s.context });
  expect(await s.scheduler.tick()).toEqual([]);
  // A later change of a dropped row puts it back.
  const [a] = (await call(router.rows.list, { tableId: s.leads.id }, { context: s.context })).rows.filter((r) => r.values[s.name.id] === "A");
  await s.update(a!.id, { [s.priority.id]: 5 });
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["A"]);
});

test("a row holding a value a paused Job wrote is no candidate: the rows behind it go", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const held = await s.create("Held", 9);
  await s.scheduler.tick();
  const [first] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id));
  await s.end(first!.id);
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  await s.context.db.update(runs).set({ agentId: other.id }).where(eq(runs.id, first!.id));
  await s.jobWrite(first!.id, held.id, { [s.priority.id]: 9 }, { rootId: first!.rootId });
  await s.context.db.update(roots).set({ state: "paused" }).where(eq(roots.id, first!.rootId!));
  // A person's edit of another field puts it back on the list, the paused value still in it.
  await s.update(held.id, { [s.name.id]: "Held, renamed" });
  await s.create("Next", 1);
  expect(await s.namesOf(await s.scheduler.tick())).toEqual(["Next"]);
  expect(await s.stateOf(trigger.id, held.id)).toBe("waiting");
});

test("edits, the agent's own writes, picks, ends, holds and drops in any order: a row is taken once for each change made since its last decision", async () => {
  // The rule, kept by hand: a row waits when someone other than the agent changed it since its last decision (none: since ever).
  for (const seed of Array.from({ length: 12 }, (_, i) => i + 1)) {
    const s = await setup(10);
    const trigger = await s.list();
    await call(router.triggers.update, { id: trigger.id, rateCap: 1000 }, { context: s.context });
    const rows = [await s.create("R0", 1), await s.create("R1", 2), await s.create("R2", 3)];
    const changed = rows.map(() => true);
    const running = new Map<number, string>();
    let held = false;
    let next = seed;
    const random = (n: number) => {
      next = (next * 1103515245 + 12345) % 2147483648;
      return next % n;
    };
    const waitingNow = () => rows.flatMap((_, i) => (changed[i] && !running.has(i) ? [i] : []));
    const steps: string[] = [];
    for (let step = 0; step < 25; step++) {
      const i = random(rows.length);
      const op = ["edit", "edit", "own", "tick", "tick", "end", "hold", "drop", "release"][random(9)]!;
      steps.push(`${op}:${i}`);
      const where = `seed ${seed}, ${steps.join(" ")}`;
      if (op === "edit") {
        await s.update(rows[i]!.id, { [s.priority.id]: random(100) });
        changed[i] = true;
      } else if (op === "own") {
        // A write by one of the agent's own Jobs, on any row: it puts none back.
        const [own] = await s.context.db.select({ id: runs.id, rootId: runs.rootId }).from(runs).where(eq(runs.triggerId, trigger.id)).limit(1);
        if (own) await s.jobWrite(own.id, rows[i]!.id, { [s.priority.id]: random(100) }, { rootId: own.rootId });
      } else if (op === "tick") {
        const made = await s.scheduler.tick();
        const expected = held ? [] : waitingNow();
        expect((await s.namesOf(made)).sort(), where).toEqual(expected.map((r) => `R${r}`));
        for (const r of expected) {
          changed[r] = false;
          running.set(r, made[(await s.namesOf(made)).indexOf(`R${r}`)]!);
        }
      } else if (op === "end") {
        for (const runId of running.values()) await s.end(runId, random(2) ? "result" : "error");
        running.clear();
      } else if (op === "hold" && !held) {
        await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
        held = true;
      } else if (op === "drop" && held) {
        const waiting = waitingNow();
        expect(await call(router.triggers.dropWaiting, { id: trigger.id, expected: waiting.length }, { context: s.context }), where).toEqual({
          items: waiting.length,
        });
        for (const r of waiting) changed[r] = false;
      } else if (op === "release" && held) {
        await call(router.triggers.release, { id: trigger.id }, { context: s.context });
        held = false;
      }
    }
  }
}, 120_000);

test("a list on a managers-only table: a member who can't open the table sees nothing of what waits on it", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  // One taken before the table is marked: the list's history.
  await s.create("Old", 1);
  expect(await s.scheduler.tick()).toHaveLength(1);
  await call(router.triggers.hold, { id: trigger.id }, { context: s.context });
  await s.create("Lead", 1);
  await s.scheduler.tick();
  await call(router.tables.setManagersOnly, { id: s.leads.id, managersOnly: true }, { context: s.context });
  const seen = async (context: typeof s.context) => (await call(router.triggers.list, { agentId: s.agent.id }, { context })).find((t) => t.id === trigger.id);
  expect(await seen(s.context)).toMatchObject({ waiting: 1 });
  const member = await personContext(s.context, "mem", "member");
  const theirs = await seen(member);
  expect(theirs).toBeDefined();
  expect(theirs).not.toHaveProperty("waiting");
  expect(theirs).not.toHaveProperty("oldestWaiting");
  expect(theirs).toMatchObject({ lastEvents: [] });
  // Nor its conditions, which name its fields and the values they are compared with.
  expect((await seen(s.context))?.config).toHaveProperty("conditions");
  expect(theirs?.config).not.toHaveProperty("conditions");
  // Nor how many a change leaving Take next would drop, as a proposal's card says.
  const leaving = { config: { kind: "primitive" as const, tableId: s.leads.id, operations: ["created" as const] } };
  expect(await wouldDrop({ db: s.context.db, ownerId: s.context.ownerId }, s.context.workspaceId, trigger.id, leaving)).toBe(1);
  expect(await wouldDrop({ db: member.db, ownerId: member.ownerId }, s.context.workspaceId, trigger.id, leaving)).toBe(0);
  expect(await wouldDrop({ db: s.context.db, ownerId: s.context.ownerId }, s.context.workspaceId, trigger.id, null)).toBe(1);
  expect(await wouldDrop({ db: s.context.db, ownerId: s.context.ownerId }, s.context.workspaceId, trigger.id, { enabled: false })).toBe(0);
  // Moved to a table they can open, it still keeps the hidden table's history: none of it is theirs.
  const open = await call(router.tables.create, { name: "Open" }, { context: s.context });
  await call(router.tables.setPrimitive, { id: open.id, primitive: true }, { context: s.context });
  const moved = { kind: "primitive" as const, tableId: open.id, operations: ["created" as const], take: {} };
  await call(router.triggers.update, { id: trigger.id, config: moved }, { context: s.context });
  expect((await seen(s.context))?.lastEvents).toHaveLength(1);
  expect(await seen(member)).toMatchObject({ lastEvents: [] });
});

test("a managers-only Job a list took, failed and run again by a manager, makes a managers' record again", async () => {
  const s = await setup(1);
  await s.list();
  await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  // As a managers-only Job's value still in the row marks it: nothing of its change says so.
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, first!));
  await s.end(first!, "error");
  const { runId } = await call(router.jobs.rerun, { runId: first! }, { context: s.context });
  expect((await s.context.db.select({ m: runs.managersOnly }).from(runs).where(eq(runs.id, runId)))[0]!.m).toBe(true);
});

test("what a Job used goes to the Job a list starts on a row it wrote, and to its rerun", async () => {
  const s = await setup(1);
  await s.list();
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await s.context.db.insert(runLimits).values({ runId: first!, itemType: "agent", itemId: "agent_gone" });
  const limitsOf = async (runId: string) => (await s.context.db.select().from(runLimits).where(eq(runLimits.runId, runId))).map((l) => l.itemId);
  // Its value written in the row, still there when a person's edit of another field puts the row back: the next Job the
  // list starts on it works on what it wrote.
  await s.jobWrite(first!, row.id, { [s.priority.id]: 9 });
  await s.end(first!);
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(row.id, { [s.name.id]: "Lead, again" });
  const [next] = await s.scheduler.tick();
  expect(next).toBeDefined();
  expect(await limitsOf(next!)).toEqual(["agent_gone"]);
  // Run again: its input may hold what it read.
  await s.end(next!, "error");
  const { runId: again } = await call(router.jobs.rerun, { runId: next! }, { context: s.context });
  expect(await limitsOf(again)).toEqual(["agent_gone"]);
});

test("a failed Job's row is retried once: Take again refuses a Job run again, and Run again a row taken again", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  const a = await s.create("A", 2);
  const b = await s.create("B", 1);
  const [first] = await s.scheduler.tick();
  await s.end(first!, "error");
  const [second] = await s.scheduler.tick();
  expect(await s.stateOf(trigger.id, a.id)).toBe("failed");
  const { runId: again } = await call(router.jobs.rerun, { runId: first! }, { context: s.context });
  await expect(call(router.triggers.takeAgain, { id: trigger.id, rowId: a.id }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  // The row is the new Job's now: taken by it, and not taken again for an edit while it goes.
  expect((await s.context.db.select().from(takeRows).where(eq(takeRows.rowId, a.id)))[0]).toMatchObject({ state: "taken", runId: again });
  await s.update(a.id, { [s.name.id]: "A, renamed" });
  await s.end(second!, "error");
  await s.scheduler.tick();
  expect(await call(router.triggers.takeAgain, { id: trigger.id, rowId: b.id }, { context: s.context })).toEqual({ ok: true });
  await expect(call(router.jobs.rerun, { runId: second! }, { context: s.context })).rejects.toThrow();
});

test("a Job that takes a row is marked when it is created: a checkpoint reached as it is made asks only whom that mark lets", async () => {
  const s = await setup(1);
  const trigger = await s.list();
  // The list is a member's; the row then holds what a managers-only Job wrote.
  await personContext(s.context, "user_mem", "member");
  await s.context.db.update(triggers).set({ ownerId: "user_mem" }).where(eq(triggers.id, trigger.id));
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await s.end(first!);
  const [writer] = await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, first!)).returning({ rootId: runs.rootId });
  await s.jobWrite(first!, row.id, { [s.priority.id]: 7 }, { rootId: writer!.rootId });
  await s.update(row.id, { [s.name.id]: "Lead, renamed" });
  await s.context.db.insert(workspaceSettings).values({ workspaceId: s.context.workspaceId, checkpoint: 1 });
  await s.scheduler.tick();
  const asked = await s.context.db
    .select({ addresseeId: questions.addresseeId })
    .from(questions)
    .where(and(isNotNull(questions.rootId), eq(questions.status, "pending")));
  expect(asked).toHaveLength(1);
  expect(asked[0]!.addresseeId).not.toBe("user_mem");
});

test("the managers-only mark comes from the row as it is: a managers-only Job's value still in it marks the Job, whoever changed it last", async () => {
  const s = await setup(1);
  await s.list();
  const row = await s.create("Lead", 1);
  const [first] = await s.scheduler.tick();
  await s.end(first!);
  // Another agent's managers-only Job writes the priority; then a person renames the row.
  const other = await call(router.agents.create, { name: "Writer", harnessId: s.harness.id, systemPrompt: "", bundles: ["data"] }, { context: s.context });
  const [writer] = await s.context.db.update(runs).set({ agentId: other.id, managersOnly: true }).where(eq(runs.id, first!)).returning({ rootId: runs.rootId });
  await s.jobWrite(first!, row.id, { [s.priority.id]: 7 }, { rootId: writer!.rootId });
  await s.update(row.id, { [s.name.id]: "Lead, renamed" });
  const [marked] = await s.scheduler.tick();
  expect((await s.context.db.select({ m: runs.managersOnly }).from(runs).where(eq(runs.id, marked!)))[0]!.m).toBe(true);
  // A person sets the priority: nothing of that Job is left in the row, and the next Job is no managers' record.
  await s.end(marked!);
  await s.update(row.id, { [s.priority.id]: 3 });
  const [plain] = await s.scheduler.tick();
  expect((await s.context.db.select({ m: runs.managersOnly }).from(runs).where(eq(runs.id, plain!)))[0]!.m).toBe(false);
});
