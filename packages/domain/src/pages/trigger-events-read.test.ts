import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { events, eventFires, pollItems, runs, triggerFires } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";

// What the workspace's triggers did, on a page: ids, kinds, statuses and times, never what came, never a private
// trigger's, and a Job or a row only when the person who has the page open may see it there.

const at = (minute: number) => new Date(`2026-03-01T10:${String(minute).padStart(2, "0")}:00Z`);

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Sorter", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: owner });
  const table = async (name: string) => {
    const made = await call(router.tables.create, { name }, { context: owner });
    await call(router.tables.setPrimitive, { id: made.id, primitive: true }, { context: owner });
    return made.id;
  };
  const [leads, secret] = [await table("Leads"), await table("Secret")];
  const trigger = (name: string, tableId: string, access: "workspace" | "private" = "workspace") =>
    call(
      router.triggers.create,
      { agentId: agent.id, name, instructions: "Sort it.", access, config: { kind: "primitive", tableId, operations: ["created"] } },
      { context: owner },
    );
  const [onLeads, onSecret, mine] = [await trigger("On leads", leads), await trigger("On secret", secret), await trigger("Mine", leads, "private")];
  const { db, workspaceId, ownerId } = owner;
  const job = (id: string, more: Partial<typeof runs.$inferInsert> = {}) =>
    db
      .insert(runs)
      .values({ id, workspaceId, ownerId, source: "agent", version: 1, status: "succeeded", agentId: agent.id, error: "the secret error", ...more });
  /** A change of a row of `tableId` and what it did for `triggerId`, with a message a page must never get. */
  const fire = async (id: string, triggerId: string, tableId: string, minute: number, more: Partial<typeof eventFires.$inferInsert> = {}) => {
    await db.insert(events).values({
      id: `evt_${id}`,
      workspaceId,
      tableId,
      rowId: `row_${id}`,
      operation: "created",
      changedFieldIds: [],
      before: {},
      after: { f: "Zebra value" } as never,
      actor: { type: "user", userId: ownerId } as never,
    });
    await db.insert(eventFires).values({ id, triggerId, eventId: `evt_${id}`, status: "started", message: "the fire's words", createdAt: at(minute), ...more });
  };
  const page = async () =>
    (
      await db.transaction((tx) =>
        buildPage(tx, { workspaceId, title: "Triggers", code: "<p>Triggers</p>", powers: { seeTriggerEvents: true }, agentId: agent.id, approvedBy: ownerId }),
      )
    ).id;
  const read = (id: string, context: typeof owner, input: Record<string, unknown> = {}) =>
    call(router.pages.use, { id, version: 1, call: "trigger_events", input }, { context }) as Promise<Record<string, unknown>[]>;
  return { owner, agent, leads, secret, onLeads, onSecret, mine, job, fire, page, read };
}

test("a page reads what the workspace's triggers did, newest first: ids, kinds, statuses and times, never what came", async () => {
  const s = await setup();
  const { db } = s.owner;
  await s.job("run_seen", { triggerId: s.onLeads.id });
  await s.fire("ef_started", s.onLeads.id, s.leads, 1, { runId: "run_seen", startedAt: at(1) });
  await s.fire("ef_held", s.onLeads.id, s.leads, 2, { status: "deferred", heldBy: { scope: "agent", id: s.agent.id, period: "month" } });
  await s.fire("ef_same", s.onLeads.id, s.leads, 3, { status: "skipped-same-agent" });
  // A Job's own change, on its built-in table: the line, and no row.
  // The Job whose end it was, which the page may name.
  await s.job("row_ef_job");
  await s.fire("ef_job", s.onLeads.id, "job", 4, { status: "refused" });
  // A schedule, at the time it was due, though recorded later.
  await db
    .insert(triggerFires)
    .values({ id: "tf_1", triggerId: s.onLeads.id, scheduledFor: at(5), status: "skipped-overlap", message: "overlap words", createdAt: at(30) });
  const item = (id: string, status: typeof pollItems.$inferInsert.status, minute: number) =>
    ({ id, triggerId: s.onLeads.id, itemId: `Subject ${id}`, content: '{"body":"Zebra mail"}', firstSeen: at(minute), status, message: "item words" }) as const;
  await db.insert(pollItems).values([item("pi_out", "out-of-scope", 6), item("pi_base", "baseline", 7), item("pi_own", "own", 8)]);
  const id = await s.page();
  const lines = await s.read(id, s.owner);
  expect(lines.map((l) => [l.id, l.status, l.detail])).toEqual([
    ["pi_out", "skipped", "out-of-scope"],
    ["tf_1", "skipped", "skipped-overlap"],
    ["ef_job", "refused", null],
    ["ef_same", "skipped", "skipped-same-agent"],
    ["ef_held", "held", null],
    ["ef_started", "started", null],
  ]);
  expect(lines.at(-1)).toEqual({
    id: "ef_started",
    triggerId: s.onLeads.id,
    triggerName: "On leads",
    agentId: s.agent.id,
    agentName: "Sorter",
    kind: "primitive",
    at: at(1),
    status: "started",
    detail: null,
    heldBy: null,
    startedAt: at(1),
    jobId: "run_seen",
    tableId: s.leads,
    rowId: "row_ef_started",
  });
  expect(lines.find((l) => l.id === "ef_held")!.heldBy).toEqual({ scope: "agent", period: "month" });
  expect(lines.find((l) => l.id === "ef_job")).toMatchObject({ tableId: null, rowId: null });
  expect(JSON.stringify(lines)).not.toMatch(/words|Zebra|Subject|secret error/);
  // One trigger's, and before a time: the next lines.
  expect((await s.read(id, s.owner, { triggerId: s.onLeads.id, before: at(3).toISOString() })).map((l) => l.id)).toEqual(["ef_held", "ef_started"]);
  expect(await s.read(id, s.owner, { agentId: "agent_none" })).toEqual([]);
  // Items of one poll share its time: the next lines go on past the last one by its id.
  await db.insert(pollItems).values([item("pi_a", "started", 9), item("pi_b", "refused", 9)]);
  const next = await s.read(id, s.owner, { before: at(9).toISOString(), beforeId: "pi_b" });
  expect(next.map((l) => l.id).slice(0, 2)).toEqual(["pi_a", "pi_out"]);
});

test("never a private trigger's; a Job a page may not show and a table its opener may not open are left out", async () => {
  const s = await setup();
  await s.fire("ef_private", s.mine.id, s.leads, 1);
  await s.job("run_closed", { triggerId: s.onLeads.id, managersOnly: true });
  await s.fire("ef_closed", s.onLeads.id, s.leads, 2, { runId: "run_closed" });
  await s.fire("ef_secret", s.onSecret.id, s.secret, 3);
  // A table deleted since counts as only managers': the power names no table, so, as "all", it never reaches one.
  await s.fire("ef_gone", s.onSecret.id, "tbl_gone", 4);
  // A Take next list now on that table: what it took before, on Leads, is the table's to tell.
  const list = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "List", instructions: "Take it.", config: { kind: "primitive", tableId: s.secret, operations: ["created"], take: {} } },
    { context: s.owner },
  );
  await s.fire("ef_list", list.id, s.leads, 5);
  // The end of a Job marked for managers: not even that it happened.
  await s.job("row_ef_ended", { managersOnly: true });
  await s.fire("ef_ended", s.onLeads.id, "job", 6);
  const id = await s.page();
  // A Job marked for managers: its line stays, with no Job, even to a manager.
  expect((await s.read(id, s.owner)).map((l) => [l.id, l.jobId])).toEqual([
    ["ef_list", null],
    ["ef_secret", null],
    ["ef_closed", null],
  ]);
  // A table only managers open: its changes are on no page of this power, not even a manager's, as a member may have approved it.
  await call(router.tables.setManagersOnly, { id: s.secret, managersOnly: true }, { context: s.owner });
  expect((await s.read(id, s.owner)).map((l) => l.id)).toEqual(["ef_closed"]);
  const pat = await personContext(s.owner, "pat", "member");
  expect((await s.read(id, pat)).map((l) => l.id)).toEqual(["ef_closed"]);
  const rae = await personContext(s.owner, "rae", "reader");
  await expect(s.read(id, rae)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
});
