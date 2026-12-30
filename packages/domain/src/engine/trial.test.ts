import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { audit, eventFires, events, pollItems, polls, runners, runs, subscriptionEnrollments, triggerFires } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext, personContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { isSteered } from "./steering.ts";

const NOW = new Date("2026-11-12T09:00:00Z");

/** An agent holding a mail tool whose read-only `list_mail` returns two items, and the owner's context on a fixed clock. */
async function setup() {
  const server = await startFakeMcp([
    {
      name: "list_mail",
      annotations: { readOnlyHint: true },
      call: () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              value: [
                { id: "m1", subject: "Invoice" },
                { id: "m2", subject: "Lunch" },
              ],
            }),
          },
        ],
      }),
    },
  ]);
  onTestFinished(() => server.close());
  const context = { ...(await ownerContext()), now: () => NOW };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context });
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  return { context, tool, clerk, runOf, runnerId, harness };
}

test("trying a schedule that is off starts one Job now, a trial, steered from its start, and leaves the trigger off and unfired", async () => {
  const { context, clerk, runOf } = await setup();
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "File the mail.", config, enabled: false },
    { context },
  );
  expect(trigger.tryRefused).toBeNull();
  const { runId } = await call(router.jobs.try, { triggerId: trigger.id }, { context });
  const run = await runOf(runId);
  expect(run).toMatchObject({ ownerId: context.ownerId, triggerId: trigger.id, trigger: { type: "schedule", scheduledFor: NOW.toISOString(), trial: true } });
  expect(await isSteered(context.db, runId)).toBe(true);
  const [steered] = await context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.steered"), eq(audit.jobId, runId)));
  expect(steered!.details).toEqual({ reason: "trial" });
  expect(await context.db.select().from(triggerFires)).toEqual([]);
  expect((await call(router.triggers.get, { id: trigger.id }, { context })).enabled).toBe(false);
  // Its lists tag it a trial.
  expect((await call(router.runs.list, { agentId: clerk.id }, { context })).find((r) => r.id === runId)).toMatchObject({ trial: true });
});

test("trying a poll starts one trial on an item a read finds now, the one picked or the first, and records no poll or item", async () => {
  const { context, clerk, tool, runOf } = await setup();
  const config = { kind: "poll" as const, toolId: tool.id, action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 };
  const trigger = await call(router.triggers.create, { agentId: clerk.id, name: "New mail", instructions: "Triage it.", config, enabled: false }, { context });
  const first = await call(router.jobs.try, { triggerId: trigger.id }, { context });
  expect((await runOf(first.runId)).trigger).toMatchObject({ type: "poll", itemId: "m1", trial: true, outputs: { item_id: "m1" } });
  const picked = await call(router.jobs.try, { triggerId: trigger.id, itemId: "m2" }, { context });
  expect((await runOf(picked.runId)).trigger).toMatchObject({ type: "poll", itemId: "m2", trial: true });
  await expect(call(router.jobs.try, { triggerId: trigger.id, itemId: "gone" }, { context })).rejects.toMatchObject({ data: { key: "jobs.tryNoItem" } });
  for (const table of [polls, pollItems]) expect(await context.db.select().from(table)).toEqual([]);
  const reads = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "poll.run"));
  expect(reads.map((r) => r.details)).toEqual(Array(3).fill(expect.objectContaining({ triggerId: trigger.id, status: "tried", found: 2 })));
});

test("only a schedule or a poll can be tried", async () => {
  const { context, clerk } = await setup();
  const button = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  expect(button).not.toHaveProperty("tryRefused");
  await expect(call(router.jobs.try, { triggerId: button.id }, { context })).rejects.toMatchObject({ data: { key: "jobs.tryKinds" } });
});

test("a runner too old for a steered start refuses a trial, and the trigger says why before anyone presses", async () => {
  const { context, clerk, runnerId } = await setup();
  await context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL - 1 })
    .where(eq(runners.id, runnerId));
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "File the mail.", config, enabled: false },
    { context },
  );
  expect(JSON.parse(trigger.tryRefused!)).toEqual({ key: "triggers.try.oldRunner" });
  await expect(call(router.jobs.try, { triggerId: trigger.id }, { context })).rejects.toMatchObject({ data: { key: "triggers.try.oldRunner" } });
  expect(await context.db.select().from(runs)).toEqual([]);
});

test("a Table change is tried on a recorded change it watches and whose row meets its conditions now; one they refuse isn't offered or tried", async () => {
  const { context, harness, runOf } = await setup();
  const invoices = await call(router.tables.create, { name: "Invoices" }, { context });
  const choices = [
    { id: "draft", label: "Draft" },
    { id: "approved", label: "Approved" },
  ];
  const status = await call(router.fields.create, { tableId: invoices.id, name: "Status", type: "single-select", choices }, { context });
  await call(router.tables.setPrimitive, { id: invoices.id, primitive: true }, { context });
  const keeper = await call(router.agents.create, { name: "Keeper", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const config = {
    kind: "primitive" as const,
    tableId: invoices.id,
    operations: ["updated" as const],
    fields: [status.id],
    conditions: [{ fieldId: status.id, op: "is" as const, value: "approved" }],
  };
  const trigger = await call(router.triggers.create, { agentId: keeper.id, name: "Approved", instructions: "Chase it.", config, enabled: false }, { context });
  expect(trigger.tryRefused).toBeNull();
  const create = (values: Record<string, unknown>) => call(router.rows.create, { tableId: invoices.id, values: values as never }, { context });
  const update = (id: string, values: Record<string, unknown>) => call(router.rows.update, { id, values: values as never }, { context });
  const approved = await create({ [status.id]: "draft" });
  await update(approved.id, { [status.id]: "approved" });
  const draft = await create({ [status.id]: "approved" });
  await update(draft.id, { [status.id]: "draft" });

  // Only the change to the row still approved: not the creations (not watched), nor the row now back to draft.
  const changes = await call(router.jobs.tryChanges, { triggerId: trigger.id }, { context });
  expect(changes).toMatchObject([{ operation: "updated", fields: ["Status"] }]);
  const [refused] = await context.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.rowId, draft.id), eq(events.operation, "updated")));
  await expect(call(router.jobs.try, { triggerId: trigger.id, eventId: refused!.id }, { context })).rejects.toMatchObject({
    data: { key: "jobs.tryNoChange" },
  });
  await expect(call(router.jobs.try, { triggerId: trigger.id }, { context })).rejects.toMatchObject({ data: { key: "jobs.tryNoChange" } });

  const { runId } = await call(router.jobs.try, { triggerId: trigger.id, eventId: changes[0]!.eventId }, { context });
  expect(await runOf(runId)).toMatchObject({
    triggerId: trigger.id,
    trigger: { type: "event", eventId: changes[0]!.eventId, trial: true, outputs: { row_id: approved.id, operation: "updated" } },
  });
  expect(await isSteered(context.db, runId)).toBe(true);
  // The trigger stays off and fired on nothing.
  expect(await context.db.select().from(eventFires)).toEqual([]);
  expect((await call(router.triggers.get, { id: trigger.id }, { context })).enabled).toBe(false);

  // A creation meets them on the values it was made with: only the row created approved.
  const created = await call(
    router.triggers.create,
    { agentId: keeper.id, name: "Approved at creation", instructions: "Chase it.", config: { ...config, operations: ["created" as const] }, enabled: false },
    { context },
  );
  const [made] = await context.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.rowId, draft.id), eq(events.operation, "created")));
  expect((await call(router.jobs.tryChanges, { triggerId: created.id }, { context })).map((c) => c.eventId)).toEqual([made!.id]);

  // On a table only managers open, given by name, the trial is marked as its rows are: a member reads none of it.
  expect(await runOf(runId)).toMatchObject({ managersOnly: false });
  await call(router.tables.setManagersOnly, { id: invoices.id, managersOnly: true }, { context });
  const named = { name: "Keeper", harnessId: harness.id, systemPrompt: "", skillPackageIds: [], toolIds: [], bundles: ["data" as const] };
  await call(router.agents.update, { ...named, id: keeper.id, dataTables: [invoices.id] }, { context });
  const marked = await call(router.jobs.try, { triggerId: trigger.id, eventId: changes[0]!.eventId }, { context });
  expect(await runOf(marked.runId)).toMatchObject({ managersOnly: true });
  // Opened again, a change a managers' record wrote stays theirs when tried again.
  await call(router.tables.setManagersOnly, { id: invoices.id, managersOnly: false }, { context });
  await context.db
    .update(events)
    .set({ actor: { type: "job", runId: marked.runId } })
    .where(eq(events.id, changes[0]!.eventId));
  const again = await call(router.jobs.try, { triggerId: trigger.id, eventId: changes[0]!.eventId }, { context });
  expect(await runOf(again.runId)).toMatchObject({ managersOnly: true });
});

test("on a runner that serves only its subscribers' own work, a person with a subscription enrolled there may try, and anyone else is told why not", async () => {
  const { context, clerk, runnerId } = await setup();
  const pat = await personContext(context, "pat", "member");
  await context.db
    .insert(subscriptionEnrollments)
    .values({ id: "enr_1", workspaceId: context.workspaceId, runnerId, userId: "pat", harness: "claude-code", identity: `sha256:${"a".repeat(64)}` });
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "File the mail.", config, enabled: false },
    { context },
  );
  expect((await call(router.triggers.get, { id: trigger.id }, { context: pat })).tryRefused).toBeNull();
  const { runId } = await call(router.jobs.try, { triggerId: trigger.id }, { context: pat });
  expect(await isSteered(context.db, runId)).toBe(true);
  expect(JSON.parse(trigger.tryRefused!)).toEqual({ key: "triggers.try.personalOnly" });
  await expect(call(router.jobs.try, { triggerId: trigger.id }, { context })).rejects.toMatchObject({ data: { key: "triggers.try.personalOnly" } });
});
