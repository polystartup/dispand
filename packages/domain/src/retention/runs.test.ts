import { call } from "@orpc/server";
import { eq, getTableColumns, getTableName, is, sql, type Table } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test } from "vitest";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import {
  artifacts,
  audit,
  chatQueue,
  cloudSessions,
  messageParts,
  messages,
  organizations,
  proposals,
  questions,
  runs,
  setupSteps,
  stepRuns,
  waits,
  workspaces,
} from "../db/schema.ts";
import { inScope, setTenancy, shared, SYSTEM } from "../db/scope.ts";
import { proposable } from "../platform/proposals.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ownerContext, recordScopes } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER } from "../workspace/authorize.ts";
import { STOPPED } from "../engine/errors.ts";
import { afterRun, runCursor } from "./period.ts";
import { RUN_ROWS, RUN_ROWS_DELETED } from "./runs.ts";
import { answerWithoutWords, CONTENT_ITEMS, payloadWithoutWords } from "./words.ts";
import { contentSweepScopes, RUN_BATCH, sweepContent } from "./sweep.ts";

const DAY = 24 * 60 * 60_000;
const now = new Date("2026-06-01T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

/** Tables that point at a run's rows yet hold none of its content, and why. */
const OUTSIDE: Record<string, string> = {
  trigger_fires: "ids and times of a trigger's firing",
  schedule_fires: "ids and times of a schedule's firing",
  event_fires: "ids, a status and a stored refusal key",
  take_rows: "ids, a state and times of a Take next list's row",
  poll_items: "a polled item: its own content is retention's too, swept as an item",
  run_limits: "ids: the restricted items a run has used, which who may read it goes by",
  conversation_reads: "ids: which conversations of its person a conversation read, and the runners it left",
  attachments: "files: a Job's go with the messages that carried them (`sweepAttachments`)",
  cases: "a kept copy of its Job's input, with a title and a note: content, deleted at its own time (`retention/cases.ts`), or with its Job's record",
  personal_grants: "ids and times of a personal action's grant",
  plugin_readings: "a plugin version's reading by Stem: its status, a kind of reason, and the uses it judged by id and name, kept with the plugin",
  plugin_conflicts: "a plugin update's conflicts still to decide: what the owner compares, kept until the plugin or its element goes",
  push_deliveries: "ids and times of a push",
  push_failure_deliveries: "ids and times of a failed Job's push",
  email_deliveries: "ids and times of a notice e-mail",
  email_failure_deliveries: "ids and times of a failed Job's notice e-mail",
  note_push_deliveries: "ids and times of a note's push",
  tool_effects: "ids, an action's name, a keyed fingerprint of its input and a state: deleted with its Job's record",
  published_branches: "a branch Dispand published: names, a commit and a pull request's number, kept past its Job, whose id it loses with the Job's record",
};

test("every column of a run's rows is either its record or its content, and every table pointing at them is listed", () => {
  for (const { table, removed, kept } of RUN_ROWS) {
    const name = getTableName(table);
    expect([...removed, ...kept].sort(), name).toEqual(Object.keys(getTableColumns(table)).sort());
    expect(new Set([...removed, ...kept]).size, name).toBe(removed.length + kept.length);
  }
  const listed = new Set<Table>([...RUN_ROWS.map((r) => r.table), ...RUN_ROWS_DELETED]);
  const runTables = new Set(["runs", "step_runs", "messages", "questions"]);
  const pointing = (Object.values(schema) as unknown[])
    .filter((t): t is PgTable => is(t, PgTable))
    .filter((t) => getTableConfig(t).foreignKeys.some((fk) => runTables.has(getTableName(fk.reference().foreignTable))));
  for (const table of pointing) {
    if (listed.has(table)) continue;
    expect(OUTSIDE[getTableName(table)], `${getTableName(table)} points at a run's rows: list it in RUN_ROWS, RUN_ROWS_DELETED or OUTSIDE`).toBeTruthy();
  }
});

/** A run of `workspaceId` over since `finishedAt`, with content in every row a run has. */
async function pastRun(
  db: Db,
  id: string,
  { workspaceId, ownerId }: { workspaceId: string; ownerId: string },
  finishedAt: Date | null,
  status: "succeeded" | "failed" | "running" = "failed",
) {
  await db.insert(runs).values({
    id,
    workspaceId,
    ownerId,
    source: "agent",
    version: 1,
    agentName: "Writer",
    status,
    trigger: { type: "poll", triggerId: "trg_1", itemId: "item_1", toolId: "tool_1", action: "list", outputs: { item: '{"subject":"Salary"}' } },
    error: "The tool said: account 42 is overdrawn",
    // Its agent's words and a branch name it chose: content, both gone with it.
    proof: [
      { kind: "claim", text: "Checked Bob's salary", at: now.toISOString() },
      { kind: "published", repository: "acme/pay", branch: "fix/bob-salary", sha: "c".repeat(40), confirmed: true, at: now.toISOString() },
    ],
    def: { nodes: [] } as never,
    createdAt: finishedAt ?? now,
    finishedAt,
    conversationId: id,
    sharedAt: finishedAt,
  });
  await db.insert(stepRuns).values({
    id: `${id}_step`,
    runId: id,
    nodeId: "job",
    status: status === "running" ? "running" : "failed",
    sessionId: `${id}_ses`,
    start: { prompt: "The item: Salary", runKey: id } as never,
    outputs: { answer: "Paid" },
    error: "stderr: Salary",
    inputTokens: 120,
    outputTokens: 30,
  });
  await db.insert(messages).values([
    { id: `${id}_m1`, runId: id, stepRunId: `${id}_step`, ownerId, role: "user", text: "Pay the salary", files: [{ id: "att_1", name: "payslip.pdf" }] },
    { id: `${id}_m2`, runId: id, stepRunId: `${id}_step`, role: "assistant", text: "Paid 3000", endedAt: new Date("2026-01-01T10:00:00Z") },
    {
      id: `${id}_m3`,
      runId: id,
      stepRunId: `${id}_step`,
      role: "tool",
      text: "bank_pay",
      toolCall: { toolCallId: "call_1", turnId: "turn_1", args: { amount: 3000 } } as never,
      result: { kind: "text", text: "ok" } as never,
      args: [{ name: "amount", value: "3000" }],
    },
  ]);
  await db.insert(messageParts).values({ messageId: `${id}_m2`, text: " and more" });
  await db.insert(chatQueue).values([
    { id: `${id}_q`, runId: id, stepRunId: `${id}_step`, ownerId, state: "failed", text: "Also pay Bob", error: "Bob is unknown" },
    // Still queued: its runner went away with the chat.
    { id: `${id}_q2`, runId: id, stepRunId: `${id}_step`, ownerId, state: "pending", text: "And Carol" },
  ]);
  await db
    .insert(artifacts)
    .values({ id: `${id}_art`, runId: id, stepRunId: `${id}_step`, messageId: `${id}_m3`, title: "Salaries", format: "html", code: "<p>3000</p>" });
  const question = (suffix: string, kind: "question" | "approval" | "consult", payload: unknown, answer: unknown, remember: unknown = null) => ({
    id: `${id}_${suffix}`,
    runId: id,
    stepRunId: `${id}_step`,
    ownerId,
    placement: "chat" as const,
    kind,
    payload: payload as never,
    answer: answer as never,
    remember: remember as never,
    status: "answered" as const,
  });
  await db
    .insert(questions)
    .values([
      question(
        "choice",
        "question",
        { kind: "choice", questions: [{ question: "Pay whom?", header: "Who", options: [{ label: "Bob" }], multiSelect: false }] },
        { kind: "choice", answers: { "Pay whom?": "Bob" } },
      ),
      question(
        "permission",
        "approval",
        { kind: "permission", toolName: "bank_pay", input: { amount: 3000 }, canAlwaysAllow: true },
        { kind: "permission", decision: "deny", message: "Not this month", remember: "run" },
        { scopes: ["run"], subject: { kind: "cli", rule: "Bash(pay --amount 3000)" } },
      ),
      question(
        "outputs",
        "question",
        { kind: "confirm-outputs", values: { total: "3000" } },
        { kind: "confirm-outputs", confirmed: false, feedback: "Too much" },
      ),
      question(
        "consult",
        "consult",
        { kind: "consult", agentId: "agt_books", question: "Is 3000 right?" },
        { kind: "consult", outcome: "answered", text: "Yes" },
      ),
      question("pending", "question", { kind: "consult", agentId: "agt_books", question: "Still there?" }, null),
    ]);
  const proposal = { ownerId, runId: id, agentId: "agt_books" };
  const entry = { scope: "table", tableId: "table_1", path: "bob.md", name: "Bob's pay", description: "Bob earns 3,000", type: "fact", body: "3,000 a month" };
  await db.insert(proposals).values([
    {
      ...proposal,
      id: `${id}_prop`,
      items: [
        { tool: "tables_create", input: { name: "Salaries" }, usedAt: "2026-01-01T00:00:00Z", createdId: "table_1" },
        { tool: "rows_create", input: { tableId: { $item: 0 }, values: { field_1: "3,000" } }, usedAt: "2026-01-01T00:00:00Z" },
        { tool: "memory_add", input: entry, usedAt: "2026-01-01T00:00:00Z", failed: true },
      ],
      status: "approved",
      outcome: "Track the salaries paid",
      difference: "Each salary paid then gets a row.",
      groups: [{ name: "Salaries are tracked", items: [0, 1, 2] }],
      setupNotes: ["Salaries of 3,000 were left out."],
    },
    // One call each, as a steered Job's are stored (`proposeCall`): never asked for, declined, and asked still.
    { ...proposal, id: `${id}_prop_draft`, items: [{ tool: "memory_update", input: entry }], status: "draft" },
    { ...proposal, id: `${id}_prop_no`, items: [{ tool: "rows_update", input: { id: "row_1", values: { field_1: "3,000" } } }], status: "declined" },
    { ...proposal, id: `${id}_prop_asked`, items: [{ tool: "memory_remove", input: { scope: "agent", path: "bob.md" } }], status: "asked" },
    { ...proposal, id: `${id}_prop_rows`, items: [{ tool: "rows_delete", input: { ids: ["row_1"] } }], status: "approved" },
  ]);
  await db.insert(setupSteps).values({
    id: `${id}_sts`,
    runId: id,
    title: "Tell Bob's bank",
    note: "He earns 3,000",
    otherwise: "Read bob.md instead",
    instructions: ["Open bob.md"],
    required: true,
    state: "done",
    changedAt: finishedAt,
  });
  // A row wait it settled: its filters hold what the agent wrote.
  await db.insert(waits).values({
    id: `${id}_wait`,
    stepRunId: `${id}_step`,
    runId: id,
    workspaceId,
    kind: "row",
    tableId: "table_1",
    rowId: "row_1",
    filters: [{ fieldId: "fld_1", op: "is", value: "Salary" }],
    floor: "1",
    dueAt: finishedAt ?? new Date(),
    state: "met",
    metBy: "2",
  });
  await db.insert(cloudSessions).values({
    id: `${id}_ses`,
    stepRunId: `${id}_step`,
    harnessId: "harness_cloud",
    start: { prompt: "The item: Salary", runKey: id } as never,
    items: [{ role: "user", text: "The item: Salary" }] as never,
    status: "done",
  });
}

/** Every row of the run, column by column. */
async function rowsOf(db: Db, id: string) {
  return {
    runs: await db.select().from(runs).where(eq(runs.id, id)),
    step_runs: await db.select().from(stepRuns).where(eq(stepRuns.runId, id)),
    messages: await db.select().from(messages).where(eq(messages.runId, id)).orderBy(messages.position),
    chat_queue: await db.select().from(chatQueue).where(eq(chatQueue.runId, id)).orderBy(chatQueue.id),
    artifacts: await db.select().from(artifacts).where(eq(artifacts.runId, id)),
    questions: await db.select().from(questions).where(eq(questions.runId, id)).orderBy(questions.id),
    proposals: await db.select().from(proposals).where(eq(proposals.runId, id)).orderBy(proposals.id),
    setup_steps: await db.select().from(setupSteps).where(eq(setupSteps.runId, id)),
    waits: await db.select().from(waits).where(eq(waits.runId, id)),
  } as Record<string, Record<string, unknown>[]>;
}

/** The items of `pastRun`'s proposals once swept, in the order of their ids: where each wrote stays, what it wrote doesn't. */
const SWEPT_ITEMS = [
  [
    { tool: "tables_create", input: { name: "Salaries" }, usedAt: "2026-01-01T00:00:00Z", createdId: "table_1" },
    { tool: "rows_create", input: { tableId: { $item: 0 } }, usedAt: "2026-01-01T00:00:00Z", contentRemoved: true },
    { tool: "memory_add", input: { scope: "table", tableId: "table_1" }, usedAt: "2026-01-01T00:00:00Z", failed: true, contentRemoved: true },
  ],
  [{ tool: "memory_remove", input: { scope: "agent" }, contentRemoved: true }],
  [{ tool: "memory_update", input: { scope: "table", tableId: "table_1" }, contentRemoved: true }],
  [{ tool: "rows_update", input: { id: "row_1" }, contentRemoved: true }],
  [{ tool: "rows_delete", input: { ids: ["row_1"] } }],
];

test("every write a proposal may list is placed: content a sweep removes, or what stays", () => {
  // Stays: the workspace's configuration (its skills too), rows named by id alone, and an import, which names its file and fields by id. A page outlives the chat that made it.
  const stays =
    /^(tables|fields|agents|triggers|tools|plugins|marketplaces|harnesses|workspace|spending|pages|workflows|skills)_|^rows_delete$|^rows_import_file$/;
  const names = ALL_TOOLS.filter(proposable).map((t) => t.name);
  expect(names.filter((name) => !stays.test(name)).sort()).toEqual([...CONTENT_ITEMS].sort());
});

test("0173 empties the proposals of runs swept before it as a sweep does, and no other", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await pastRun(db, "run_old", { workspaceId, ownerId }, daysAgo(91));
  await pastRun(db, "run_recent", { workspaceId, ownerId }, daysAgo(89));
  const recent = await rowsOf(db, "run_recent");
  await db.update(runs).set({ contentRemovedAt: now }).where(eq(runs.id, "run_old"));
  await db.execute(sql.raw(await readFile(new URL("../../drizzle/0173_proposal_run_content.sql", import.meta.url), "utf8")));
  const { proposals: old } = await rowsOf(db, "run_old");
  expect(old!.map((p) => p.items)).toEqual(SWEPT_ITEMS);
  expect(old!.every((p) => p.outcome === null && p.difference === null && p.groups === null)).toBe(true);
  expect(await rowsOf(db, "run_recent")).toEqual(recent);
});

const empty = (value: unknown) => value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);

test("a run's content goes once it has been over for its organization's content period; its record stays", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await pastRun(db, "run_old", { workspaceId: workspaceId, ownerId }, daysAgo(91));
  await pastRun(db, "run_recent", { workspaceId: workspaceId, ownerId }, daysAgo(89));
  await pastRun(db, "run_going", { workspaceId: workspaceId, ownerId }, null, "running");
  const before = await rowsOf(db, "run_old");
  const untouched = { recent: await rowsOf(db, "run_recent"), going: await rowsOf(db, "run_going") };

  expect(await sweepContent(db, now)).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
  const after = await rowsOf(db, "run_old");
  for (const { table, removed, kept } of RUN_ROWS) {
    const name = getTableName(table);
    expect(after[name]!.length, name).toBe(before[name]!.length);
    after[name]!.forEach((row, i) => {
      // The marker is set, and a message still queued is closed (checked below).
      for (const column of kept)
        if (column !== "contentRemovedAt" && !(name === "chat_queue" && column === "state"))
          expect(row[column], `${name}.${column}`).toEqual(before[name]![i]![column]);
      // The kinds, decisions and ids some of them keep are checked below; the rest is empty.
      for (const column of removed) if (!["trigger", "payload", "answer", "items"].includes(column)) expect(empty(row[column]), `${name}.${column}`).toBe(true);
    });
  }
  expect(after.chat_queue!.map((q) => q.state)).toEqual(["failed", "removed"]);
  expect(after.proposals!.map((p) => p.items)).toEqual(SWEPT_ITEMS);
  // Nor is a value left in any other row of the run ("Salaries" is the table's name). No generated id can hold these.
  expect(JSON.stringify(before)).toMatch(/3,000|bob\.md|Bob's/);
  expect(JSON.stringify(after)).not.toMatch(/3,000|bob\.md|Bob's/);
  const [run] = after.runs!;
  expect(run!.contentRemovedAt).toEqual(now);
  expect(run!.trigger).toEqual({ type: "poll", triggerId: "trg_1", itemId: "item_1", toolId: "tool_1", action: "list", outputs: {} });
  // The database's rewrite is the one `words.ts` defines, for every kind.
  expect(after.questions!.map((q) => [q.payload, q.answer])).toEqual(
    before.questions!.map((q) =>
      q.status === "pending" ? [q.payload, q.answer] : [payloadWithoutWords(q.payload as never), q.answer && answerWithoutWords(q.answer as never)],
    ),
  );
  expect(after.questions!.map((q) => [q.payload, q.answer])).toEqual([
    [
      { kind: "choice", questions: [] },
      { kind: "choice", answers: {} },
    ],
    [
      { kind: "consult", agentId: "agt_books", question: "" },
      { kind: "consult", outcome: "answered", text: "" },
    ],
    [
      { kind: "confirm-outputs", values: {} },
      { kind: "confirm-outputs", confirmed: false },
    ],
    [{ kind: "consult", agentId: "agt_books", question: "" }, null],
    [
      { kind: "permission", toolName: "bank_pay", input: {}, canAlwaysAllow: true },
      { kind: "permission", decision: "deny", remember: "run" },
    ],
  ]);
  expect(await db.select().from(messageParts)).toHaveLength(2);
  expect(await db.select({ id: cloudSessions.id }).from(cloudSessions)).toEqual(expect.arrayContaining([{ id: "run_recent_ses" }, { id: "run_going_ses" }]));
  expect(await db.select({ id: cloudSessions.id }).from(cloudSessions).where(eq(cloudSessions.id, "run_old_ses"))).toEqual([]);
  // The others are as they were.
  expect(await rowsOf(db, "run_recent")).toEqual(untouched.recent);
  expect(await rowsOf(db, "run_going")).toEqual(untouched.going);
  // The run's Audit lists it, with no details.
  expect(
    await db
      .select({ jobId: audit.jobId, actor: audit.actor, resourceType: audit.resourceType, resourceId: audit.resourceId, details: audit.details })
      .from(audit)
      .where(eq(audit.action, "workspace.contentRemoved")),
  ).toEqual([{ jobId: "run_old", actor: { type: "scheduler" }, resourceType: "job", resourceId: "run_old", details: {} }]);

  // Nothing more to do; once the recent one is past the period too, it goes on the next sweep.
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  expect(await sweepContent(db, new Date(now.getTime() + 2 * DAY))).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
});

test("a run keeps its content while a step of it still goes on; a checkpoint still to answer stays as it is", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await pastRun(db, "run_branch", { workspaceId, ownerId }, daysAgo(91));
  // Its other branch is still running.
  await db.insert(stepRuns).values({ id: "run_branch_other", runId: "run_branch", nodeId: "other", status: "running" });
  await pastRun(db, "run_asked", { workspaceId, ownerId }, daysAgo(91));
  // A checkpoint's Approval outlives its stopped run: names and counts, no one's words.
  const checkpoint = { kind: "permission", toolName: "checkpoint", input: { rootKind: "event", jobs: 10, agents: ["Clerk"] }, canAlwaysAllow: true };
  await db
    .update(questions)
    .set({ status: "pending", answer: null, payload: checkpoint as never })
    .where(eq(questions.id, "run_asked_permission"));
  // Stopped, with a step its failure left pending, which never starts.
  await pastRun(db, "run_stopped", { workspaceId, ownerId }, daysAgo(91));
  await db.update(runs).set({ error: STOPPED }).where(eq(runs.id, "run_stopped"));
  await db.insert(stepRuns).values({ id: "run_stopped_next", runId: "run_stopped", nodeId: "next", status: "pending" });
  // A branch that waits (`jobs_wait`) goes on too.
  await pastRun(db, "run_waits", { workspaceId, ownerId }, daysAgo(91));
  await db.insert(stepRuns).values({ id: "run_waits_other", runId: "run_waits", nodeId: "other", status: "waiting" });
  await db.insert(waits).values({ id: "wait_1", stepRunId: "run_waits_other", runId: "run_waits", workspaceId, kind: "time", dueAt: now });
  expect(await sweepContent(db, now)).toEqual({ runs: 2, events: 0, items: 0, records: 0 });
  expect(
    (await db.select({ id: runs.id, error: runs.error, at: runs.contentRemovedAt }).from(runs).orderBy(runs.id)).map((r) => [r.id, r.error, r.at]),
  ).toEqual([
    ["run_asked", null, now],
    ["run_branch", "The tool said: account 42 is overdrawn", null],
    // A stop keeps its marker: nobody needs to see to it.
    ["run_stopped", STOPPED, now],
    ["run_waits", "The tool said: account 42 is overdrawn", null],
  ]);
  expect((await db.select({ payload: questions.payload }).from(questions).where(eq(questions.id, "run_asked_permission")))[0]!.payload).toEqual(checkpoint);
  await db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.id, "run_branch_other"));
  expect(await sweepContent(db, now)).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
});

test("a failed run's branch that ended later keeps the run's content until the period has passed since that end", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  // The run failed 91 days ago; its other branch went on, writing, and ended 10 days ago.
  await pastRun(db, "run_late", { workspaceId, ownerId }, daysAgo(91));
  await db.insert(stepRuns).values({ id: "run_late_other", runId: "run_late", nodeId: "other", status: "succeeded", finishedAt: daysAgo(10) });
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  // The organization's 90 days, counted from the branch's end.
  expect(await sweepContent(db, new Date(now.getTime() + 79 * DAY))).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  expect(await sweepContent(db, new Date(now.getTime() + 81 * DAY))).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("an answer under way holds its run out of the sweep; once it is in, the next sweep empties its words too", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await pastRun(db, "run_cp", { workspaceId, ownerId }, daysAgo(91));
  await db.update(questions).set({ status: "pending", answer: null }).where(eq(questions.id, "run_cp_permission"));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // An answer's transaction, as `recordAnswer` takes it: the question locked, then written.
  const answering = db.transaction(async (tx) => {
    await tx.select({ id: questions.id }).from(questions).where(eq(questions.id, "run_cp_permission")).for("update");
    locked();
    await held;
    await tx
      .update(questions)
      .set({ status: "answered", answer: { kind: "permission", decision: "deny", message: "Not this month" } })
      .where(eq(questions.id, "run_cp_permission"));
  });
  // Released and awaited whatever happens below, so no failure leaves the lock to the next test.
  onTestFinished(async () => {
    release();
    await answering.catch(() => {});
  });
  await isLocked;
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  release();
  await answering;
  expect(await sweepContent(db, now)).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
  expect((await db.select({ answer: questions.answer }).from(questions).where(eq(questions.id, "run_cp_permission")))[0]!.answer).toEqual({
    kind: "permission",
    decision: "deny",
  });
});

test("each organization's runs keep their content for its own period, which its owner sets", async () => {
  const context = await ownerContext();
  const { db, ownerId, organizationId, workspaceId } = context;
  await db.insert(organizations).values({ id: "org_b" });
  await db.insert(workspaces).values({ id: "ws_b", organizationId: "org_b" });
  await pastRun(db, "run_a", { workspaceId: workspaceId, ownerId }, daysAgo(20));
  await pastRun(db, "run_b", { workspaceId: "ws_b", ownerId }, daysAgo(20));
  await db.update(organizations).set({ contentRetentionDays: 30 }).where(eq(organizations.id, "org_b"));
  expect(await sweepContent(db, now)).toEqual({ runs: 0, events: 0, items: 0, records: 0 });
  await call(
    router.organization.setRetention,
    { personDays: 90, auditDays: 730, contentDays: 10 },
    { context: { ...context, headers: new Headers([...context.headers, [ORGANIZATION_HEADER, organizationId]]) } },
  );
  expect(await sweepContent(db, now)).toEqual({ runs: 1, events: 0, items: 0, records: 0 });
  expect((await db.select({ id: runs.id, at: runs.contentRemovedAt }).from(runs).orderBy(runs.id)).map((r) => [r.id, r.at !== null])).toEqual([
    ["run_a", true],
    ["run_b", false],
  ]);
});

test("a sweep goes through every due run, a batch at a time", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  const due = RUN_BATCH + 3;
  await db.insert(runs).values(
    Array.from({ length: due }, (_, i) => ({
      id: `run_${String(i).padStart(4, "0")}`,
      workspaceId,
      ownerId,
      version: 1,
      status: "succeeded" as const,
      error: "words",
      finishedAt: daysAgo(100),
    })),
  );
  expect(await sweepContent(db, now)).toEqual({ runs: due, events: 0, items: 0, records: 0 });
  expect(await db.select({ error: runs.error }).from(runs).where(eq(runs.error, "words"))).toEqual([]);
});

test("a sweep goes on after the last run it read, its end to the microsecond", async () => {
  const { db, ownerId, workspaceId } = await ownerContext();
  await db.insert(runs).values({ id: "run_a", workspaceId, ownerId, version: 1, status: "succeeded", finishedAt: daysAgo(100) });
  // An end with microseconds, which a JavaScript date would cut to the millisecond and read again.
  await db.execute(sql`update runs set finished_at = finished_at + interval '1 microsecond'`);
  const [cursor] = await db.select(runCursor).from(runs);
  expect(await db.select({ id: runs.id }).from(runs).where(afterRun(cursor!))).toEqual([]);
});

test("contentSweepScopes lists the workspaces with a run due, never an idle one, under SYSTEM", { tags: ["pglite-only"] }, async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await pastRun(db, "run_a", { workspaceId: workspaceId, ownerId }, daysAgo(10));
  await pastRun(db, "run_b", { workspaceId: "ws_b", ownerId }, daysAgo(91));
  const recorder = await recordScopes(db);
  expect(await contentSweepScopes(recorder.db, now)).toEqual([{ organizationId, workspaceId: "ws_b" }]);
  expect(recorder.statements.every((s) => s.scope === SYSTEM)).toBe(true);
});

test("a split pass empties a run in the scope of the workspace it runs for", { tags: ["pglite-only"] }, async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  await pastRun(db, "run_a", { workspaceId: workspaceId, ownerId }, daysAgo(91));
  const recorder = await recordScopes(db);
  const a = { organizationId, workspaceId };
  setTenancy(recorder.db, { each: (_db, _scopes, work) => inScope(a, work), forRun: shared.forRun });
  onTestFinished(() => setTenancy(recorder.db, shared));
  await inScope(SYSTEM, () => sweepContent(recorder.db, now));
  const writes = recorder.statements.filter((s) => /^(update|delete|insert)\b/.test(s.sql));
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.every((s) => s.scope !== SYSTEM && s.scope.workspaceId === workspaceId)).toBe(true);
});
