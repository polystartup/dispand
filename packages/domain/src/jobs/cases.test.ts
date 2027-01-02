import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { checked } from "../access/test-support.ts";
import { agents, audit, cases, fields, runLimits, type RunTrigger, runs, stepRuns, user, workspaceMembers } from "../db/schema.ts";
import { sweepAudit } from "../audit/sweep.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { removeRunContent } from "../retention/runs.ts";
import { sweepContent } from "../retention/sweep.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, recordingHub, secondWorkspace } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { MAX_CASES } from "./cases.ts";

const DAY = 24 * 60 * 60_000;
const now = new Date("2026-06-01T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

const poll = (item = '{"subject":"Invoice 42"}'): RunTrigger => ({
  type: "poll",
  triggerId: "trigger_p",
  itemId: "mail_1",
  toolId: "tool_1",
  action: "list",
  outputs: { item_id: "mail_1", item },
});
const refused = (key: string) => ({ data: { key } });

/** Clerk and the Jobs it ended ten days ago, unless told otherwise; Ana is a member. */
async function setup() {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const engine = new Engine(db, new CliHarnessAdapter(db, recordingHub([]), base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine, now: () => now };
  const ana = await personContext(owner, "ana", "member");
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId, systemPrompt: "" }, { context: owner });
  let made = 0;
  const job = async (trigger: RunTrigger, more: Partial<typeof runs.$inferInsert> = {}) => {
    const id = `run_${++made}`;
    await db.insert(runs).values({
      id,
      workspaceId,
      ownerId: owner.ownerId,
      source: "agent",
      version: 1,
      agentId: clerk.id,
      agentName: "Clerk",
      status: "succeeded",
      trigger,
      createdAt: daysAgo(10),
      finishedAt: daysAgo(10),
      ...more,
    });
    return id;
  };
  const keep = (runId: string, as: typeof ana = ana, note?: string) => call(router.cases.keep, { runId, note }, { context: as });
  const kept = async (id: string) => (await db.select().from(cases).where(eq(cases.id, id)))[0];
  const list = (as: typeof ana = ana) => call(router.cases.list, { agentId: clerk.id }, { context: as });
  /** The content period set by the organization's owner, at `at`; the others as they are by default. */
  const setContentDays = (contentDays: number, at = now) =>
    call(
      router.organization.setRetention,
      { personDays: 90, auditDays: 730, contentDays },
      { context: { ...owner, headers: new Headers([...owner.headers, [ORGANIZATION_HEADER, owner.organizationId]]), now: () => at } },
    );
  const audited = (action: "case.kept" | "case.deleted" | "workspace.contentRemoved") => db.select().from(audit).where(eq(audit.action, action));
  return { owner, ana, db, workspaceId, clerk, job, keep, kept, list, setContentDays, audited };
}

test("a poll item's Job is kept as a case: its input copied, its first line as title, until its Job's content would go", async () => {
  const s = await setup();
  const runId = await s.job(poll("\n  Invoice 42\nPlease pay."));
  const { id } = await s.keep(runId, s.ana, "  Filed under invoices  ");
  expect(await s.kept(id)).toEqual({
    id,
    workspaceId: s.workspaceId,
    agentId: s.clerk.id,
    input: { kind: "poll", itemId: "mail_1", content: "\n  Invoice 42\nPlease pay." },
    title: "Invoice 42",
    note: "Filed under invoices",
    sourceRunId: runId,
    createdBy: "ana",
    createdAt: expect.any(Date),
    // 90 days after the Job ended, 10 days ago.
    contentUntil: daysAgo(-80),
  });
  const [row] = await s.audited("case.kept");
  expect(row).toMatchObject({ ownerId: "ana", jobId: runId, resourceType: "case", resourceId: id, details: { agentId: s.clerk.id } });
  expect(JSON.stringify(row)).not.toMatch(/Invoice|invoices/);
  // A sweep just before that moment leaves the Job its content; just after, it takes it.
  const removedAt = async () => (await s.db.select({ at: runs.contentRemovedAt }).from(runs).where(eq(runs.id, runId)))[0]!.at;
  await sweepContent(s.db, new Date(daysAgo(-80).getTime() - 1000));
  expect([await removedAt(), !!(await s.kept(id))]).toEqual([null, true]);
  await sweepContent(s.db, new Date(daysAgo(-80).getTime() + 1000));
  expect([await removedAt(), await s.kept(id)]).toEqual([expect.any(Date), undefined]);
});

test("a webhook delivery's Job is kept with the first line of its body, cut at 200 characters", async () => {
  const s = await setup();
  const outputs = { delivery_id: "d1", content_type: "text/plain", body: `${"é".repeat(250)}\nmore` };
  const { id } = await s.keep(await s.job({ type: "webhook", triggerId: "trigger_w", itemId: "d1", outputs }));
  expect(await s.kept(id)).toMatchObject({ input: { kind: "webhook", itemId: "d1", outputs }, title: "é".repeat(200), note: null, contentUntil: daysAgo(-80) });
  // Nothing sent: the delivery's id.
  const empty = await s.keep(await s.job({ type: "webhook", triggerId: "trigger_w", itemId: "d2", outputs: { ...outputs, body: " \n" } }));
  expect(await s.kept(empty.id)).toMatchObject({ title: "d2" });
});

test("a table change's Job is kept with its row's title, or the row's id once it is deleted", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Leads" }, { context: s.owner });
  const [name] = await s.db.select({ id: fields.id }).from(fields).where(eq(fields.tableId, table.id));
  const row = await call(router.rows.create, { tableId: table.id, values: { [name!.id]: "Acme" } }, { context: s.owner });
  const change = (row_id: string) => ({ operation: "created", table_id: table.id, row_id, changed_field_ids: "[]", before: "{}", after: "{}" });
  const { id } = await s.keep(await s.job({ type: "event", eventId: "event_1", outputs: change(row.id) }));
  expect(await s.kept(id)).toMatchObject({ input: { kind: "event", eventId: "event_1", outputs: change(row.id) }, title: "Acme", contentUntil: daysAgo(-80) });
  const gone = await s.keep(await s.job({ type: "event", eventId: "event_2", outputs: change("row_gone") }));
  expect(await s.kept(gone.id)).toMatchObject({ title: "row_gone" });
});

test("a row of a table only managers open titles a case by its id, kept by a manager too: every member lists the agent's cases", async () => {
  const s = await setup();
  const table = await call(router.tables.create, { name: "Payroll" }, { context: s.owner });
  const [name] = await s.db.select({ id: fields.id }).from(fields).where(eq(fields.tableId, table.id));
  const row = await call(router.rows.create, { tableId: table.id, values: { [name!.id]: "Salary of Ana" } }, { context: s.owner });
  await call(router.tables.setManagersOnly, { id: table.id, managersOnly: true }, { context: s.owner });
  const outputs = { operation: "created", table_id: table.id, row_id: row.id, changed_field_ids: "[]", before: "{}", after: "{}" };
  const { id } = await s.keep(await s.job({ type: "event", eventId: "event_1", outputs }), s.owner);
  expect(await s.kept(id)).toMatchObject({ title: row.id });
});

test("the time counts from the last end of anything of the Job, as its content's removal does", async () => {
  const s = await setup();
  const runId = await s.job(poll(), { status: "failed" });
  await s.db.insert(stepRuns).values({ id: "step_late", runId, nodeId: "other", status: "succeeded", finishedAt: daysAgo(4) });
  expect(await s.kept((await s.keep(runId)).id)).toMatchObject({ contentUntil: daysAgo(-86) });
});

test("a Job with no input of the three kinds is refused: a chat, a schedule, a button, a consult, a trial, another Job's event", async () => {
  const s = await setup();
  const others: [RunTrigger, Partial<typeof runs.$inferInsert>?][] = [
    [{ type: "manual" }, { cause: { kind: "user", depth: 0 }, def: { trigger: { field: { type: "chat" } } } as never, conversationId: "run_1" }],
    [{ type: "schedule", scheduledFor: "2026-05-22T08:00:00.000Z" }],
    [{ type: "manual" }, { cause: { kind: "user", depth: 0 } }],
    [{ type: "consult", questionId: "question_q", outputs: { question: "Is it?" } }],
    [{ ...poll(), trial: true } as RunTrigger],
    [{ type: "event", eventId: "event_1", outputs: { table_id: "job", job_id: "run_x" } }],
  ];
  // The owner's own chat: readable to them.
  for (const [trigger, more] of others) await expect(s.keep(await s.job(trigger, more), s.owner), trigger.type).rejects.toMatchObject(refused("cases.kinds"));
  expect(await s.db.select().from(cases)).toEqual([]);
});

test("a Job held to an item not open to everyone who opens its agent is refused: the agent's cases are theirs to read", async () => {
  const s = await setup();
  const [clerk] = await s.db.select({ harnessId: agents.harnessId }).from(agents).where(eq(agents.id, s.clerk.id));
  const desk = await call(router.agents.create, { name: "Desk", harnessId: clerk!.harnessId, systemPrompt: "" }, { context: s.owner });
  const change = { kind: "agent" as const, id: desk.id, access: "custom" as const, grants: [{ subject: { userId: "ana" }, level: "view" as const }] };
  await call(router.access.set, await checked(s.owner, change), { context: s.owner });
  const held = await s.job(poll());
  await s.db.insert(runLimits).values({ runId: held, itemType: "agent", itemId: desk.id });
  await expect(s.keep(held)).rejects.toMatchObject(refused("cases.restricted"));
  // Held to its own agent alone, it is kept: whoever reads the case opens that agent.
  const own = await s.job(poll());
  await s.db.insert(runLimits).values({ runId: own, itemType: "agent", itemId: s.clerk.id });
  await expect(s.keep(own)).resolves.toMatchObject({ id: expect.any(String) });
  expect(await s.db.select({ run: cases.sourceRunId }).from(cases)).toEqual([{ run: own }]);
});

test("a Job still going is refused, and one whose content retention removed or is about to", async () => {
  const s = await setup();
  await expect(s.keep(await s.job(poll(), { status: "running", finishedAt: null }))).rejects.toMatchObject(refused("cases.running"));
  // A failed Job whose other branch goes on.
  const branch = await s.job(poll(), { status: "failed" });
  await s.db.insert(stepRuns).values({ id: "step_open", runId: branch, nodeId: "other", status: "running" });
  await expect(s.keep(branch)).rejects.toMatchObject(refused("cases.running"));
  await expect(s.keep(await s.job(poll(), { contentRemovedAt: daysAgo(1) }))).rejects.toMatchObject(refused("cases.removed"));
  await expect(s.keep(await s.job(poll(), { finishedAt: daysAgo(91) }))).rejects.toMatchObject(refused("cases.removed"));
});

test("an agent keeps at most 20 cases, two people keeping at once included; the same Job kept again is the same case", async () => {
  const s = await setup();
  const first = await s.job(poll());
  const { id } = await s.keep(first, s.ana, "First");
  for (let i = 2; i < MAX_CASES; i++) await s.keep(await s.job(poll()));
  const [one, other] = [await s.job(poll()), await s.job(poll())];
  const both = await Promise.allSettled([s.keep(one), s.keep(other, s.owner)]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(both.find((r) => r.status === "rejected")!.reason).toMatchObject({ data: { key: "cases.full", values: { max: 20 } } });
  expect(await s.db.select().from(cases)).toHaveLength(20);
  // Full, the Job already kept still answers its case, as it was.
  expect(await s.keep(first, s.owner, "Second")).toEqual({ id });
  expect(await s.kept(id)).toMatchObject({ note: "First", createdBy: "ana" });
  expect(await s.audited("case.kept")).toHaveLength(20);
});

test("only who works in the agent's workspace, and so may edit it, keeps, lists or deletes its cases", async () => {
  const s = await setup();
  const runId = await s.job(poll());
  const { id } = await s.keep(runId);
  const deleteAs = (context: typeof s.ana) => call(router.cases.delete, { id }, { context });
  // Another workspace's: its Job, its agent and its case are not there.
  const { b } = await secondWorkspace(s.owner);
  await expect(s.keep(runId, b)).rejects.toMatchObject({ code: "NOT_FOUND", ...refused("workflows.runNotFound") });
  await expect(s.list(b)).rejects.toMatchObject({ code: "NOT_FOUND", ...refused("agent.notFound") });
  await expect(deleteAs(b)).rejects.toMatchObject({ code: "NOT_FOUND", ...refused("cases.notFound") });
  // Taken out of the workspace, she may no longer edit its agents.
  await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "ana"));
  for (const attempt of [() => s.keep(runId), () => s.list(), () => deleteAs(s.ana)])
    await expect(attempt()).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|FORBIDDEN)$/) });
  expect(await s.kept(id)).toBeDefined();
});

test("a Job of a deleted agent is refused", async () => {
  const s = await setup();
  await expect(s.keep(await s.job(poll(), { agentId: null }))).rejects.toMatchObject({ code: "NOT_FOUND", ...refused("agent.notFound") });
});

test("the list says what each case is, never its input, and names its Job only to who may open it", async () => {
  const s = await setup();
  const runId = await s.job(poll());
  const { id } = await s.keep(runId, s.ana, "Filed");
  const row = { id, title: '{"subject":"Invoice 42"}', note: "Filed", keptBy: "ana", createdAt: expect.any(Date), contentUntil: daysAgo(-80) };
  expect(await s.list()).toEqual([{ ...row, job: { id: runId, createdAt: daysAgo(10) } }]);
  // In a conversation of the owner's they haven't shared, the Job is theirs alone.
  await s.db.update(runs).set({ conversationId: runId }).where(eq(runs.id, runId));
  expect(await s.list()).toEqual([{ ...row, job: null }]);
  expect(await s.list(s.owner)).toMatchObject([{ job: { id: runId } }]);
});

test("deleting a case records its ids only", async () => {
  const s = await setup();
  const runId = await s.job(poll());
  const { id } = await s.keep(runId, s.ana, "Filed");
  await call(router.cases.delete, { id }, { context: s.owner });
  expect(await s.db.select().from(cases)).toEqual([]);
  const [row] = await s.audited("case.deleted");
  expect(row).toMatchObject({ ownerId: s.owner.ownerId, jobId: runId, resourceType: "case", resourceId: id, details: { agentId: s.clerk.id } });
  expect(JSON.stringify(row)).not.toMatch(/Invoice|Filed/);
});

test("retention deletes a case past its time, never one before it, whatever became of its Job's content", async () => {
  const s = await setup();
  const [past, recent] = [await s.keep(await s.job(poll())), await s.keep(await s.job(poll()))];
  await s.db
    .update(cases)
    .set({ contentUntil: daysAgo(1) })
    .where(eq(cases.id, past.id));
  await s.db
    .update(cases)
    .set({ contentUntil: daysAgo(-1) })
    .where(eq(cases.id, recent.id));
  // Both Jobs are past the period: their content goes.
  await s.db
    .update(runs)
    .set({ finishedAt: daysAgo(91) })
    .where(inArray(runs.status, ["succeeded"]));
  expect(await sweepContent(s.db, now)).toMatchObject({ runs: 2 });
  expect(await s.db.select({ id: cases.id, input: cases.input }).from(cases)).toEqual([
    { id: recent.id, input: { kind: "poll", itemId: "mail_1", content: '{"subject":"Invoice 42"}' } },
  ]);
  const rows = (await s.audited("workspace.contentRemoved")).filter((r) => r.resourceType === "workspace");
  expect(rows).toMatchObject([{ workspaceId: s.workspaceId, actor: { type: "scheduler" }, details: { cases: 1 } }]);
});

test("a content period changed moves its organization's cases with it, so none outlives its Job's content", async () => {
  const s = await setup();
  const { id } = await s.keep(await s.job(poll()));
  const { b } = await secondWorkspace(s.owner);
  const context = { ...b, headers: new Headers([...s.owner.headers, [ORGANIZATION_HEADER, s.owner.organizationId]]) };
  const set = (contentDays: number) => call(router.organization.setRetention, { personDays: 90, auditDays: 730, contentDays }, { context });
  await set(30);
  expect(await s.kept(id)).toMatchObject({ contentUntil: daysAgo(-20) });
  await set(100);
  expect(await s.kept(id)).toMatchObject({ contentUntil: daysAgo(-90) });
  // Kept while the period changes: whichever comes first, the new period is its time.
  const next = await s.job(poll());
  const [during] = await Promise.all([s.keep(next), set(40)]);
  expect(await s.kept(during.id)).toMatchObject({ contentUntil: daysAgo(-30) });
  await set(5);
  expect(await sweepContent(s.db, now)).toMatchObject({ runs: 2 });
  expect(await s.db.select().from(cases)).toEqual([]);
});

test("a case goes with its Job's record when the content period is longer than the record's", async () => {
  const s = await setup();
  await s.setContentDays(3650);
  const runId = await s.job(poll());
  const { id } = await s.keep(runId);
  expect(await s.kept(id)).toMatchObject({ contentUntil: daysAgo(-3640) });
  // Audit rows take the database's clock: on this test's, so they are past their period too.
  await s.db.update(audit).set({ at: now });
  const later = daysAgo(-731);
  await sweepAudit(s.db, later);
  expect(await sweepContent(s.db, later)).toMatchObject({ runs: 0, records: 1 });
  expect(await s.db.select().from(runs).where(eq(runs.id, runId))).toEqual([]);
  expect(await s.kept(id)).toBeUndefined();
  const rows = (await s.audited("workspace.contentRemoved")).filter((r) => r.resourceType === "workspace");
  expect(rows).toMatchObject([{ workspaceId: s.workspaceId, details: { jobs: 1 } }]);
});

test("a longer content period never brings back a case already due", async () => {
  const s = await setup();
  const runId = await s.job(poll());
  const { id } = await s.keep(runId);
  // Its Job emptied, its case not swept yet.
  const later = daysAgo(-81);
  expect(await removeRunContent(s.db, runId, later)).toBe(true);
  await s.setContentDays(3650, later);
  expect(await s.kept(id)).toMatchObject({ contentUntil: daysAgo(-80) });
  await sweepContent(s.db, later);
  expect(await s.kept(id)).toBeUndefined();
});

test("a deleted person's cases stay with the agent; a deleted agent's go", async () => {
  const s = await setup();
  const { id } = await s.keep(await s.job(poll()));
  await s.db.delete(user).where(eq(user.id, "ana"));
  expect(await s.kept(id)).toMatchObject({ createdBy: null });
  expect(await s.list(s.owner)).toMatchObject([{ id, keptBy: null }]);
  await s.db.delete(agents).where(eq(agents.id, s.clerk.id));
  expect(await s.kept(id)).toBeUndefined();
});

test("a Job's page reads its case, whether its input may be kept, until when, and whether its agent holds the most", async () => {
  const s = await setup();
  const forJob = (runId: string, as: typeof s.ana = s.ana) => call(router.cases.forJob, { runId }, { context: as });
  const runId = await s.job(poll());
  expect(await forJob(runId)).toEqual({ caseId: null, keepable: true, removed: false, contentUntil: daysAgo(-80), full: false });
  const { id } = await s.keep(runId);
  expect(await forJob(runId)).toMatchObject({ caseId: id });
  // A chat has no input to keep; a Job whose content went, or is due, has none left.
  expect(await forJob(await s.job({ type: "manual" }))).toMatchObject({ keepable: false });
  expect(await forJob(await s.job(poll(), { contentRemovedAt: daysAgo(1) }))).toMatchObject({ removed: true, contentUntil: null });
  expect(await forJob(await s.job(poll(), { finishedAt: daysAgo(91) }))).toMatchObject({ removed: true, contentUntil: null });
  for (let i = 1; i < MAX_CASES; i++) await s.keep(await s.job(poll()));
  expect(await forJob(await s.job(poll()))).toMatchObject({ full: true });
  const { b } = await secondWorkspace(s.owner);
  await expect(forJob(runId, b)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
