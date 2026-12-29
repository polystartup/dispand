import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { harnesses, runs } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";

/** Leads (primitive, Priority a number), an agent with one place, a Take next trigger on it, and a scheduler. */
async function setup(access: "workspace" | "private" = "workspace") {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  await context.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Researcher", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const leads = await call(router.tables.create, { name: "Leads" }, { context });
  const name = (await call(router.tables.get, { id: leads.id }, { context })).fields[0]!;
  const priority = await call(router.fields.create, { tableId: leads.id, name: "Priority", type: "number" }, { context });
  await call(router.tables.setPrimitive, { id: leads.id, primitive: true }, { context });
  const create = (n: string, p: number) => call(router.rows.create, { tableId: leads.id, values: { [name.id]: n, [priority.id]: p } as never }, { context });
  const rows = [await create("Low", 1), await create("High", 3), await create("Mid", 2)];
  const trigger = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "Research",
      instructions: "Research the lead.",
      access,
      config: { kind: "primitive", tableId: leads.id, operations: ["created", "updated"], take: { priorityFieldId: priority.id } },
    },
    { context },
  );
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  return { context, trigger, rows, scheduler: new Scheduler(context.db, engine) };
}

test("the list shows waiting rows in the pick's order, the taken one, and why the rest wait: the one place is in use", async () => {
  const s = await setup();
  const [low, high, mid] = s.rows;
  const before = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(before.on && before.waiting.map((w) => [w.rowId, w.position])).toEqual([
    [high!.id, 1],
    [mid!.id, 2],
    [low!.id, 3],
  ]);
  expect(before.on && before.decision).toBeNull();
  await s.scheduler.tick();
  // The pick that took the one place says it is in use, not idle.
  const took = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(took.on && took.decision).toMatchObject({ outcome: "took", places: 1, working: 1 });
  // The next tick finds the place taken: the list says so, with the counts and no Job id.
  await s.scheduler.tick();
  const after = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  if (!after.on) throw new Error("not a list");
  expect(after.taken.map((t) => t.rowId)).toEqual([high!.id]);
  expect(after.waiting.map((w) => w.rowId)).toEqual([mid!.id, low!.id]);
  expect(after.decision).toMatchObject({ outcome: "full", places: 1, working: 1 });
  expect(JSON.stringify(after)).not.toMatch(/run_/);
});

test("each row listed is named by the server as its table names it; a row with nothing in its first field has no name", async () => {
  const s = await setup();
  const [low, high, mid] = s.rows;
  const tableId = (s.trigger.config as { tableId: string }).tableId;
  const blank = await call(router.rows.create, { tableId, values: {} }, { context: s.context });
  const list = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  if (!list.on) throw new Error("not a list");
  expect(list.waiting.map((w) => w.rowId)).toContain(blank.id);
  expect(list.labels).toEqual({ [low!.id]: "Low", [high!.id]: "High", [mid!.id]: "Mid" });
  // The longest wait of the whole list, as old as its oldest row's.
  expect(list.oldest?.getTime()).toBe(Math.min(...list.waiting.map((w) => w.waitingSince.getTime())));
});

test("a row whose Job ended is listed as ended; behind a step queued on the runner the list says other work goes first", async () => {
  const s = await setup();
  const [low, high, mid] = s.rows;
  const [first] = await s.scheduler.tick();
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, first!));
  await s.scheduler.tick();
  const ended = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  if (!ended.on) throw new Error("not a list");
  expect(ended.ended.map((e) => [e.rowId, e.state])).toEqual([[high!.id, "done"]]);
  // A step queued on the agent's harness goes before any row: the list says so, whatever its places. The harness is the
  // Job's step's: its trigger step has none, and which of the two an unordered read gives first is the table's to say.
  await s.context.db.execute(sql`insert into step_runs (id, run_id, node_id, status, harness_id, queued_at, queue_class)
    select 'step_queued', ${first!}, 'n_queued', 'pending', s.harness_id, now(), 'new' from step_runs s where s.run_id = ${first!} and s.harness_id is not null`);
  await s.scheduler.tick();
  const queued = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(queued.on && queued.decision).toMatchObject({ outcome: "queued" });
  expect(queued.on && queued.waiting.map((w) => w.rowId)).toEqual([mid!.id, low!.id]);
});

test("a trigger that starts a Job per change, or isn't on a table, has no list", async () => {
  const s = await setup();
  const { agentId } = s.trigger;
  const each = await call(
    router.triggers.create,
    {
      agentId,
      name: "Each",
      instructions: "Go.",
      config: { kind: "primitive", tableId: s.trigger.config.kind === "primitive" ? s.trigger.config.tableId : "", operations: ["created"] },
    },
    { context: s.context },
  );
  const manual = await call(router.triggers.create, { agentId, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } } as never, {
    context: s.context,
  });
  for (const { id } of [each, manual]) expect(await call(router.triggers.workList, { id }, { context: s.context })).toEqual({ on: false });
});

test("a private trigger's list is its owner's: another member, a manager included, is told it doesn't exist", async () => {
  const s = await setup("private");
  for (const role of ["member", "manager"] as const) {
    const other = await personContext(s.context, `other-${role}`, role);
    await expect(call(router.triggers.workList, { id: s.trigger.id }, { context: other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
});

test("a Read-only person, who sees no trigger, is refused its list as every trigger read refuses them", async () => {
  const s = await setup();
  const reader = await personContext(s.context, "reader", "reader");
  await expect(call(router.triggers.workList, { id: s.trigger.id }, { context: reader })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("a row's Job state is shown only to who may read that Job: a managers-only Job's row is not listed for a member", async () => {
  const s = await setup();
  const [, high] = s.rows;
  await s.scheduler.tick();
  await s.context.db.update(runs).set({ managersOnly: true });
  const member = await personContext(s.context, "member", "member");
  const seen = await call(router.triggers.workList, { id: s.trigger.id }, { context: member });
  expect(seen.on && seen.taken).toEqual([]);
  const owner = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(owner.on && owner.taken.map((t) => t.rowId)).toEqual([high!.id]);
  // Its Job deleted, as retention does, who may read it can't be told: nobody sees the row's state.
  await s.context.db.delete(runs);
  const gone = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(gone.on && gone.taken).toEqual([]);
});

test("rows of a table the agent wasn't given wait with notGiven; to whoever may not open the table, the list answers as opening the table does", async () => {
  const s = await setup();
  const tableId = s.trigger.config.kind === "primitive" ? s.trigger.config.tableId : "";
  // Only managers open it now, and the agent's All tables leaves such a table out: it must be named.
  await call(router.tables.setManagersOnly, { id: tableId, managersOnly: true }, { context: s.context });
  await s.scheduler.tick();
  const list = await call(router.triggers.workList, { id: s.trigger.id }, { context: s.context });
  expect(list.on && list.decision).toMatchObject({ outcome: "refused", notGiven: true });
  expect(list.on && list.rule).toBe(false);
  const member = await personContext(s.context, "member", "member");
  const opened = await call(router.tables.get, { id: tableId }, { context: member }).catch((e: unknown) => e);
  const listed = await call(router.triggers.workList, { id: s.trigger.id }, { context: member }).catch((e: unknown) => e);
  expect(listed).toMatchObject({ code: "NOT_FOUND" });
  expect({ ...(listed as object), message: (listed as Error).message }).toMatchObject({ ...(opened as object), message: (opened as Error).message });
});
