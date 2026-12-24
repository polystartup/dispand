import { call } from "@orpc/server";
import { expect, onTestFinished, test } from "vitest";
import { agents, questions, type Route, runs, spending, stepRuns, triggers } from "../db/schema.ts";
import { PushSender, type PushPayload } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { awaySummary, MAX_AWAY_MS, MAX_MOVING_ON } from "./away.ts";

// What a person who was away comes back to. It runs on a PostgreSQL server too (`DISPAND_TEST_DATABASE_URL`).

const HOUR = 3_600_000;
const NOW = new Date("2026-03-10T08:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const ahead = (hours: number) => ago(-hours);
const SECRET = "Should we ship the order to Example Street?";

/** A workspace of the owner, Bob (a member) and Max (a manager), with Clerk, Bob's agent, which may ask people, and its schedule. */
async function setup() {
  const owner = await ownerContext();
  const bob = await personContext(owner, "user_bob", "member");
  const max = await personContext(owner, "user_max", "manager");
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const agent = { workspaceId: owner.workspaceId, ownerId: "user_bob", harnessId, systemPrompt: "" };
  await owner.db.insert(agents).values([
    { ...agent, id: "agent_clerk", name: "Clerk", escalateMode: "auto" },
    { ...agent, id: "agent_quiet", name: "Quiet", escalateMode: "disabled" },
  ]);
  const config = { kind: "manual", placement: "button" } as const;
  await owner.db.insert(triggers).values([
    { id: "trg_a", agentId: "agent_clerk", kind: "manual", name: "A", config },
    { id: "trg_b", agentId: "agent_clerk", kind: "manual", name: "B", config },
  ]);
  const { db, workspaceId } = owner;
  /** A Job of Clerk's its schedule started, Bob's, unless `over` says otherwise. */
  const job = (id: string, at: Date, over: Partial<typeof runs.$inferInsert> = {}) =>
    db.insert(runs).values({
      id,
      workspaceId,
      ownerId: "user_bob",
      source: "agent",
      agentId: "agent_clerk",
      triggerId: "trg_a",
      version: 0,
      status: "succeeded",
      cause: { kind: "schedule", scheduledFor: at.toISOString(), depth: 0 },
      trigger: { type: "schedule", scheduledFor: at.toISOString() },
      createdAt: at,
      ...over,
    });
  /** A Question that waits for Bob, Clerk's creator (hop 2), of `run_asks`. */
  const ask = (id: string, answerBy: Date | null, over: Partial<typeof questions.$inferInsert> = {}) =>
    db.insert(questions).values({
      id,
      runId: "run_asks",
      ownerId: "user_bob",
      addresseeId: "user_bob",
      placement: "notifications",
      kind: "question",
      payload: { kind: "choice", questions: [{ question: SECRET, header: "Ship", options: [{ label: "Yes" }], multiSelect: false }] },
      status: "pending",
      route: { hop: 2, reason: "noFit", tried: ["user_bob"] },
      answerBy,
      ...over,
    });
  await job("run_asks", ago(1000), { status: "waiting" });
  const away = (userId = "user_bob", since = ago(24), at = workspaceId) => awaySummary(db, { userId, workspaceId: at }, { since, now: NOW, timeZone: "UTC" });
  const moving = async (userId?: string) => (await away(userId)).movingOn.map((q) => q.id);
  return { owner, bob, max, job, ask, away, moving };
}

const LAST: Route = { hop: 3, reason: "orgOwner", tried: ["user_bob"] };

test("movingOn: only the person's own waiting Questions that lapse within a day, one overdue included, soonest first", async () => {
  const { owner, ask, away, moving } = await setup();
  await ask("q_24", ahead(24));
  await ask("q_3", ahead(3));
  await ask("q_overdue", ago(0.01));
  await ask("q_30", ahead(30));
  await ask("q_answered", ahead(3), { status: "answered" });
  await ask("q_owner", ahead(3), { ownerId: owner.ownerId, addresseeId: owner.ownerId, route: { ...LAST, tried: ["user_bob", owner.ownerId] } });
  // Neither lapses: an Approval, and a Question asked in a chat.
  await ask("q_approval", null, { kind: "approval", route: null });
  await ask("q_chat", null, { route: null });
  const [spent] = await owner.db.insert(spending).values({ id: "spend_1", workspaceId: owner.workspaceId, scope: "workspace" }).returning();
  await ask("q_notice", ahead(3), { runId: null, spendingId: spent!.id, kind: "notice", addresseeId: "user_max", route: LAST });
  expect(await moving()).toEqual(["q_overdue", "q_3", "q_24"]);
  expect(await moving(owner.ownerId)).toEqual(["q_owner"]);
  expect(await moving("user_max")).toEqual([]);
  const { movingOn } = await away();
  expect(movingOn[1]).toEqual({ id: "q_3", runId: "run_asks", agentName: "Clerk", workflowName: null, answerBy: ahead(3), lastHop: false });
  expect(JSON.stringify(await away())).not.toContain("Ship");
});

test("lastHop: true where the sweep would close the Question unanswered, as it is now", async () => {
  const { owner, job, ask, away } = await setup();
  const lastOf = async (userId: string) => Object.fromEntries((await away(userId)).movingOn.map((q) => [q.id, q.lastHop]));
  await job("run_quiet", ago(1), { agentId: "agent_quiet", triggerId: null, status: "waiting", cause: { kind: "user", depth: 0 } });
  await job("chat_bob", ago(1), { conversationId: "chat_bob", status: "waiting", cause: { kind: "user", depth: 0 } });
  const starter: Route = { hop: 0, reason: "starter", tried: ["user_bob"] };
  // Bob, then the organization's owner.
  await ask("q_creator", ahead(1));
  // The owner was asked before him.
  await ask("q_tried", ahead(2), { route: { hop: 2, reason: "creator", tried: [owner.ownerId, "user_bob"] } });
  // He started the Job of an agent that may not ask anyone else.
  await ask("q_quiet", ahead(3), { runId: "run_quiet", route: starter });
  // In a conversation, nobody follows its person.
  await ask("q_conversation", ahead(4), { runId: "chat_bob", route: starter });
  await ask("q_owner", ahead(5), { addresseeId: owner.ownerId, route: { ...LAST, tried: ["user_bob", owner.ownerId] } });
  expect(await lastOf("user_bob")).toEqual({ q_creator: false, q_tried: true, q_quiet: true, q_conversation: true });
  expect(await lastOf(owner.ownerId)).toEqual({ q_owner: true });
});

test("movingOn lists the 20 soonest, and waiting counts them all", async () => {
  const { ask, away } = await setup();
  const id = (n: number) => `q_${String(n).padStart(2, "0")}`;
  // Asked latest first, so the order is the deadline's.
  for (let n = MAX_MOVING_ON + 2; n > 0; n--) await ask(id(n), ahead(n / 2));
  const { movingOn, waiting } = await away();
  expect(movingOn.map((q) => q.id)).toEqual(Array.from({ length: 20 }, (_, i) => id(i + 1)));
  expect(waiting.count).toBe(MAX_MOVING_ON + 2);
});

test("waiting is what the Inbox lists and a push's badge counts: Questions, Approvals, notices and answers to consent to", async () => {
  const { owner, max, job, ask } = await setup();
  const mine = { ownerId: "user_max", addresseeId: "user_max", route: null };
  await job("run_max", ago(2), { ownerId: "user_max", status: "running" });
  await owner.db.insert(stepRuns).values({
    id: "step_max",
    runId: "run_max",
    nodeId: "job",
    status: "running",
    placement: { kind: "personal", actorId: "user_max", enrollmentId: "enr_1" } as never,
  });
  await ask("q_oldest", null, { ...mine, createdAt: ago(50) });
  await ask("q_approval", null, { ...mine, kind: "approval", payload: { kind: "permission", toolName: "send", input: {}, canAlwaysAllow: false } });
  // Bob's answer to Max's personal action waits for Max's consent.
  const consent = { state: "awaiting", enrollmentId: "enr_1" } as const;
  await ask("q_consent", null, {
    runId: "run_max",
    stepRunId: "step_max",
    route: null,
    status: "answered",
    answeredBy: { type: "user", userId: "user_bob" },
    consent,
  });
  await ask("q_done", null, { ...mine, status: "answered", createdAt: ago(90) });
  await ask("q_bob", null, { route: null, createdAt: ago(90) });
  await owner.db.insert(spending).values({ id: "spend_1", workspaceId: owner.workspaceId, scope: "workspace" });
  const warned = { kind: "notice", notice: "warned", start: "", end: "", timeZone: "UTC", limitCents: 1, estimatedMicros: 1, subscriptionMicros: 0 };
  await ask("q_notice", null, { runId: null, spendingId: "spend_1", addresseeId: null, route: null, kind: "notice", payload: warned as never });

  const { waiting } = await call(router.questions.away, { since: ago(24), timeZone: "UTC" }, { context: { ...max, now: () => NOW } });
  expect(waiting).toEqual({ count: 4, oldestAt: ago(50) });
  const listed = await call(router.questions.list, { status: "pending" }, { context: max });
  const notices = await call(router.questions.notices, { status: "pending" }, { context: max });
  expect([...listed, ...notices].map((q) => q.id).sort()).toEqual(["q_approval", "q_consent", "q_notice", "q_oldest"]);

  // A push for one more item carries the count of all that wait.
  await call(router.push.subscribe, { endpoint: "https://push.example.com/phone", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context: max });
  await ask("q_new", null, { ...mine, createdAt: new Date(Date.now() + 1000) });
  const sent: PushPayload[] = [];
  const send = async (_: unknown, payload: string) => void sent.push(JSON.parse(payload) as PushPayload);
  const sender = new PushSender(owner.db, owner.engine, owner.secrets, { subject: "mailto:push@example.com", send });
  onTestFinished(() => sender.stop());
  await sender.flush();
  const after = await call(router.questions.away, { since: ago(24), timeZone: "UTC" }, { context: max });
  expect(after.waiting.count).toBe(5);
  expect(sent).toEqual([expect.objectContaining({ itemId: "q_new", waiting: 5 })]);
});

test("nothing waits, nothing ran", async () => {
  const { away } = await setup();
  const zero = { jobs: 0, finished: 0, failed: 0, stopped: 0, approvalsAsked: 0, approvalsRefused: 0, questionsLapsed: 0, costMicros: 0 };
  expect(await away()).toEqual({ since: ago(24), movingOn: [], waiting: { count: 0, oldestAt: null }, jobs: { rows: [], totals: zero } });
});

test("jobs: only the person's unattended Jobs since then, by agent and trigger, with their totals", async () => {
  const { owner, job, ask, away } = await setup();
  const at = ago(5);
  await job("run_1", at, { finishedAt: ago(4) });
  await job("run_2", at, { status: "failed", error: "No model", finishedAt: ago(4) });
  await job("run_3", at, { triggerId: "trg_b", cause: { kind: "poll", triggerId: "trg_b", itemId: "i", depth: 0 } });
  await job("run_4", at, { agentId: "agent_quiet", triggerId: null, cause: { kind: "event", eventId: "e", depth: 0 } });
  await ask("q_approved", null, { runId: "run_1", kind: "approval", route: null, status: "answered" });
  // Not counted: before then, started by hand, a trial, a chat, what a Job asked another agent, and someone else's.
  await job("run_before", ago(25));
  await job("run_user", at, { cause: { kind: "user", depth: 0 } });
  await job("run_trial", at, { trigger: { type: "schedule", scheduledFor: at.toISOString(), trial: true } });
  await job("chat_bob", at, { conversationId: "chat_bob", cause: { kind: "user", depth: 0 } });
  await job("run_consult", at, { triggerId: null, cause: { kind: "consult", questionId: "q", jobId: "run_1", depth: 1 } });
  await job("run_owner", at, { ownerId: owner.ownerId });
  const { jobs } = await away();
  expect(jobs.rows.map((r) => [r.agentId, r.triggerId, r.jobs, r.finished, r.failed, r.approvalsAsked])).toEqual([
    ["agent_clerk", "trg_a", 2, 1, 1, 1],
    ["agent_clerk", "trg_b", 1, 1, 0, 0],
    ["agent_quiet", null, 1, 1, 0, 0],
  ]);
  expect(jobs.totals).toMatchObject({ jobs: 4, finished: 3, failed: 1, stopped: 0, approvalsAsked: 1 });
  // A manager and the owner read every one of them, and count their own.
  expect((await away("user_max")).jobs.totals.jobs).toBe(0);
  expect((await away(owner.ownerId)).jobs.totals.jobs).toBe(1);
});

test("since goes back 7 days at most", async () => {
  const { job, away } = await setup();
  await job("run_6_days", ago(6 * 24));
  await job("run_8_days", ago(8 * 24));
  const { since, jobs } = await away("user_bob", ago(30 * 24));
  expect(since).toEqual(new Date(NOW.getTime() - MAX_AWAY_MS));
  expect(jobs.totals.jobs).toBe(1);
});

test("another workspace's Questions and Jobs never appear", async () => {
  const { owner, job, ask } = await setup();
  const { a, b } = await secondWorkspace(owner);
  const there = { workspaceId: b.workspaceId, ownerId: owner.ownerId, agentId: null, triggerId: null };
  await job("run_there", ago(1), { ...there, status: "waiting" });
  await ask("q_there", ahead(1), { runId: "run_there", ownerId: owner.ownerId, addresseeId: owner.ownerId, route: { ...LAST, tried: [owner.ownerId] } });
  const read = (context: typeof a) => call(router.questions.away, { since: ago(24), timeZone: "UTC" }, { context: { ...context, now: () => NOW } });
  expect(await read(a)).toMatchObject({ movingOn: [], waiting: { count: 0 }, jobs: { rows: [] } });
  const other = await read(b);
  expect(other).toMatchObject({ waiting: { count: 1 }, jobs: { totals: { jobs: 1 } } });
  expect(other.movingOn.map((q) => q.id)).toEqual(["q_there"]);
});

test("a time zone that doesn't exist is refused, and so is a Job", async () => {
  const { bob } = await setup();
  await expect(call(router.questions.away, { since: ago(1), timeZone: "Mars/Olympus" }, { context: bob })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const job = { runId: "run_asks", ownerId: "user_bob", workspaceId: bob.workspaceId, agentId: "agent_clerk" };
  await expect(call(router.questions.away, { since: ago(1), timeZone: "UTC" }, { context: { ...bob, job } })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("its telemetry holds counts only", async () => {
  const { captureTelemetry } = await import("../telemetry/testing.ts");
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const { ask, away } = await setup();
  await ask("q_1", ahead(1));
  await away();
  const reads = (await telemetry.metrics()).filter((m) => m.name === "dispand.away.reads");
  expect(reads).toEqual([expect.objectContaining({ attributes: {} })]);
  const all = await telemetry.all();
  expect(all).toContain("questions.away");
  expect(all).not.toContain("Clerk");
  expect(all).not.toContain("Ship");
});

test("each row names its agent and trigger, and `until` ends the Jobs counted, 7 days after `since` at most", async () => {
  const { bob, job } = await setup();
  await job("run_old", ago(30 * 24));
  await job("run_new", ago(1));
  const read = (since: Date, until?: Date) => call(router.questions.away, { since, until, timeZone: "UTC" }, { context: { ...bob, now: () => NOW } });
  const past = await read(ago(31 * 24), ago(29 * 24));
  expect(past.since).toEqual(ago(31 * 24));
  expect(past.jobs.rows).toEqual([expect.objectContaining({ agentName: "Clerk", triggerName: "A", jobs: 1 })]);
  expect((await read(ago(60 * 24), ago(29 * 24))).since).toEqual(ago(36 * 24));
  expect((await read(ago(2))).jobs.totals.jobs).toBe(1);
});
