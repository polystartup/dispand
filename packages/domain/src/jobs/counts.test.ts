import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { agents, questions, type Route, runs, spendingCalls, triggers } from "../db/schema.ts";
import { STOPPED } from "../engine/errors.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { readableRun } from "../workspace/access.ts";
import { ended, jobCounts, RUN_ENDS } from "./counts.ts";

// The Jobs of an agent counted by the week they started. It runs on a PostgreSQL server too (`DISPAND_TEST_DATABASE_URL`).

type Owner = Awaited<ReturnType<typeof ownerContext>>;
type Run = Partial<typeof runs.$inferInsert>;

/** The owner's workspace with two agents, Clerk with two triggers. */
async function setup() {
  const owner = await ownerContext();
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const base = { workspaceId: owner.workspaceId, ownerId: owner.ownerId, harnessId, systemPrompt: "" };
  await owner.db.insert(agents).values([
    { ...base, id: "agent_clerk", name: "Clerk" },
    { ...base, id: "agent_other", name: "Other" },
  ]);
  const config = { kind: "manual", placement: "button" } as const;
  await owner.db.insert(triggers).values([
    { id: "trg_a", agentId: "agent_clerk", kind: "manual", name: "A", config },
    { id: "trg_b", agentId: "agent_clerk", kind: "manual", name: "B", config },
  ]);
  return owner;
}

/** A Job of Clerk's, started at `at`. */
const job = (owner: Owner, id: string, at: string, over: Run = {}) =>
  owner.db.insert(runs).values({
    id,
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    source: "agent",
    agentId: "agent_clerk",
    triggerId: "trg_a",
    version: 0,
    status: "succeeded",
    cause: { kind: "user", depth: 0 },
    createdAt: new Date(at),
    ...over,
  });

const question = (owner: Owner, id: string, runId: string, over: Partial<typeof questions.$inferInsert> = {}) =>
  owner.db.insert(questions).values({
    id,
    runId,
    ownerId: owner.ownerId,
    placement: "notifications",
    kind: "approval",
    payload: { kind: "permission", toolName: "send", input: {}, canAlwaysAllow: false },
    status: "answered",
    ...over,
  });

const spent = (owner: Owner, id: string, runId: string, costMicros: number, over: Partial<typeof spendingCalls.$inferInsert> = {}) =>
  owner.db.insert(spendingCalls).values({
    id,
    workspaceId: owner.workspaceId,
    at: new Date(),
    runId,
    stepRunId: "step_gone",
    model: "m",
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 1,
    costMicros,
    ...over,
  });

const RANGE = { from: new Date("2026-02-01T00:00:00Z"), to: new Date("2026-04-01T00:00:00Z"), timeZone: "UTC" };
const count = (as: Owner, over: Partial<Parameters<typeof jobCounts>[2]> = {}) =>
  jobCounts(as.db, { workspaceId: as.workspaceId }, { ...RANGE, bucket: "none", readable: readableRun({ db: as.db, ownerId: as.ownerId }), ...over });
/** How many Jobs of Clerk's are counted. */
const jobsOf = async (as: Owner, over: Partial<Parameters<typeof jobCounts>[2]> = {}) => (await count(as, { agentId: "agent_clerk", ...over }))[0]?.jobs ?? 0;

test("each way a run ends has its condition", () => {
  expect(Object.keys(ended)).toEqual([...RUN_ENDS]);
});

test("a Job counts in the week it started in the zone asked for", async () => {
  const owner = await setup();
  // Sunday 8 March, 23:30 in Paris: already Monday in Tokyo.
  await job(owner, "run_edge", "2026-03-08T22:30:00Z");
  const start = async (timeZone: string) => (await count(owner, { agentId: "agent_clerk", bucket: "week", timeZone })).map((c) => [c.start, c.jobs]);
  expect(await start("Europe/Paris")).toEqual([[new Date("2026-03-01T23:00:00Z"), 1]]);
  expect(await start("Asia/Tokyo")).toEqual([[new Date("2026-03-08T15:00:00Z"), 1]]);
});

test("a week starts at its Monday's midnight on either side of a clock change", async () => {
  const owner = await setup();
  // Paris goes to summer time on Sunday 29 March: that week starts an hour of UTC later than the next.
  await job(owner, "run_before", "2026-03-27T12:00:00Z");
  await job(owner, "run_after", "2026-03-30T12:00:00Z");
  const weeks = await count(owner, { agentId: "agent_clerk", bucket: "week", timeZone: "Europe/Paris" });
  expect(weeks.map((c) => c.start)).toEqual([new Date("2026-03-22T23:00:00Z"), new Date("2026-03-29T22:00:00Z")]);
});

test("the range starts at its first instant and ends before its last", async () => {
  const owner = await setup();
  await job(owner, "run_first", "2026-03-02T00:00:00Z");
  await job(owner, "run_last", "2026-03-09T00:00:00Z");
  expect(await jobsOf(owner, { from: new Date("2026-03-02T00:00:00Z"), to: new Date("2026-03-09T00:00:00Z") })).toBe(1);
});

test("each column: how Jobs ended, their Approvals and lapsed Questions, their median time and what they cost", async () => {
  const owner = await setup();
  const at = "2026-03-03T10:00:00Z";
  const after = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000);
  await job(owner, "run_1", at, { finishedAt: after(1) });
  await job(owner, "run_2", at, { finishedAt: after(2) });
  await job(owner, "run_9", at, { finishedAt: after(9) });
  // Neither a failure's time nor a stop's counts in the median.
  await job(owner, "run_failed", at, { status: "failed", error: "No model", finishedAt: after(500) });
  // One whose reason retention removed still failed.
  await job(owner, "run_failed_bare", at, { status: "failed", error: null, finishedAt: after(500) });
  await job(owner, "run_stopped", at, { status: "failed", error: STOPPED, finishedAt: after(500) });
  await job(owner, "run_going", at, { status: "waiting" });

  await question(owner, "q_allowed", "run_1", { answer: { kind: "permission", decision: "allow" } });
  await question(owner, "q_denied", "run_1", { answer: { kind: "permission", decision: "deny" } });
  await question(owner, "q_pending", "run_going", { status: "pending" });
  // Its Job ended first: nobody refused it.
  await question(owner, "q_expired", "run_stopped", { status: "expired" });
  const words: Partial<typeof questions.$inferInsert> = {
    kind: "question",
    payload: { kind: "choice", questions: [{ question: "Which?", header: "", options: [], multiSelect: false }] },
    answer: { kind: "choice", answers: {} },
  };
  const route: Route = { hop: 3, reason: "orgOwner", tried: ["user_bob", owner.ownerId] };
  await question(owner, "q_lapsed", "run_2", { ...words, route, answeredBy: { type: "nobody" } });
  await question(owner, "q_answered", "run_2", { ...words, route, answeredBy: { type: "user", userId: owner.ownerId } });
  // Refused at once, as its agent may not ask a person: no one was asked, so it didn't lapse.
  await question(owner, "q_refused", "run_2", { ...words, answeredBy: { type: "nobody" } });

  await spent(owner, "c_1", "run_1", 1_500_000);
  await spent(owner, "c_2", "run_1", 20_000, { planLogin: true });
  await spent(owner, "c_3", "run_failed", 4_000);
  await spent(owner, "c_personal", "run_2", 9_000_000, { personal: true });

  const [counts] = await count(owner, { agentId: "agent_clerk" });
  expect(counts).toEqual({
    start: null,
    agentId: null,
    triggerId: null,
    jobs: 7,
    finished: 3,
    failed: 2,
    stopped: 1,
    approvalsAsked: 4,
    approvalsRefused: 1,
    questionsLapsed: 1,
    medianMs: 120_000,
    costMicros: 1_524_000,
  });
  const listed = await call(router.runs.list, { agentId: "agent_clerk" }, { context: owner });
  expect(counts!.costMicros).toBe(listed.reduce((sum, r) => sum + r.spend.estimatedMicros + r.spend.subscriptionMicros, 0));
});

test("only Jobs count: no conversation, consult, workflow run, nor another agent's or workspace's", async () => {
  const owner = await setup();
  const at = "2026-03-03T10:00:00Z";
  await job(owner, "run_job", at);
  await job(owner, "chat_private", at, { conversationId: "chat_private" });
  await job(owner, "chat_shared", at, { conversationId: "chat_shared", sharedAt: new Date(at) });
  await job(owner, "run_consult", at, { cause: { kind: "consult", questionId: "q", jobId: "run_job", depth: 1 }, triggerId: null });
  await job(owner, "run_other", at, { agentId: "agent_other", triggerId: null });
  await job(owner, "run_workflow", at, { source: "workflow" });
  const { b } = await secondWorkspace(owner);
  await job(owner, "run_there", at, { workspaceId: b.workspaceId, agentId: null, triggerId: null });
  expect(await jobsOf(owner)).toBe(1);
  // Neither filtered: by agent and trigger.
  const all = await count(owner);
  expect(all.map((c) => [c.agentId, c.triggerId, c.jobs])).toEqual([
    ["agent_clerk", "trg_a", 1],
    ["agent_other", null, 1],
  ]);
});

test("unattended keeps the Jobs a schedule, a poll, a webhook or a table change started; a trigger and a person narrow them", async () => {
  const owner = await setup();
  await personContext(owner, "user_bob", "member");
  const at = "2026-03-03T10:00:00Z";
  const item = { triggerId: "trg_b", itemId: "i", depth: 0 };
  await job(owner, "run_user", at);
  await job(owner, "run_page", at, { cause: { kind: "page", pageId: "p", depth: 0 } });
  await job(owner, "run_stem", at, { cause: { kind: "stem", pluginId: "p", depth: 0 }, triggerId: null });
  await job(owner, "run_schedule", at, { cause: { kind: "schedule", scheduledFor: at, depth: 0 } });
  // A trial of a schedule: its person pressed it.
  await job(owner, "run_trial", at, {
    cause: { kind: "schedule", scheduledFor: at, depth: 0 },
    trigger: { type: "schedule", scheduledFor: at, trial: true } as never,
  });
  await job(owner, "run_event", at, { cause: { kind: "event", eventId: "e", depth: 0 } });
  await job(owner, "run_poll", at, { cause: { kind: "poll", ...item }, triggerId: "trg_b" });
  await job(owner, "run_webhook", at, { cause: { kind: "webhook", ...item }, triggerId: "trg_b", ownerId: "user_bob" });
  expect(await jobsOf(owner)).toBe(8);
  expect(await jobsOf(owner, { unattended: true })).toBe(4);
  expect(await jobsOf(owner, { triggerId: "trg_b" })).toBe(2);
  expect(await jobsOf(owner, { ownerId: "user_bob" })).toBe(1);
});

test("a member and a manager count the Jobs the lists show them, whoever started them, and nobody's conversation", async () => {
  const owner = await setup();
  const bob = await personContext(owner, "user_bob", "member");
  const max = await personContext(owner, "user_max", "manager");
  const at = "2026-03-03T10:00:00Z";
  await job(owner, "run_owner", at);
  await job(owner, "run_bob", at, { ownerId: "user_bob" });
  await job(owner, "chat_bob", at, { ownerId: "user_bob", conversationId: "chat_bob" });
  for (const id of [owner.ownerId, "user_bob", "user_max"]) expect(await jobsOf({ ...owner, ownerId: id }), id).toBe(2);
  const listed = async (context: Owner) => (await call(router.runs.list, { agentId: "agent_clerk" }, { context })).map((r) => r.id).sort();
  expect(await listed({ ...owner, ...bob })).toEqual(["chat_bob", "run_bob", "run_owner"]);
  expect(await listed({ ...owner, ...max })).toEqual(["run_bob", "run_owner"]);
  // Someone who can't open the workspace counts nothing.
  expect(await jobsOf({ ...owner, ownerId: "user_gone" })).toBe(0);
});
