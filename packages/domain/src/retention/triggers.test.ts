import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, eventFires, events, organizations, pollItems, triggers, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { sweepContent } from "./sweep.ts";
import { CONTENT_BATCH } from "./triggers.ts";

const DAY = 24 * 60 * 60_000;
const now = new Date("2026-06-01T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

/** A workspace with an agent and a trigger of it, for events' fires and polled items. */
async function withTrigger() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context, "Runner");
  const harness = await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  await context.db.insert(triggers).values({
    id: "trg_1",
    ownerId: context.ownerId,
    agentId: agent.id,
    kind: "poll",
    name: "New mail",
    instructions: "Triage.",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
    enabled: true,
  } as never);
  return context;
}

const event = (id: string, workspaceId: string, createdAt: Date, processed = true) => ({
  id,
  workspaceId,
  tableId: "tbl_1",
  rowId: "row_1",
  operation: "updated" as const,
  changedFieldIds: ["fld_salary"],
  before: { fld_salary: "3000" },
  after: { fld_salary: "3500" },
  actor: { type: "user" as const, userId: "user_1" },
  createdAt,
  processedAt: processed ? createdAt : null,
});

test("a row change's values go once past the content period, unless it is waiting or a fire waits on them; the event stays", async () => {
  const { db, workspaceId } = await withTrigger();
  await db.insert(events).values([
    event("evt_old", workspaceId, daysAgo(91)),
    event("evt_recent", workspaceId, daysAgo(89)),
    event("evt_unprocessed", workspaceId, daysAgo(91), false),
    event("evt_deferred", workspaceId, daysAgo(91)),
    event("evt_started", workspaceId, daysAgo(91)),
    // A Job's and a Question's events hold ids, kinds and statuses: the record itself.
    { ...event("evt_job", workspaceId, daysAgo(91)), tableId: "job", after: { agentId: "agt_1", status: "succeeded" } },
    { ...event("evt_interaction", workspaceId, daysAgo(91)), tableId: "interaction", after: { kind: "question" } },
  ]);
  const fire = (id: string, eventId: string, status: "deferred" | "started") => ({ id, triggerId: "trg_1", eventId, status, createdAt: daysAgo(91) });
  await db.insert(eventFires).values([fire("fire_1", "evt_deferred", "deferred"), fire("fire_2", "evt_started", "started")]);

  // The two record-only events are only marked: they hold nothing to remove, and the Audit row counts them.
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 2, items: 0, records: 0 });
  const rows = await db.select().from(events).orderBy(asc(events.id));
  expect(rows.map((e) => [e.id, e.before, e.after, e.contentRemovedAt])).toEqual([
    ["evt_deferred", { fld_salary: "3000" }, { fld_salary: "3500" }, null],
    ["evt_interaction", { fld_salary: "3000" }, { kind: "question" }, now],
    ["evt_job", { fld_salary: "3000" }, { agentId: "agt_1", status: "succeeded" }, now],
    ["evt_old", {}, {}, now],
    ["evt_recent", { fld_salary: "3000" }, { fld_salary: "3500" }, null],
    ["evt_started", {}, {}, now],
    ["evt_unprocessed", { fld_salary: "3000" }, { fld_salary: "3500" }, null],
  ]);
  // The record stays: what changed, where, by whom, when.
  expect(rows.find((e) => e.id === "evt_old")).toMatchObject({ tableId: "tbl_1", rowId: "row_1", operation: "updated", changedFieldIds: ["fld_salary"] });
  expect(
    await db
      .select({ details: audit.details, resourceType: audit.resourceType, actor: audit.actor })
      .from(audit)
      .where(eq(audit.action, "workspace.contentRemoved")),
  ).toEqual([{ details: { events: 4 }, resourceType: "workspace", actor: { type: "scheduler" } }]);

  // Nothing more to do until the deferred fire starts.
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  await db.update(eventFires).set({ status: "started" }).where(eq(eventFires.id, "fire_1"));
  expect(await sweepContent(db, now)).toMatchObject({ events: 1 });
});

test("a polled item's content goes once past the content period, unless its Job is still to come; the item stays seen", async () => {
  const { db } = await withTrigger();
  const item = (id: string, status: "baseline" | "started" | "deferred" | "refused", firstSeen: Date) => ({
    id,
    triggerId: "trg_1",
    itemId: `mail_${id}`,
    content: '{"subject":"Salary"}',
    firstSeen,
    status,
  });
  await db
    .insert(pollItems)
    .values([
      item("baseline", "baseline", daysAgo(91)),
      item("started", "started", daysAgo(91)),
      item("refused", "refused", daysAgo(91)),
      item("deferred", "deferred", daysAgo(91)),
      item("recent", "started", daysAgo(89)),
    ]);
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 3, records: 0 });
  expect((await db.select().from(pollItems).orderBy(asc(pollItems.id))).map((i) => [i.id, i.itemId, i.status, i.content, i.contentRemovedAt])).toEqual([
    ["baseline", "mail_baseline", "baseline", "", now],
    ["deferred", "mail_deferred", "deferred", '{"subject":"Salary"}', null],
    ["recent", "mail_recent", "started", '{"subject":"Salary"}', null],
    ["refused", "mail_refused", "refused", "", now],
    ["started", "mail_started", "started", "", now],
  ]);
  expect(await db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.contentRemoved"))).toEqual([{ details: { items: 3 } }]);
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
});

test("events go in batches until none is due, each organization after its own period", async () => {
  const { db, workspaceId } = await withTrigger();
  await db.insert(organizations).values({ id: "org_b" });
  await db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await db.update(organizations).set({ contentRetentionDays: 200 }).where(eq(organizations.id, "org_b"));
  const due = CONTENT_BATCH + 5;
  await db.insert(events).values(Array.from({ length: due }, (_, i) => event(`evt_${i}`, workspaceId, daysAgo(100))));
  await db.insert(events).values(event("evt_b", "ws_b", daysAgo(100)));
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: due, items: 0, records: 0 });
  expect(await db.select({ id: events.id }).from(events).where(eq(events.workspaceId, "ws_b"))).toEqual([{ id: "evt_b" }]);
  expect((await db.select({ at: events.contentRemovedAt }).from(events).where(eq(events.id, "evt_b")))[0]!.at).toBeNull();
  expect(
    (await db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.contentRemoved")).orderBy(asc(audit.id))).map((r) => r.details),
  ).toEqual([{ events: CONTENT_BATCH }, { events: 5 }]);
});
