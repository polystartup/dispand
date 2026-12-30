import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { eventFires, events, pollItems, polls, runs, triggerFires, triggers } from "../db/schema.ts";
import { recordScopes } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";

/**
 * An agent, a table it watches, and `add`, which gives it a trigger of every kind a person sees as theirs (a button, a chat, a
 * schedule, a change of the table, a webhook, a poll), each with a Job it started and its latest fire, event, poll or delivery
 * waiting, held by its owner and changed by them; and `statements`, what a list of them sends, as the web app calls it.
 */
async function fixture() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: owner });
  const table = await call(router.tables.create, { name: "Clients" }, { context: owner });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: owner });
  const { db, workspaceId, ownerId } = owner;
  let n = 0;
  const made = (config: object) =>
    call(router.triggers.create, { agentId: agent.id, name: `T${++n}`, instructions: "Go", config } as never, { context: owner });
  const add = async () => {
    const ids = [
      (await made({ kind: "manual", placement: "button" })).id,
      (await made({ kind: "manual", placement: "chat" })).id,
      (await made({ kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" })).id,
      (await made({ kind: "primitive", tableId: table.id, operations: ["created"] })).id,
      (await made({ kind: "webhook" })).id,
    ];
    const [schedule, change, hook] = ids.slice(2);
    // A poll, straight into the table: it reads a tool the fixture hasn't.
    const [base] = await db.select().from(triggers).where(eq(triggers.id, schedule!));
    const poll = `trigger_poll_${n}`;
    const config = { kind: "poll", toolId: "tool_x", action: "list", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
    await db.insert(triggers).values({ ...base!, id: poll, name: `T${++n}`, kind: "poll", config } as never);
    for (const id of [...ids, poll]) {
      await db
        .insert(runs)
        .values({ id: `run_${id}`, workspaceId, ownerId, source: "agent", version: 1, agentId: agent.id, status: "succeeded", triggerId: id });
      await db.update(triggers).set({ heldAt: new Date(), heldBy: ownerId, changedBy: ownerId }).where(eq(triggers.id, id));
    }
    await db
      .insert(triggerFires)
      .values({ id: `fire_${schedule}`, triggerId: schedule!, scheduledFor: new Date(), status: "started", runId: `run_${schedule}` });
    const event = {
      workspaceId,
      tableId: table.id,
      operation: "created" as const,
      rowId: "r",
      changedFieldIds: [],
      before: {},
      after: {},
      actor: { type: "user", userId: ownerId },
    };
    await db.insert(events).values([
      { id: `ev_${change}`, ...event },
      { id: `ev2_${change}`, ...event },
    ] as never);
    await db.insert(eventFires).values([
      { id: `ef_${change}`, triggerId: change!, eventId: `ev_${change}`, status: "started", runId: `run_${change}`, createdAt: new Date() },
      { id: `ef2_${change}`, triggerId: change!, eventId: `ev2_${change}`, status: "deferred", createdAt: new Date() },
    ]);
    await db.insert(polls).values({ id: `poll_${poll}`, triggerId: poll, at: new Date(), status: "polled", found: 1, fresh: 1 });
    for (const id of [hook!, poll])
      await db.insert(pollItems).values([
        { id: `item_${id}`, triggerId: id, itemId: "a", firstSeen: new Date(), status: "started", runId: `run_${id}`, content: JSON.stringify({ body: "{}" }) },
        { id: `wait_${id}`, triggerId: id, itemId: "b", firstSeen: new Date(), status: "deferred", content: JSON.stringify({ body: "{}" }) },
      ] as never);
  };
  const recorder = await recordScopes(db);
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: workspaceId });
  const context = { ...owner, headers, db: recorder.db };
  /** The statements a list of the agent's triggers, then of the table's, sends that read or write, and how many triggers each told. */
  const statements = async () => {
    const sent = async (read: () => Promise<unknown[]>) => {
      recorder.statements.length = 0;
      const told = (await read()).length;
      return { told, sent: recorder.statements.filter((s) => !/^(begin|commit|rollback|savepoint|release)\b/i.test(s.sql)).length };
    };
    return {
      agent: await sent(() => call(router.triggers.list, { agentId: agent.id }, { context })),
      table: await sent(() => call(router.triggers.list, { tableId: table.id }, { context })),
    };
  };
  return { add, statements };
}

// Each statement is a round trip to the database, waited on in turn: a trigger's view reads what it shows for all the triggers
// listed at once (`view-reads.ts`), never once a trigger.
test("a list of many triggers sends as many statements as a list of a few", { tags: ["pglite-only"] }, async () => {
  const { add, statements } = await fixture();
  await add();
  const few = await statements();
  for (let i = 0; i < 3; i++) await add();
  const many = await statements();
  expect([few.agent.told, few.table.told, many.agent.told, many.table.told]).toEqual([6, 1, 24, 4]);
  expect({ agent: many.agent.sent, table: many.table.sent }).toEqual({ agent: few.agent.sent, table: few.table.sent });
});
