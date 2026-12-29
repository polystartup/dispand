import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { eventFires, events, harnesses, questions, runs, stepRuns, takeRows, triggers, waits, workspaceMembers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import { causedBy } from "./timeline-read.ts";
import type { Powers } from "./powers.ts";

// One row's timeline on a page: its changes, what triggers did with them, its take, the Job it started and who answered
// that Job's Approval, and when. Never a value, a question's words or answer, a private trigger's, or a Job a page may not show.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  await owner.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, harness.id));
  const agent = await call(router.agents.create, { name: "Researcher", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context: owner });
  const tickets = await call(router.tables.create, { name: "Tickets" }, { context: owner });
  const name = (await call(router.tables.get, { id: tickets.id }, { context: owner })).fields[0]!;
  await call(router.tables.setPrimitive, { id: tickets.id, primitive: true }, { context: owner });
  const take = await call(
    router.triggers.create,
    {
      agentId: agent.id,
      name: "Research",
      instructions: "Research it.",
      config: { kind: "primitive", tableId: tickets.id, operations: ["created"], take: {} },
    },
    { context: owner },
  );
  const row = await call(router.rows.create, { tableId: tickets.id, values: { [name.id]: "Zebra refund" } as never }, { context: owner });
  const engine = new Engine(owner.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Task", code: "<p>Task</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const pat = await personContext(owner, "pat", "member");
  const timeline = (id: string, context: typeof owner, tableId = tickets.id) =>
    call(router.pages.use, { id, version: 1, call: "row_timeline", input: { tableId, rowId: row.id } }, { context }) as Promise<Record<string, unknown>[]>;
  return { owner, pat, agent, tickets, take, row, page, timeline, scheduler: new Scheduler(owner.db, engine) };
}

test("a row's timeline: its change, its take, the Job it started and who answered its Approval, oldest first, and no words", async () => {
  const s = await setup();
  await s.scheduler.tick();
  const [job] = await s.owner.db.select({ id: runs.id }).from(runs);
  await s.owner.db.insert(questions).values({
    id: "q_1",
    runId: job!.id,
    ownerId: s.owner.ownerId,
    placement: "notifications",
    kind: "approval",
    payload: { text: "the approval's words" } as never,
    status: "answered",
    answer: { text: "the answer's words" } as never,
    answeredAt: new Date(Date.now() + 60_000),
    answeredBy: { type: "user", userId: "pat" },
  });
  // Its Job's time is its transaction's start, which may be before the change that started it: it still comes after.
  await s.owner.db
    .update(runs)
    .set({ createdAt: new Date(Date.now() - 3_600_000) })
    .where(eq(runs.id, job!.id));
  const id = await s.page({ seeTimeline: [s.tickets.id] });
  const steps = await s.timeline(id, s.pat);
  // The take trigger's own fire for the row, then the take it made.
  expect(steps.map((t) => t.kind)).toEqual(["change", "fire", "take", "job", "approval"]);
  expect(steps[1]).toMatchObject({ kind: "fire", triggerName: "Research", status: "started", jobId: job!.id });
  expect(steps[0]).toMatchObject({ kind: "change", operation: "created", personName: expect.any(String), jobId: null });
  expect(steps[2]).toMatchObject({ kind: "take", triggerId: s.take.id, triggerName: "Research", agentName: "Researcher", state: "taken", jobId: job!.id });
  expect(steps[3]).toMatchObject({ kind: "job", jobId: job!.id, agentName: "Researcher" });
  expect(steps[4]).toMatchObject({ kind: "approval", jobId: job!.id, status: "answered", answeredAt: expect.any(Date), answeredBy: "pat" });
  expect(JSON.stringify(steps)).not.toMatch(/words|Zebra/);
  // An agent answers by name only if it is a workspace agent; nobody's answer has no name. A Job's change names that Job.
  const base = {
    runId: job!.id,
    ownerId: s.owner.ownerId,
    placement: "notifications",
    kind: "question",
    payload: { text: "words" } as never,
    status: "answered",
  } as const;
  await s.owner.db.insert(questions).values([
    {
      ...base,
      id: "q_agent",
      answeredAt: new Date(Date.now() + 120_000),
      answeredBy: { type: "agent", agentId: s.agent.id, runId: job!.id, name: "Researcher" },
    },
    { ...base, id: "q_nobody", answeredAt: new Date(Date.now() + 180_000), answeredBy: { type: "nobody" } },
  ]);
  const [created] = await s.owner.db.select().from(events).where(eq(events.rowId, s.row.id));
  await s.owner.db
    .insert(events)
    .values({ ...created!, id: "ev_job", operation: "updated", actor: { type: "job", runId: job!.id }, createdAt: new Date(Date.now() + 240_000) });
  const more = await s.timeline(id, s.pat);
  expect(more.filter((t) => t.kind === "question").map((t) => t.answeredBy)).toEqual(["Researcher", null]);
  expect(more.find((t) => t.changeId === "ev_job" && t.kind === "change")).toMatchObject({ operation: "updated", personName: null, jobId: job!.id });
  // Gone from the workspace, they answered unnamed: a former member.
  await s.owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  expect((await s.timeline(id, s.owner)).find((t) => t.kind === "approval")).toMatchObject({ status: "answered", answeredBy: null });
});

test("what a trigger did with a change, never a private trigger's; a Job a page may not show leaves only that it was taken", async () => {
  const s = await setup();
  const mine = await call(
    router.triggers.create,
    {
      agentId: s.agent.id,
      name: "Mine",
      instructions: "Look.",
      access: "private",
      config: { kind: "primitive", tableId: s.tickets.id, operations: ["created"] },
    },
    { context: s.owner },
  );
  const [created] = await s.owner.db.select({ id: events.id }).from(events).where(eq(events.rowId, s.row.id));
  await s.owner.db.insert(eventFires).values({ id: "ef_mine", triggerId: mine.id, eventId: created!.id, status: "started", createdAt: new Date() });
  const other = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Notify", instructions: "Say it.", config: { kind: "primitive", tableId: s.tickets.id, operations: ["created"] } },
    { context: s.owner },
  );
  await s.owner.db.insert(eventFires).values({ id: "ef_other", triggerId: other.id, eventId: created!.id, status: "out-of-scope", createdAt: new Date() });
  await s.scheduler.tick();
  await s.owner.db.update(runs).set({ managersOnly: true });
  const id = await s.page({ seeTimeline: "all" });
  const steps = await s.timeline(id, s.owner);
  // Its two triggers' fires, the private one's left out.
  expect(steps.map((t) => t.kind)).toEqual(["change", "fire", "fire"]);
  expect(steps.flatMap((t) => (t.kind === "fire" ? [t.triggerName] : [])).sort((x, y) => String(x).localeCompare(String(y)))).toEqual(["Notify", "Research"]);
  expect(steps.find((t) => t.triggerName === "Notify")).toMatchObject({ status: "skipped", detail: "out-of-scope", jobId: null });
  // Its Job is marked for managers: what started it stays, with no Job, and its take's state, which tells of that Job, goes, even to a manager.
  expect(steps.filter((t) => t.kind !== "change").map((t) => t.jobId)).toEqual([null, null]);
});

test("a row taken again keeps its earlier Job; a take with no Job left tells nothing but that it waits again; a list moved to a closed table tells nothing", async () => {
  const s = await setup();
  await s.scheduler.tick();
  const [first] = await s.owner.db.select().from(runs);
  // Taken again: its fire and its take now name the new Job only, which the earlier one's cause still ties to the row.
  const { causeItemId: _, ...copy } = first!;
  await s.owner.db
    .insert(runs)
    .values({ ...copy, id: "run_again", tokenHash: null, tokenSealed: null, createdAt: new Date(first!.createdAt.getTime() + 1000) });
  await s.owner.db.update(eventFires).set({ runId: "run_again" });
  await s.owner.db.update(takeRows).set({ runId: "run_again" });
  const id = await s.page({ seeTimeline: [s.tickets.id] });
  const jobs = (await s.timeline(id, s.pat)).filter((t) => t.kind === "job").map((t) => t.jobId);
  expect(jobs).toEqual([first!.id, "run_again"]);
  // The earlier one, which no fire or take names, still after the change that started it, though its time is its transaction's start.
  await s.owner.db
    .update(runs)
    .set({ createdAt: new Date(first!.createdAt.getTime() - 3_600_000) })
    .where(eq(runs.id, first!.id));
  const kinds = (await s.timeline(id, s.pat)).map((t) => t.kind);
  expect(kinds.indexOf("job")).toBeGreaterThan(kinds.indexOf("change"));
  // Its Job deleted since: what it came to is the Job's to tell, so the take goes, stopped too, as a drop with no Job looks the
  // same; back on the list, it shows from when it waits again.
  await s.owner.db.update(takeRows).set({ runId: null, state: "stopped" });
  expect((await s.timeline(id, s.pat)).some((t) => t.kind === "take")).toBe(false);
  const later = new Date(Date.now() + 60_000);
  await s.owner.db.update(takeRows).set({ state: "waiting", waitingSince: later, runId: "run_again" });
  expect((await s.timeline(id, s.pat)).find((t) => t.kind === "take")).toMatchObject({ state: "waiting", at: later, jobId: null });
  // The list now on a table only managers open: its fires, takes and Jobs are not on a member's page.
  const secret = await call(router.tables.create, { name: "Secret" }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: secret.id, managersOnly: true }, { context: s.owner });
  await s.owner.db
    .update(triggers)
    .set({ config: { kind: "primitive", tableId: secret.id, operations: ["created"], take: {} } })
    .where(eq(triggers.id, s.take.id));
  expect((await s.timeline(id, s.pat)).map((t) => t.kind)).toEqual(["change"]);
  // Nor on a manager's, under "all", which never reaches a table only managers open: nor does a page named Tickets alone.
  const all = await s.page({ seeTimeline: "all" });
  expect((await s.timeline(all, s.owner)).map((t) => t.kind)).toEqual(["change"]);
  expect((await s.timeline(id, s.owner)).map((t) => t.kind)).toEqual(["change"]);
});

test("changes in the row's own order, even when the later one's transaction began first; its deletion last", async () => {
  const s = await setup();
  const [created] = await s.owner.db.select().from(events).where(eq(events.rowId, s.row.id));
  const t = created!.createdAt.getTime();
  // Two changes at once: the one whose transaction began first wrote the row last, so its version is the greater.
  const change = (id: string, userId: string, rowVersion: number, at: number) =>
    s.owner.db
      .insert(events)
      .values({ ...created!, id, operation: "updated", actor: { type: "user", userId }, createdAt: new Date(at) })
      .then(() => s.owner.db.update(events).set({ rowVersion }).where(eq(events.id, id)));
  await change("ev_second", s.owner.ownerId, 1_000_002, t + 1);
  await change("ev_first", "pat", 1_000_001, t + 2);
  // A real deletion: the row is gone by then, so its change has no version.
  await call(router.rows.delete, { ids: [s.row.id] }, { context: s.owner });
  const id = await s.page({ seeTimeline: [s.tickets.id] });
  // What a trigger made of the change written last stays after it, though its time is its transaction's start.
  await s.owner.db
    .insert(eventFires)
    .values({ id: "ef_second", triggerId: s.take.id, eventId: "ev_second", status: "skipped-same-agent", createdAt: new Date(t + 1) });
  const steps = await s.timeline(id, s.pat);
  expect(steps.map((step) => step.kind)).toEqual(["change", "change", "change", "fire", "change"]);
  expect(steps[3]!.changeId).toBe("ev_second");
  const changes = steps.filter((step) => step.kind === "change");
  expect(changes.map((step) => [step.operation, step.personName === "pat"])).toEqual([
    ["created", false],
    ["updated", true],
    ["updated", false],
    ["deleted", false],
  ]);
});

test("a Job's waits: what it waited for and how it ended, never what it watched or what met it", async () => {
  const s = await setup();
  await s.scheduler.tick();
  const [job] = await s.owner.db.select({ id: runs.id, workspaceId: runs.workspaceId }).from(runs);
  const [step] = await s.owner.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, job!.id));
  const now = Date.now();
  const later = (minutes: number) => new Date(now + minutes * 60_000);
  await s.owner.db.insert(waits).values([
    {
      id: "w_row",
      stepRunId: step!.id,
      runId: job!.id,
      workspaceId: job!.workspaceId,
      kind: "row",
      tableId: s.tickets.id,
      filters: [{ fieldId: "f", op: "eq", value: "the watched words" }] as never,
      metBy: "ev_secret",
      dueAt: later(60),
      state: "met",
      createdAt: later(1),
      settledAt: later(2),
    },
    { id: "w_time", stepRunId: step!.id, runId: job!.id, workspaceId: job!.workspaceId, kind: "time", dueAt: later(90), createdAt: later(3) },
  ]);
  const id = await s.page({ seeTimeline: [s.tickets.id] });
  const steps = await s.timeline(id, s.pat);
  expect(steps.filter((t) => t.kind === "wait")).toEqual([
    { kind: "wait", at: later(1), jobId: job!.id, waitsFor: "row", state: "met", dueAt: later(60), settledAt: later(2) },
    { kind: "wait", at: later(3), jobId: job!.id, waitsFor: "time", state: "waiting", dueAt: later(90), settledAt: null },
  ]);
  expect(steps.map((t) => t.kind).slice(-2)).toEqual(["wait", "wait"]);
  expect(JSON.stringify(steps)).not.toMatch(/watched words|ev_secret/);
});

test("a row's earlier Jobs are found through the index on their cause, not by reading every Job", async () => {
  const s = await setup();
  const plan = await s.owner.db.transaction(async (tx) => {
    // Too few rows here for the planner to prefer an index of its own accord: this asks whether it can use one at all.
    await tx.execute(sql`set local enable_seqscan = off`);
    const ofRow = and(eq(events.tableId, s.tickets.id), eq(events.rowId, s.row.id));
    return tx.execute(sql`explain ${causedBy(tx, s.owner.workspaceId, ofRow, undefined)}`);
  });
  expect(JSON.stringify(plan)).toContain("runs_cause_event_idx");
});

test("only a table its power names and its opener opens; a Read-only person is refused it", async () => {
  const s = await setup();
  const other = await call(router.tables.create, { name: "Other" }, { context: s.owner });
  const id = await s.page({ seeTimeline: [other.id] });
  await expect(s.timeline(id, s.pat)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "data.table.notFound" } });
  expect(await s.timeline(id, s.pat, other.id)).toEqual([]);
  const reader = await personContext(s.owner, "rae", "reader");
  await expect(s.timeline(id, reader, other.id)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.readOnly" } });
  const all = await s.page({ seeTimeline: "all" });
  await call(router.tables.setManagersOnly, { id: s.tickets.id, managersOnly: true }, { context: s.owner });
  await expect(s.timeline(all, s.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
