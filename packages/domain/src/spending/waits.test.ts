import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, audit, events, eventFires, pollItems, runs, spending, spendingLimits, stepRuns, triggers } from "../db/schema.ts";
import { deferredEventFire, deferredPollItem } from "../engine/discovery.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";
import { recordPaused } from "./audit.ts";
import { dropWaiting, STOPPED_AT_BUDGET, waitingAt, waitingCounts } from "./waits.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

const T1 = new Date("2026-12-01T08:00:00Z");
const T2 = new Date("2026-12-02T08:00:00Z");
const T3 = new Date("2026-12-03T08:00:00Z");

/** A Job's definition: a button, and the step its agent runs. */
const DEF = {
  trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
  steps: [{ id: "job", key: "job", type: "agent", name: "Job", agentId: "agent_writer", prompt: "" }],
  edges: [{ from: "n_go", to: "job" }],
} as never;

/** The workspace's monthly budget, as a mark names it. */
const WORKSPACE = { scope: "workspace", period: "month" } as const;

/** Held at the workspace's budget, or at another one's (`by`). */
const held = (by: object = WORKSPACE) => ({ kind: "start", paused: "budget", by }) as never;

/**
 * A workspace whose monthly budget holds: the owner's chat with Writer, Mia's button Job, two Jobs
 * of Writer's trigger Mail and one of a deleted trigger, Mia's workflow run, a consult and Mia's
 * private chat with Stem; waiting items of New invoice and Mail, and one of Stem's trigger. A Job
 * held at Writer's own budget isn't the workspace's. The workspace's budget and Stem's are $0: they
 * hold now, as the marks say.
 */
async function flood() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "member");
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const base = { workspaceId: owner.workspaceId, harnessId: harness.id, systemPrompt: "" };
  await owner.db.insert(agents).values([
    { ...base, id: "agent_writer", ownerId: owner.ownerId, name: "Writer" },
    { ...base, id: "stem", ownerId: owner.ownerId, name: "Stem", builtIn: "assistant" },
  ]);
  const button = { kind: "manual", placement: "button" } as never;
  await owner.db.insert(triggers).values([
    { id: "trg_mail", agentId: "agent_writer", kind: "manual", name: "Mail", config: button },
    { id: "trg_invoice", agentId: "agent_writer", kind: "poll", name: "New invoice", config: button },
    { id: "trg_stem", agentId: "stem", kind: "poll", name: "Stem's inbox", config: button },
  ]);
  await owner.db.insert(spendingLimits).values([
    { id: "lim", workspaceId: owner.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 },
    { id: "lim_stem", workspaceId: owner.workspaceId, kind: "budget", scope: "agent", agentId: "stem", period: "day", amountCents: 0 },
  ]);
  const job = async (id: string, over: Partial<typeof runs.$inferInsert>, pendingAction = held(), start?: object) => {
    await owner.db.insert(runs).values({
      id,
      workspaceId: owner.workspaceId,
      ownerId: owner.ownerId,
      source: "agent",
      agentId: "agent_writer",
      version: 1,
      def: DEF,
      status: "running",
      ...over,
    });
    await owner.db.insert(stepRuns).values({
      id: `${id}_step`,
      runId: id,
      nodeId: "job",
      status: "running",
      harnessId: harness.id,
      pendingAction,
      ...(start ? { start: start as never } : {}),
    });
  };
  const chat = { prompt: "", interactive: true };
  await job("run_chat", { cause: { kind: "user", depth: 0 } }, held(), chat);
  await job("run_button", { ownerId: "mia", cause: { kind: "user", depth: 0 }, jobTriggerId: "trg_mail", jobTriggerName: "Mail" });
  await job("run_mail_1", { cause: { kind: "schedule", scheduledFor: "x", depth: 0 }, jobTriggerId: "trg_mail", jobTriggerName: "Mail" });
  await job("run_mail_2", { cause: { kind: "schedule", scheduledFor: "x", depth: 0 }, jobTriggerId: "trg_mail", jobTriggerName: "Mail" });
  await job("run_gone", { cause: { kind: "schedule", scheduledFor: "x", depth: 0 }, jobTriggerId: "trg_gone", jobTriggerName: "Old mail" });
  await job("run_workflow", { ownerId: "mia", source: "workflow", agentId: null });
  await job("run_consult", { cause: { kind: "consult", questionId: "q", jobId: "run_x", depth: 1 } });
  await job("run_stem", { ownerId: "mia", agentId: "stem", conversationId: "run_stem", cause: { kind: "user", depth: 0 } }, held(), chat);
  await job("run_writers", { jobTriggerId: "trg_mail", jobTriggerName: "Mail" }, held({ scope: "agent", id: "agent_writer", period: "day" }));
  const item = (id: string, triggerId: string, firstSeen: Date) => ({
    id,
    ownerId: owner.ownerId,
    triggerId,
    itemId: id,
    content: "{}",
    firstSeen,
    status: "deferred" as const,
    heldBy: WORKSPACE,
    message: waitingAt(WORKSPACE),
  });
  await owner.db.insert(pollItems).values([item("item_1", "trg_invoice", T1), item("item_2", "trg_invoice", T2), item("item_stem", "trg_stem", T1)]);
  await owner.db.insert(events).values({
    id: "event",
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    tableId: "tbl_x",
    rowId: "row_x",
    operation: "created",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "user", userId: owner.ownerId },
    createdAt: T3,
  });
  await owner.db.insert(eventFires).values({
    id: "fire",
    ownerId: owner.ownerId,
    triggerId: "trg_mail",
    eventId: "event",
    status: "deferred",
    heldBy: WORKSPACE,
    message: waitingAt(WORKSPACE),
    createdAt: T3,
  });
  return { owner, mia, harness };
}

/** What a budget that holds nothing answers. */
const NOTHING = { started: null, triggers: [], workflowRuns: null, consults: null, items: [], otherJobs: 0 };

const waits = (context: Owner, subject: object = { scope: "workspace" }) => call(router.spending.waits, { subject } as never, { context });

test("what waits › a reached budget's work in groups, and what the reader may not see folded into unnamed counts", async () => {
  const { owner } = await flood();
  // Each group names what the reader may act on: a manager, any Job but another person's chat, and the items.
  expect(await waits(owner)).toEqual({
    started: { count: 2, since: null, runIds: ["run_button", "run_chat"] },
    triggers: [
      { triggerId: "trg_mail", name: "Mail", deleted: false, count: 2, since: null, runIds: ["run_mail_1", "run_mail_2"] },
      { triggerId: "trg_gone", name: "Old mail", deleted: true, count: 1, since: null, runIds: ["run_gone"] },
    ],
    // Mia's: read, and hers alone to stop.
    workflowRuns: { count: 1, since: null, runIds: [] },
    consults: { count: 1, since: null, runIds: ["run_consult"] },
    items: [
      {
        triggerId: "trg_invoice",
        name: "New invoice",
        pollItems: 2,
        tableChanges: 0,
        firstSeen: T1,
        lastSeen: T2,
        pollItemIds: ["item_1", "item_2"],
        tableChangeIds: [],
      },
      {
        triggerId: "trg_stem",
        name: "Stem's inbox",
        pollItems: 1,
        tableChanges: 0,
        firstSeen: T1,
        lastSeen: T1,
        pollItemIds: ["item_stem"],
        tableChangeIds: [],
      },
      { triggerId: "trg_mail", name: "Mail", pollItems: 0, tableChanges: 1, firstSeen: T3, lastSeen: T3, pollItemIds: [], tableChangeIds: ["fire"] },
    ],
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
    // Mia's workflow run and her chat.
    otherJobs: 2,
||||||| 018aaf210
    // Mia's workflow run and her Stem's chat; her Stem's trigger's item.
    other: { jobs: 2, items: 1 },
=======
    // Mia's Stem's chat; her Stem's trigger's item.
    other: { jobs: 1, items: 1 },
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  });
});

test("what waits › folded groups name nothing, and every reader's groups add up to what the budget holds", async () => {
  const { owner, mia } = await flood();
  const total = await waitingCounts(owner.db, owner.workspaceId, WORKSPACE);
  const jobsOf = (w: Awaited<ReturnType<typeof waits>>) =>
    [w.started, w.workflowRuns, w.consults, ...w.triggers].reduce((n, g) => n + (g?.count ?? 0), 0) + w.otherJobs;
  const itemsOf = (w: Awaited<ReturnType<typeof waits>>) => w.items.reduce((n, i) => n + i.pollItems + i.tableChanges, 0);
  for (const context of [owner, mia]) {
    const w = await waits(context);
    expect(jobsOf(w)).toBe(total.jobs + total.chats + total.consults + total.workflowRuns);
    expect(itemsOf(w)).toBe(total.pollItems + total.tableChanges);
  }
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  // Mia sees her own workflow run and her chat; to the owner, they are only counts.
||||||| 018aaf210
  // Mia sees her own workflow run and her Stem's chat and trigger; to the owner, they are only counts.
=======
  // Mia sees her Stem's chat and trigger; to the owner, they are only counts.
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  // She may stop only her own Jobs, not the owner's chat, and drops no items.
  const own = await waits(mia);
  expect(own.started?.runIds).toEqual(["run_button", "run_stem"]);
  expect(own.items.flatMap((i) => [...i.pollItemIds, ...i.tableChangeIds])).toEqual([]);
  expect(own).toMatchObject({ started: { count: 3 }, workflowRuns: { count: 1 }, otherJobs: 0 });
  expect(JSON.stringify(await waits(owner))).not.toMatch(/mia|Mia/);
});

test("what waits › an agent's and a trigger's budget hold only their own work, Stem's as any agent's: another person's chat with it is only counted", async () => {
  const { owner, mia } = await flood();
  expect(await waits(owner, { scope: "agent", agentId: "agent_writer" })).toMatchObject({
    started: null,
    triggers: [{ triggerId: "trg_mail", count: 1 }],
    otherJobs: 0,
  });
  // Nothing waits at Mail's own budget.
  expect(await waits(owner, { scope: "trigger", triggerId: "trg_mail" })).toMatchObject({ started: null, triggers: [], otherJobs: 0 });
  // Nor at Stem's, or its trigger's: what they wait for names the workspace's budget.
  for (const subject of [
    { scope: "agent", agentId: "stem" },
    { scope: "trigger", triggerId: "trg_stem" },
    { scope: "trigger", triggerId: "trg_none" },
  ])
    expect(await waits(owner, subject)).toEqual(NOTHING);
  await owner.db
    .update(stepRuns)
    .set({ pendingAction: held({ scope: "agent", id: "stem", period: "day" }) })
    .where(eq(stepRuns.id, "run_stem_step"));
  expect(await waits(mia, { scope: "agent", agentId: "stem" })).toMatchObject({ started: { count: 1 }, otherJobs: 0 });
  // Anyone else reads how much it holds, and no more.
  const lea = await personContext(owner, "lea", "member");
  for (const context of [owner, lea]) expect(await waits(context, { scope: "agent", agentId: "stem" })).toEqual({ ...NOTHING, otherJobs: 1 });
});

test("what waits › a chat held before its first session counts as a chat, not a Job", async () => {
  const { owner } = await flood();
  const counts = () => waitingCounts(owner.db, owner.workspaceId, WORKSPACE);
  const before = await counts();
  // No start yet: only its definition's chat trigger tells it.
  const def = { trigger: { type: "manual", field: { id: "job", key: "chat", type: "chat", label: "Chat" } }, steps: [], edges: [] } as never;
  await owner.db.update(runs).set({ def, conversationId: "run_mail_1" }).where(eq(runs.id, "run_mail_1"));
  expect(await counts()).toEqual({ ...before, jobs: before.jobs - 1, chats: before.chats + 1 });
});

test("what waits › a group of Jobs says since when its first one paused", async () => {
  const { owner } = await flood();
  const before = new Date();
  await owner.db.transaction((tx) => recordPaused(tx, "run_mail_1_step", "budget"));
  const mail = (await waits(owner)).triggers.find((t) => t.triggerId === "trg_mail");
  expect(mail?.since?.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
});

const stop = (context: Owner, runIds: string[], subject: object = { scope: "workspace" }) =>
  call(router.spending.stopJobs, { subject, runIds } as never, { context });
const drop = (context: Owner, ids: { pollItemIds?: string[]; tableChangeIds?: string[] }, subject: object = { scope: "workspace" }) =>
  call(router.spending.dropItems, { subject, pollItemIds: [], tableChangeIds: [], ...ids } as never, { context });
const statusOf = async (owner: Owner, id: string) => (await owner.db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]?.status;

test("waits › stop acts on the named Jobs only, never on one that joined after or went on since", async () => {
  const { owner } = await flood();
  // run_mail_2 went on meanwhile: no budget holds it any more.
  await owner.db.update(stepRuns).set({ pendingAction: null }).where(eq(stepRuns.id, "run_mail_2_step"));
  expect(await stop(owner, ["run_mail_1", "run_mail_2"])).toEqual({ jobs: 1 });
  expect(await statusOf(owner, "run_mail_1")).toBe("failed");
  expect(await statusOf(owner, "run_mail_2")).toBe("running");
  // Not named: still paused.
  expect(await statusOf(owner, "run_gone")).toBe("running");
});

test("waits › a member can't stop another person's Job through a group, and no one stops another person's chat or workflow run", async () => {
  const { owner, mia, harness } = await flood();
  // Mia stops her own button Job; the owner's Jobs she names stay paused.
  expect(await stop(mia, ["run_button", "run_mail_1", "run_chat"])).toEqual({ jobs: 1 });
  expect(await statusOf(owner, "run_button")).toBe("failed");
  expect(await statusOf(owner, "run_mail_1")).toBe("running");
  // A manager stops any Job of a group, but not Mia's chats, with Stem or another agent, or her workflow run, even by id.
  await owner.db.insert(runs).values({
    id: "run_mia_chat",
    workspaceId: owner.workspaceId,
    ownerId: "mia",
    source: "agent",
    agentId: "agent_writer",
    version: 1,
    def: DEF,
    status: "running",
  });
  await owner.db.insert(stepRuns).values({
    id: "run_mia_chat_step",
    runId: "run_mia_chat",
    nodeId: "job",
    status: "running",
    harnessId: harness.id,
    pendingAction: held(),
    start: { prompt: "", interactive: true } as never,
  });
  expect(await stop(owner, ["run_mia_chat", "run_stem", "run_workflow", "run_consult"])).toEqual({ jobs: 1 });
  for (const id of ["run_mia_chat", "run_stem", "run_workflow"]) expect(await statusOf(owner, id)).toBe("running");
  expect(await statusOf(owner, "run_consult")).toBe("failed");
  // Her own chat, she stops.
  expect(await stop(mia, ["run_mia_chat"])).toEqual({ jobs: 1 });
});

test("waits › a manager neither sees nor stops a colleague's private conversation, nor what it consulted, only their count; a member isn't told there is one", async () => {
  const { owner, mia, harness } = await flood();
  const run = async (id: string, over: Partial<typeof runs.$inferInsert>, start?: object) => {
    await owner.db.insert(runs).values({
      id,
      workspaceId: owner.workspaceId,
      ownerId: "mia",
      source: "agent",
      agentId: "agent_writer",
      version: 1,
      def: DEF,
      status: "running",
      ...over,
    });
    await owner.db.insert(stepRuns).values({
      id: `${id}_step`,
      runId: id,
      nodeId: "job",
      status: "running",
      harnessId: harness.id,
      pendingAction: held(),
      ...(start ? { start: start as never } : {}),
    });
  };
  await run("run_mia_chat", { conversationId: "run_mia_chat", cause: { kind: "user", depth: 0 } }, { prompt: "", interactive: true });
  await run("run_mia_asked", { conversationId: "run_mia_chat", cause: { kind: "consult", questionId: "q_mia", jobId: "run_mia_chat", depth: 1 } });
  // Counted with what the owner may not read, named nowhere.
  const seen = await waits(owner);
<<<<<<< 8129478545131fb0cd81d442662241b19db0868a
  expect(seen.otherJobs).toBe(4);
||||||| 018aaf210
  expect(seen.other).toEqual({ jobs: 4, items: 1 });
=======
  expect(seen.other).toEqual({ jobs: 3, items: 1 });
>>>>>>> ac6a2c76032dc60897e4472634c4f3f99b2b806f
  expect(JSON.stringify(seen)).not.toMatch(/run_mia/);
  const pat = await personContext(owner, "pat", "member");
  expect((await waits(pat)).other).toEqual({ jobs: 0, items: 1 });
  expect(await stop(owner, ["run_mia_chat", "run_mia_asked"])).toEqual({ jobs: 0 });
  for (const id of ["run_mia_chat", "run_mia_asked"]) expect(await statusOf(owner, id)).toBe("running");
  // Mia stops both.
  expect(await stop(mia, ["run_mia_chat", "run_mia_asked"])).toEqual({ jobs: 2 });
});

test("waits › dropping items leaves the Jobs paused, and stopping Jobs leaves the items waiting; dropped items start no Job", async () => {
  const { owner, mia } = await flood();
  expect(await stop(owner, ["run_mail_1", "run_mail_2"])).toEqual({ jobs: 2 });
  expect(await waitingCounts(owner.db, owner.workspaceId, { scope: "workspace", period: "month" })).toMatchObject({ pollItems: 3, tableChanges: 1 });
  // Only managers drop items, and only those still waiting at this budget.
  await expect(drop(mia, { pollItemIds: ["item_1"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await drop(owner, { pollItemIds: ["item_1", "item_2", "item_stem"], tableChangeIds: ["fire"] })).toEqual({ items: 4 });
  expect(await owner.db.select({ id: pollItems.id, status: pollItems.status, message: pollItems.message }).from(pollItems).orderBy(pollItems.id)).toEqual([
    { id: "item_1", status: "stopped", message: STOPPED_AT_BUDGET },
    { id: "item_2", status: "stopped", message: STOPPED_AT_BUDGET },
    { id: "item_stem", status: "stopped", message: STOPPED_AT_BUDGET },
  ]);
  expect((await owner.db.select({ status: eventFires.status }).from(eventFires))[0]?.status).toBe("stopped");
  // The scheduler retries only deferred items and fires: these start no Job.
  expect(await owner.db.select({ id: pollItems.id }).from(pollItems).where(deferredPollItem)).toEqual([]);
  expect(await owner.db.select({ id: eventFires.id }).from(eventFires).where(deferredEventFire)).toEqual([]);
  // The Jobs still paused stay so.
  expect(await statusOf(owner, "run_gone")).toBe("running");
});

test("waits › budget.stopped counts what it did, by whom, at Stem's budget as at any agent's", async () => {
  const { owner, mia } = await flood();
  await stop(owner, ["run_mail_1"]);
  await drop(owner, { pollItemIds: ["item_1"] });
  // Nothing stopped: no row.
  await stop(owner, ["run_none"]);
  const rows = await owner.db
    .select({ action: audit.action, actor: audit.actor, ownerId: audit.ownerId, details: audit.details })
    .from(audit)
    .where(eq(audit.action, "budget.stopped"));
  expect(rows).toEqual([
    { action: "budget.stopped", actor: { type: "user", userId: owner.ownerId }, ownerId: owner.ownerId, details: { scope: "workspace", jobs: 1 } },
    { action: "budget.stopped", actor: { type: "user", userId: owner.ownerId }, ownerId: owner.ownerId, details: { scope: "workspace", items: 1 } },
  ]);
  // Stem's budget holds her chat, the workspace's too: she stops it at Stem's.
  await owner.db
    .update(stepRuns)
    .set({ pendingAction: held({ scope: "agent", id: "stem", period: "day" }) })
    .where(eq(stepRuns.id, "run_stem_step"));
  expect(await stop(mia, ["run_stem"], { scope: "agent", agentId: "stem" })).toEqual({ jobs: 1 });
  expect(
    await owner.db
      .select({ actor: audit.actor, agentId: audit.actorAgentId, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "budget.stopped"), eq(audit.ownerId, "mia"))),
  ).toEqual([{ actor: { type: "user", userId: "mia" }, agentId: "stem", details: { scope: "agent", jobs: 1 } }]);
});

test("waits › a Job can't stop or drop what a budget holds", async () => {
  const { owner } = await flood();
  const job = { ...owner, job: await jobIdentity(owner) };
  await expect(stop(job, ["run_mail_2"])).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "auth.personOnly" } });
  await expect(drop(job, { pollItemIds: ["item_1"] })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "auth.personOnly" } });
  expect(await statusOf(owner, "run_mail_2")).toBe("running");
});

test("waits › an item is counted, listed and dropped under the budget it names only, not under another reached one", async () => {
  const { owner, harness } = await flood();
  // Writer's own $0 a day holds this item, though the workspace's holds the trigger too: the scheduler named Writer's.
  const writers = { scope: "agent", id: "agent_writer", period: "day" } as const;
  await owner.db
    .insert(spendingLimits)
    .values({ id: "lim_writer", workspaceId: owner.workspaceId, kind: "budget", scope: "agent", agentId: "agent_writer", period: "day", amountCents: 0 });
  // And Reader's own $0 a day holds Reader's trigger's item: Writer's budget holds none of it.
  const readers = { scope: "agent", id: "agent_reader", period: "day" } as const;
  await owner.db
    .insert(agents)
    .values({ id: "agent_reader", workspaceId: owner.workspaceId, harnessId: harness.id, ownerId: owner.ownerId, name: "Reader", systemPrompt: "" });
  await owner.db
    .insert(triggers)
    .values({ id: "trg_reader", agentId: "agent_reader", kind: "poll", name: "Reader's feed", config: { kind: "manual", placement: "button" } as never });
  const item = (id: string, triggerId: string, heldBy: typeof writers | typeof readers) => ({
    id,
    ownerId: owner.ownerId,
    triggerId,
    itemId: id,
    content: "{}",
    firstSeen: T3,
    status: "deferred" as const,
    heldBy,
    message: waitingAt(heldBy),
  });
  await owner.db.insert(pollItems).values([item("item_writer", "trg_invoice", writers), item("item_reader", "trg_reader", readers)]);
  expect(await waitingCounts(owner.db, owner.workspaceId, WORKSPACE)).toMatchObject({ pollItems: 3 });
  expect(await waitingCounts(owner.db, owner.workspaceId, writers)).toMatchObject({ pollItems: 1, tableChanges: 0 });
  expect(await waitingCounts(owner.db, owner.workspaceId, readers)).toMatchObject({ pollItems: 1, tableChanges: 0 });
  expect((await waits(owner)).items.find((i) => i.triggerId === "trg_invoice")).toMatchObject({ pollItems: 2, pollItemIds: ["item_1", "item_2"] });
  expect((await waits(owner, { scope: "agent", agentId: "agent_writer" })).items).toEqual([
    {
      triggerId: "trg_invoice",
      name: "New invoice",
      pollItems: 1,
      tableChanges: 0,
      firstSeen: T3,
      lastSeen: T3,
      pollItemIds: ["item_writer"],
      tableChangeIds: [],
    },
  ]);
  // The workspace's confirmation drops none of Writer's; Writer's drops it, and nothing of the workspace's or Reader's.
  expect(await drop(owner, { pollItemIds: ["item_writer"] })).toEqual({ items: 0 });
  expect(
    await drop(owner, { pollItemIds: ["item_writer", "item_reader", "item_1"], tableChangeIds: ["fire"] }, { scope: "agent", agentId: "agent_writer" }),
  ).toEqual({ items: 1 });
  expect(await owner.db.select({ id: pollItems.id, status: pollItems.status }).from(pollItems).orderBy(pollItems.id)).toEqual([
    { id: "item_1", status: "deferred" },
    { id: "item_2", status: "deferred" },
    { id: "item_reader", status: "deferred" },
    { id: "item_stem", status: "deferred" },
    { id: "item_writer", status: "stopped" },
  ]);
});

test("waits › a confirmation of one budget stops nothing another budget holds now", async () => {
  const { owner, mia } = await flood();
  // Her step's mark names Stem's budget, raised since: only the workspace's holds it now, before the engine's sweep marks it so.
  await owner.db
    .update(stepRuns)
    .set({ pendingAction: held({ scope: "agent", id: "stem", period: "day" }) })
    .where(eq(stepRuns.id, "run_stem_step"));
  await owner.db.update(spendingLimits).set({ amountCents: 100 }).where(eq(spendingLimits.id, "lim_stem"));
  expect(await stop(mia, ["run_stem"], { scope: "agent", agentId: "stem" })).toEqual({ jobs: 0 });
  expect(await statusOf(owner, "run_stem")).toBe("running");
});

test("waits › a drop that waited on its locks past a reset reads the new period", async () => {
  const { owner } = await flood();
  const at = new Date();
  const ids = { pollItemIds: ["item_1"], tableChangeIds: [] };
  // Read at the confirmation, then again once locked: by then the month has ended.
  const across = () => {
    let reads = 0;
    return () => (reads++ === 0 ? at : new Date(at.getTime() + 40 * 86_400_000));
  };
  const dropAcross = () => owner.db.transaction((tx) => dropWaiting(tx, owner.workspaceId, WORKSPACE, ids, across()));
  // $1 a month, this month's spent: the next month has room, so nothing is dropped.
  await owner.db.update(spendingLimits).set({ amountCents: 100 }).where(eq(spendingLimits.id, "lim"));
  await owner.db.insert(spending).values({
    id: "sp",
    workspaceId: owner.workspaceId,
    scope: "workspace",
    periodStart: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)),
    periodEnd: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)),
    settledMicros: 1_000_000,
  });
  expect(await dropAcross()).toBe(0);
  expect(await owner.db.select({ status: pollItems.status }).from(pollItems).where(eq(pollItems.id, "item_1"))).toEqual([{ status: "deferred" }]);
  // $0 a month: the next month holds it too, so the drop goes ahead.
  await owner.db.update(spendingLimits).set({ amountCents: 0 }).where(eq(spendingLimits.id, "lim"));
  expect(await dropAcross()).toBe(1);
});

test("waits › a top-up or a raise since the listing: nothing is dropped or stopped, even before the scheduler or the engine marks it", async () => {
  const { owner, mia } = await flood();
  // A top-up of this month: the workspace's budget has room again, though every item and step still says it holds.
  const now = new Date();
  await owner.db.insert(spending).values({
    id: "sp",
    workspaceId: owner.workspaceId,
    scope: "workspace",
    periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    topUpCents: 100,
  });
  expect(await drop(owner, { pollItemIds: ["item_1", "item_2"], tableChangeIds: ["fire"] })).toEqual({ items: 0 });
  expect(await owner.db.select({ status: pollItems.status }).from(pollItems).where(eq(pollItems.id, "item_1"))).toEqual([{ status: "deferred" }]);
  // A raise of Mia's Stem's budget: a manager doesn't stop another person's Job it let go, nor she her own.
  await owner.db.update(spendingLimits).set({ amountCents: 100 }).where(eq(spendingLimits.id, "lim_stem"));
  await owner.db
    .update(stepRuns)
    .set({ pendingAction: held({ scope: "agent", id: "stem", period: "day" }) })
    .where(eq(stepRuns.id, "run_stem_step"));
  expect(await stop(mia, ["run_stem"], { scope: "agent", agentId: "stem" })).toEqual({ jobs: 0 });
  // The workspace's, its top-up: the Jobs it held go on, whoever's they are.
  expect(await stop(owner, ["run_mail_1", "run_button", "run_consult"])).toEqual({ jobs: 0 });
  expect(await stop(mia, ["run_button"])).toEqual({ jobs: 0 });
  for (const id of ["run_mail_1", "run_button", "run_consult", "run_stem"]) expect(await statusOf(owner, id)).toBe("running");
  expect(await owner.db.select({ id: audit.id }).from(audit).where(eq(audit.action, "budget.stopped"))).toEqual([]);
});
