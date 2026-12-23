import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { eventFires } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import type { Filter } from "../data/query.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { Scheduler } from "./scheduler.ts";

/** Invoices (primitive: Name, Status as Draft/Approved, Amount), an agent with `data` on it, a scheduler. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const invoices = await call(router.tables.create, { name: "Invoices" }, { context });
  const name = (await call(router.tables.get, { id: invoices.id }, { context })).fields[0]!;
  const choices = [
    { id: "draft", label: "Draft" },
    { id: "approved", label: "Approved" },
  ];
  const status = await call(router.fields.create, { tableId: invoices.id, name: "Status", type: "single-select", choices }, { context });
  const amount = await call(router.fields.create, { tableId: invoices.id, name: "Amount", type: "number" }, { context });
  await call(router.tables.setPrimitive, { id: invoices.id, primitive: true }, { context });
  const engine = new Engine(context.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const scheduler = new Scheduler(context.db, engine);
  const watch = (operations: ("created" | "updated" | "deleted")[], conditions: Filter[], fields?: string[]) =>
    call(
      router.triggers.create,
      {
        agentId: clerk.id,
        name: "Approved",
        instructions: "Pay it.",
        config: { kind: "primitive", tableId: invoices.id, operations, conditions, ...(fields ? { fields } : {}) },
      },
      { context },
    );
  const create = (values: Record<string, unknown>) => call(router.rows.create, { tableId: invoices.id, values: values as never }, { context });
  const update = (id: string, values: Record<string, unknown>) => call(router.rows.update, { id, values: values as never }, { context });
  const firesOf = (triggerId: string) => context.db.select().from(eventFires).where(eq(eventFires.triggerId, triggerId));
  return { context, invoices, name, status, amount, scheduler, watch, create, update, firesOf };
}

test("with Status as the field watched and Status is Approved, a change starts a Job only when Status becomes Approved", async () => {
  const s = await setup();
  const trigger = await s.watch(["created", "updated"], [{ fieldId: s.status.id, op: "is", value: "Approved" }], [s.status.id]);
  const row = await s.create({ [s.name.id]: "INV-1", [s.status.id]: "draft" });
  await s.update(row.id, { [s.amount.id]: 120 });
  expect(await s.scheduler.tick()).toEqual([]);
  await s.update(row.id, { [s.status.id]: "approved" });
  expect(await s.scheduler.tick()).toHaveLength(1);
  // A change that doesn't match leaves no trace: one fire, the one that started.
  expect((await s.firesOf(trigger.id)).map((f) => f.status)).toEqual(["started"]);
});

test("every condition must hold, on the row as it is when the change is matched, or on a deleted row's last values", async () => {
  const s = await setup();
  const conditions: Filter[] = [
    { fieldId: s.status.id, op: "is", value: "Approved" },
    { fieldId: s.amount.id, op: ">", value: "100" },
  ];
  const trigger = await s.watch(["created", "deleted"], conditions);
  await s.create({ [s.status.id]: "approved", [s.amount.id]: 50 });
  const big = await s.create({ [s.status.id]: "approved", [s.amount.id]: 500 });
  expect(await s.scheduler.tick()).toHaveLength(1);
  await call(router.rows.delete, { ids: [big.id] }, { context: s.context });
  expect(await s.scheduler.tick()).toHaveLength(1);
  // Created, then changed before the change was matched: read as it is now.
  const late = await s.create({ [s.status.id]: "approved", [s.amount.id]: 500 });
  await s.update(late.id, { [s.status.id]: "draft" });
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await s.firesOf(trigger.id)).toHaveLength(2);
});

test("a condition its table no longer fits starts nothing and shows on the trigger; one that never fitted is refused", async () => {
  const s = await setup();
  const trigger = await s.watch(["updated"], [{ fieldId: s.amount.id, op: ">", value: "100" }]);
  expect(trigger.conditionProblem).toBeNull();
  const row = await s.create({ [s.amount.id]: 5 });
  await call(router.fields.delete, { id: s.amount.id }, { context: s.context });
  await s.update(row.id, { [s.name.id]: "INV-2" });
  expect(await s.scheduler.tick()).toEqual([]);
  const now = await call(router.triggers.get, { id: trigger.id }, { context: s.context });
  expect(JSON.parse(now.conditionProblem!)).toMatchObject({ key: "data.query.fieldGone" });
  await expect(s.watch(["updated"], [{ fieldId: s.status.id, op: ">", value: "1" }])).rejects.toMatchObject({ data: { key: "data.query.notFilterable" } });
  await expect(s.watch(["updated"], [{ fieldId: s.status.id, op: "is", value: "Paid" }])).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
