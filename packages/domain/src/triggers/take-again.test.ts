import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, harnesses, runs, takeRows } from "../db/schema.ts";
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
  return { context, trigger, leads, priority, create, scheduler: new Scheduler(context.db, engine) };
}

const stateOf = async (s: Awaited<ReturnType<typeof setup>>, rowId: string) =>
  (
    await s.context.db
      .select()
      .from(takeRows)
      .where(and(eq(takeRows.triggerId, s.trigger.id), eq(takeRows.rowId, rowId)))
  )[0]?.state;

test("Take again puts a failed row back on the list, waiting from now, recorded in Audit; a row not ended is refused", async () => {
  const s = await setup();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  await expect(call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  await s.context.db.update(takeRows).set({ state: "failed" }).where(eq(takeRows.rowId, row.id));
  expect(await call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: s.context })).toEqual({ ok: true });
  expect(await stateOf(s, row.id)).toBe("waiting");
  const [recorded] = await s.context.db.select().from(audit).where(eq(audit.action, "trigger.takenAgain"));
  expect(recorded).toMatchObject({ resourceType: "trigger", resourceId: s.trigger.id, details: { items: 1 } });
  // Failed again, then deleted: refused, and left as it ended.
  await s.context.db.update(takeRows).set({ state: "failed" }).where(eq(takeRows.rowId, row.id));
  await call(router.rows.delete, { ids: [row.id] }, { context: s.context });
  await expect(call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await stateOf(s, row.id)).toBe("failed");
});

test("a row whose Job is managers-only is taken again by a manager, and refused to a member as a row not ended is", async () => {
  const s = await setup();
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  await s.context.db.update(takeRows).set({ state: "failed" }).where(eq(takeRows.rowId, row.id));
  await s.context.db.update(runs).set({ managersOnly: true });
  const member = await personContext(s.context, "member", "member");
  await expect(call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: member })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await stateOf(s, row.id)).toBe("failed");
  expect(await call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: s.context })).toEqual({ ok: true });
});

test("a private trigger's row is taken again by its owner only; a Read-only person is refused", async () => {
  const s = await setup("private");
  const row = await s.create("Lead", 1);
  await s.scheduler.tick();
  await s.context.db.update(takeRows).set({ state: "stopped" }).where(eq(takeRows.rowId, row.id));
  const member = await personContext(s.context, "member", "member");
  await expect(call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: member })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const reader = await personContext(s.context, "reader", "reader");
  await expect(call(router.triggers.takeAgain, { id: s.trigger.id, rowId: row.id }, { context: reader })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await stateOf(s, row.id)).toBe("stopped");
});

test("the count before switching: rows a change names that match the conditions now", async () => {
  const s = await setup();
  await s.create("Low", 1);
  await s.create("High", 5);
  expect(await call(router.triggers.listCount, { tableId: s.leads.id }, { context: s.context })).toEqual({ rows: 2 });
  const high = [{ fieldId: s.priority.id, op: ">" as const, value: "3" }];
  expect(await call(router.triggers.listCount, { tableId: s.leads.id, conditions: high as never }, { context: s.context })).toEqual({ rows: 1 });
  await expect(call(router.triggers.listCount, { tableId: "table_other" }, { context: s.context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});
