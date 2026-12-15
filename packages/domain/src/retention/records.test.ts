import { call } from "@orpc/server";
import { asc, eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Db } from "../db/client.ts";
import { attachments, audit, events, messages, organizations, pollItems, questions, roots, runs, stepRuns, triggers, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { RECORD_BATCH } from "./records.ts";
import { sweepContent } from "./sweep.ts";

const DAY = 24 * 60 * 60_000;
const now = new Date("2026-06-01T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

/** A run of `workspaceId` ended `finishedAt`, its content already removed, with a step, a message, a question and a file of its own. */
async function endedRun(db: Db, id: string, place: { workspaceId: string; ownerId: string }, finishedAt: Date) {
  await db.insert(runs).values({ id, ...place, version: 1, status: "succeeded", finishedAt, contentRemovedAt: finishedAt });
  await db.insert(stepRuns).values({ id: `${id}_step`, runId: id, nodeId: "job", status: "succeeded" });
  await db.insert(messages).values({ id: `${id}_m`, runId: id, stepRunId: `${id}_step`, role: "user", text: "" });
  await db.insert(questions).values({
    id: `${id}_q`,
    runId: id,
    stepRunId: `${id}_step`,
    placement: "chat",
    payload: { kind: "choice", questions: [] },
    status: "answered",
  });
  await db.insert(attachments).values({ id: `${id}_file`, ...place, jobId: id, name: "a.txt", mime: "application/octet-stream", size: 1, image: false });
}

const ids = async (db: Db, table: typeof runs | typeof stepRuns | typeof messages | typeof questions) =>
  (await db.select({ id: table.id }).from(table).orderBy(asc(table.id))).map((r) => r.id);

test("a run's record goes with every row of it once past its organization's Audit period; what points at it loses the link", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await db.insert(organizations).values({ id: "org_b" });
  await db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await db.update(organizations).set({ auditRetentionDays: 1000 }).where(eq(organizations.id, "org_b"));
  await endedRun(db, "run_old", { workspaceId, ownerId }, daysAgo(731));
  await endedRun(db, "run_recent", { workspaceId, ownerId }, daysAgo(729));
  await endedRun(db, "run_b", { workspaceId: "ws_b", ownerId }, daysAgo(731));

  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 1 });
  expect(await ids(db, runs)).toEqual(["run_b", "run_recent"]);
  expect(await ids(db, stepRuns)).toEqual(["run_b_step", "run_recent_step"]);
  expect(await ids(db, messages)).toEqual(["run_b_m", "run_recent_m"]);
  expect(await ids(db, questions)).toEqual(["run_b_q", "run_recent_q"]);
  // Its file stays, no longer the Job's: the attachment sweep takes it as any file of no Job.
  expect(await db.select({ id: attachments.id, jobId: attachments.jobId }).from(attachments).where(eq(attachments.id, "run_old_file"))).toEqual([
    { id: "run_old_file", jobId: null },
  ]);
  expect(await db.select({ details: audit.details, actor: audit.actor }).from(audit).where(eq(audit.action, "workspace.contentRemoved"))).toEqual([
    { details: { jobs: 1 }, actor: { type: "scheduler" } },
  ]);
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
});

test("a run keeps its record while something of it is live, and the sweep goes through every due run, a batch at a time", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await endedRun(db, "run_branch", { workspaceId, ownerId }, daysAgo(800));
  await db.insert(stepRuns).values({ id: "run_branch_other", runId: "run_branch", nodeId: "other", status: "running" });
  await endedRun(db, "run_asked", { workspaceId, ownerId }, daysAgo(800));
  // A checkpoint's Approval its root still waits on.
  await db.update(questions).set({ status: "pending" }).where(eq(questions.id, "run_asked_q"));
  // A row it wrote, still to match: the scheduler reads its writer.
  await endedRun(db, "run_wrote", { workspaceId, ownerId }, daysAgo(800));
  await db.insert(events).values({
    id: "evt_held",
    workspaceId,
    tableId: "tbl_1",
    rowId: "row_1",
    operation: "updated",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "job", runId: "run_wrote" },
    createdAt: daysAgo(800),
  });
  const due = RECORD_BATCH + 3;
  await db.insert(runs).values(
    Array.from({ length: due }, (_, i) => ({
      id: `run_${String(i).padStart(4, "0")}`,
      workspaceId,
      ownerId,
      version: 1,
      status: "failed" as const,
      finishedAt: daysAgo(800),
      contentRemovedAt: daysAgo(700),
    })),
  );
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: due });
  expect(await ids(db, runs)).toEqual(["run_asked", "run_branch", "run_wrote"]);
  // Matched since, its fires all started: its writer goes on the next sweep, its values with the event's own.
  await db
    .update(events)
    .set({ processedAt: daysAgo(799) })
    .where(eq(events.id, "evt_held"));
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 1, items: 0, records: 1 });
  expect(await ids(db, runs)).toEqual(["run_asked", "run_branch"]);
});

test("a failed run's branch that ended later keeps the run's record until the record period has passed since that end", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  // The run ended 800 days ago; its other branch went on and ended 100 days ago.
  await endedRun(db, "run_late", { workspaceId, ownerId }, daysAgo(800));
  await db.insert(stepRuns).values({ id: "run_late_other", runId: "run_late", nodeId: "other", status: "failed", finishedAt: daysAgo(100) });
  expect(await sweepContent(db, now)).toMatchObject({ records: 0 });
  // 730 days, counted from the branch's end.
  expect(await sweepContent(db, new Date(now.getTime() + 629 * DAY))).toMatchObject({ records: 0 });
  expect(await sweepContent(db, new Date(now.getTime() + 631 * DAY))).toMatchObject({ records: 1 });
  expect(await ids(db, runs)).toEqual([]);
});

test("a chat keeps its record while a Job of its root still goes on, and a poll's Job while its item waits for another", async () => {
  const context = await ownerContext();
  const { db, ownerId, workspaceId } = context;
  // A chat whose root still has a Job going: a checkpoint would ask in the chat.
  await endedRun(db, "run_chat", { workspaceId, ownerId }, daysAgo(800));
  await db.insert(roots).values({ id: "root_chat", workspaceId, ownerId, kind: "chat", runId: "run_chat" });
  await db.insert(runs).values({ id: "run_child", workspaceId, ownerId, version: 1, status: "running", rootId: "root_chat" });
  // A poll's Job, its item handed back and waiting for another Job: its Jobs are what the retry counts.
  const { runnerId } = await runnerWithClis(context, "Runner");
  const harness = await call(router.harnesses.create, { name: "Codex", runnerId, kind: "codex", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  await db.insert(triggers).values({
    id: "trg_poll",
    ownerId,
    agentId: agent.id,
    kind: "poll",
    name: "New mail",
    instructions: "Triage.",
    config: { kind: "poll", toolId: "tool_1", action: "list", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 },
    enabled: true,
  } as never);
  await endedRun(db, "run_polled", { workspaceId, ownerId }, daysAgo(800));
  await db
    .update(runs)
    .set({ triggerId: "trg_poll", cause: { kind: "poll", triggerId: "trg_poll", itemId: "mail_1", depth: 0 } })
    .where(eq(runs.id, "run_polled"));
  await db.insert(pollItems).values({ id: "item_1", triggerId: "trg_poll", itemId: "mail_1", content: "", firstSeen: daysAgo(801), status: "deferred" });
  expect(await sweepContent(db, now)).toMatchObject({ records: 0 });
  // The item started its next Job, which is still going: it may still hand the item back.
  await db.insert(runs).values({ id: "run_next", workspaceId, ownerId, version: 1, status: "running" });
  await db.update(pollItems).set({ status: "started", runId: "run_next" }).where(eq(pollItems.id, "item_1"));
  expect(await sweepContent(db, now)).toMatchObject({ records: 0 });
  // Both Jobs ended: the chat, its Job and the poll's first Job go; the recent one stays.
  await db
    .update(runs)
    .set({ status: "succeeded", finishedAt: daysAgo(800), contentRemovedAt: daysAgo(700) })
    .where(eq(runs.id, "run_child"));
  await db
    .update(runs)
    .set({ status: "succeeded", finishedAt: daysAgo(1) })
    .where(eq(runs.id, "run_next"));
  expect(await sweepContent(db, now)).toMatchObject({ records: 3 });
  expect(await ids(db, runs)).toEqual(["run_next"]);
});

test("a 90-day Audit period keeps run records 730 days; a 1000-day one keeps them 1000", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  await db.insert(organizations).values({ id: "org_long" });
  await db.insert(workspaces).values({ id: "ws_long", organizationId: "org_long" });
  await db.update(organizations).set({ auditRetentionDays: 90 }).where(eq(organizations.id, organizationId));
  await db.update(organizations).set({ auditRetentionDays: 1000 }).where(eq(organizations.id, "org_long"));
  await endedRun(db, "run_short_100", { workspaceId, ownerId }, daysAgo(100));
  await endedRun(db, "run_short_729", { workspaceId, ownerId }, daysAgo(729));
  await endedRun(db, "run_short_731", { workspaceId, ownerId }, daysAgo(731));
  await endedRun(db, "run_long_731", { workspaceId: "ws_long", ownerId }, daysAgo(731));
  await endedRun(db, "run_long_999", { workspaceId: "ws_long", ownerId }, daysAgo(999));
  await endedRun(db, "run_long_1001", { workspaceId: "ws_long", ownerId }, daysAgo(1001));
  // An Audit row about one, written since it ended (its failure seen to on day 700): the run waits for it.
  await db.insert(audit).values({
    id: "aud_ack",
    workspaceId,
    ownerId,
    at: daysAgo(31),
    actor: { type: "user", userId: ownerId },
    jobId: "run_short_731",
    action: "job.failureAcknowledged",
    resourceType: "job",
    resourceId: "run_short_731",
    result: "ok",
    details: {},
  });
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 1 });
  expect(await ids(db, runs)).toEqual(["run_long_731", "run_long_999", "run_short_100", "run_short_729", "run_short_731"]);
  // The Audit's sweep takes the row past its 90 days: the run goes on the next sweep.
  await db.delete(audit).where(eq(audit.id, "aud_ack"));
  expect(await sweepContent(db, now)).toMatchObject({ records: 1 });
  expect(await ids(db, runs)).toEqual(["run_long_731", "run_long_999", "run_short_100", "run_short_729"]);
});

test("a short Audit period prunes only the Audit: a run's content keeps to the content period", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  await db.update(organizations).set({ auditRetentionDays: 30, contentRetentionDays: 90 }).where(eq(organizations.id, organizationId));
  await db.insert(runs).values({ id: "run_40", workspaceId, ownerId, version: 1, status: "succeeded", error: "words", finishedAt: daysAgo(40) });
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  expect(await db.select({ error: runs.error, removed: runs.contentRemovedAt }).from(runs)).toEqual([{ error: "words", removed: null }]);
});

test("a conversation keeps its record while a run it consulted is kept: its own pointer doesn't keep it", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await endedRun(db, "run_chat", { workspaceId, ownerId }, daysAgo(800));
  await endedRun(db, "run_consult", { workspaceId, ownerId }, daysAgo(100));
  await endedRun(db, "run_alone", { workspaceId, ownerId }, daysAgo(800));
  await db
    .update(runs)
    .set({ conversationId: "run_chat" })
    .where(inArray(runs.id, ["run_chat", "run_consult"]));
  await db.update(runs).set({ conversationId: "run_alone" }).where(eq(runs.id, "run_alone"));
  expect(await sweepContent(db, now)).toMatchObject({ records: 1 });
  expect(await ids(db, runs)).toEqual(["run_chat", "run_consult"]);
  // Its consult past the period too: the consult goes first, then the conversation.
  await db
    .update(runs)
    .set({ finishedAt: daysAgo(800) })
    .where(eq(runs.id, "run_consult"));
  expect(await sweepContent(db, now)).toMatchObject({ records: 1 });
  expect(await ids(db, runs)).toEqual(["run_chat"]);
  expect(await sweepContent(db, now)).toMatchObject({ records: 1 });
  expect(await ids(db, runs)).toEqual([]);
});
