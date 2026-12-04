import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, events, eventFires, pollItems, runs, stepRuns, triggers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { recordPaused } from "./audit.ts";
import { NOTHING_WAITS, waitingCounts, WAITING_FOR_BUDGET } from "./waits.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

const T1 = new Date("2026-12-01T08:00:00Z");
const T2 = new Date("2026-12-02T08:00:00Z");
const T3 = new Date("2026-12-03T08:00:00Z");

/** Held at the workspace's budget, or at another one's (`by`). */
const held = (by: object = { scope: "workspace", period: "month" }) => ({ kind: "start", paused: "budget", by }) as never;

/**
 * A workspace whose monthly budget holds: the owner's chat with Writer, Mia's button Job, two Jobs
 * of Writer's trigger Mail and one of a deleted trigger, Mia's workflow run, a consult and Mia's
 * Stem's chat; waiting items of New invoice and Mail, and one of Mia's Stem's trigger. A Job held
 * at Writer's own budget isn't the workspace's.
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
    { ...base, id: "stem_mia", ownerId: "mia", name: "Stem", builtIn: "assistant" },
  ]);
  const button = { kind: "manual", placement: "button" } as never;
  await owner.db.insert(triggers).values([
    { id: "trg_mail", agentId: "agent_writer", kind: "manual", name: "Mail", config: button },
    { id: "trg_invoice", agentId: "agent_writer", kind: "poll", name: "New invoice", config: button },
    { id: "trg_mia", agentId: "stem_mia", kind: "poll", name: "Mia's inbox", config: button },
  ]);
  const job = async (id: string, over: Partial<typeof runs.$inferInsert>, pendingAction = held(), start?: object) => {
    await owner.db
      .insert(runs)
      .values({ id, workspaceId: owner.workspaceId, ownerId: owner.ownerId, source: "agent", agentId: "agent_writer", version: 1, status: "running", ...over });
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
  await job("run_stem", { ownerId: "mia", agentId: "stem_mia", cause: { kind: "user", depth: 0 } }, held(), chat);
  await job("run_writers", { jobTriggerId: "trg_mail", jobTriggerName: "Mail" }, held({ scope: "agent", id: "agent_writer", period: "day" }));
  const item = (id: string, triggerId: string, firstSeen: Date) => ({
    id,
    ownerId: owner.ownerId,
    triggerId,
    itemId: id,
    content: "{}",
    firstSeen,
    status: "deferred" as const,
    message: WAITING_FOR_BUDGET,
  });
  await owner.db.insert(pollItems).values([item("item_1", "trg_invoice", T1), item("item_2", "trg_invoice", T2), item("item_mia", "trg_mia", T1)]);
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
  await owner.db
    .insert(eventFires)
    .values({ id: "fire", ownerId: owner.ownerId, triggerId: "trg_mail", eventId: "event", status: "deferred", message: WAITING_FOR_BUDGET, createdAt: T3 });
  return { owner, mia };
}

const waits = (context: Owner, subject: object = { scope: "workspace" }) => call(router.spending.waits, { subject } as never, { context });

test("what waits › a reached budget's work in groups, and what the reader may not see folded into unnamed counts", async () => {
  const { owner } = await flood();
  expect(await waits(owner)).toEqual({
    started: { count: 2, since: null },
    triggers: [
      { triggerId: "trg_mail", name: "Mail", deleted: false, count: 2, since: null },
      { triggerId: "trg_gone", name: "Old mail", deleted: true, count: 1, since: null },
    ],
    workflowRuns: null,
    consults: { count: 1, since: null },
    items: [
      { triggerId: "trg_invoice", name: "New invoice", pollItems: 2, tableChanges: 0, firstSeen: T1, lastSeen: T2 },
      { triggerId: "trg_mail", name: "Mail", pollItems: 0, tableChanges: 1, firstSeen: T3, lastSeen: T3 },
    ],
    // Mia's workflow run and her Stem's chat; her Stem's trigger's item.
    other: { jobs: 2, items: 1 },
  });
});

test("what waits › folded groups name nothing, and every reader's groups add up to what the budget holds", async () => {
  const { owner, mia } = await flood();
  const total = await waitingCounts(owner.db, owner.workspaceId, { scope: "workspace", period: "month" });
  const jobsOf = (w: Awaited<ReturnType<typeof waits>>) =>
    [w.started, w.workflowRuns, w.consults, ...w.triggers].reduce((n, g) => n + (g?.count ?? 0), 0) + w.other.jobs;
  const itemsOf = (w: Awaited<ReturnType<typeof waits>>) => w.items.reduce((n, i) => n + i.pollItems + i.tableChanges, 0) + w.other.items;
  for (const context of [owner, mia]) {
    const w = await waits(context);
    expect(jobsOf(w)).toBe(total.jobs + total.chats + total.consults + total.workflowRuns);
    expect(itemsOf(w)).toBe(total.pollItems + total.tableChanges);
  }
  // Mia sees her own workflow run and her Stem's chat and trigger; to the owner, they are only counts.
  const own = await waits(mia);
  expect(own).toMatchObject({ started: { count: 3 }, workflowRuns: { count: 1 }, other: { jobs: 0, items: 0 } });
  expect(own.items.map((i) => i.name)).toContain("Mia's inbox");
  expect(JSON.stringify(await waits(owner))).not.toMatch(/mia|Mia/);
});

test("what waits › an agent's, a trigger's and the reader's Stem's budget hold only their own work", async () => {
  const { owner, mia } = await flood();
  expect(await waits(owner, { scope: "agent", agentId: "agent_writer" })).toMatchObject({
    started: null,
    triggers: [{ triggerId: "trg_mail", count: 1 }],
    other: { jobs: 0 },
  });
  // Nothing waits at Mail's own budget, nor at the owner's Stem's.
  expect(await waits(owner, { scope: "trigger", triggerId: "trg_mail" })).toMatchObject({ started: null, triggers: [], other: { jobs: 0 } });
  expect(await waits(owner, { scope: "stem" })).toMatchObject({ started: null, other: { jobs: 0 } });
  // Mia's Stem and its trigger hold nothing to anyone else, as ids that name nothing: her trigger's waiting item isn't even counted.
  for (const subject of [
    { scope: "agent", agentId: "stem_mia" },
    { scope: "trigger", triggerId: "trg_mia" },
    { scope: "trigger", triggerId: "trg_none" },
  ])
    expect(await waits(owner, subject)).toEqual(NOTHING_WAITS);
  await owner.db
    .update(stepRuns)
    .set({ pendingAction: held({ scope: "stem", id: "mia", period: "day" }) })
    .where(eq(stepRuns.id, "run_stem_step"));
  expect(await waits(mia, { scope: "stem" })).toMatchObject({ started: { count: 1 }, other: { jobs: 0 } });
});

test("what waits › a group of Jobs says since when its first one paused", async () => {
  const { owner } = await flood();
  const before = new Date();
  await owner.db.transaction((tx) => recordPaused(tx, "run_mail_1_step", "budget"));
  const mail = (await waits(owner)).triggers.find((t) => t.triggerId === "trg_mail");
  expect(mail?.since?.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
});
